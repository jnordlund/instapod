import { Router, type Response } from "express";
import { unlinkSync, existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { AppConfig, ImportRequest } from "./types.js";
import { isAudioFilename, sendAudio } from "./audio.js";
import { HealthMonitor } from "./health.js";
import type { ImportRunner } from "./scheduler.js";
import { StateManager, isRetryable, spotifyReviewId } from "./state.js";
import { RegenerationError, RegenerationManager } from "./regeneration.js";
import { SpotifyRetryError, SpotifyRetryManager, spotifyRetryIssue } from "./spotify-retry.js";
import { getSpotifyCapacity } from "./spotify-capacity.js";
import {
  ConfigValidationError,
  DEFAULT_MAX_ARTICLES_PER_RUN,
  applyEnvOverrides,
  type ConfigValidationMode,
  saveConfig,
  validateConfig,
} from "./config.js";
import { addLog, getLogs } from "./logs.js";
import { InstapaperClient } from "./instapaper.js";
import { getOnboardingStatus } from "./onboarding.js";
import { testTranslationConfig } from "./translator.js";
import { synthesize } from "./tts.js";
import { getTtsConfigIssues, resolveTtsConfig } from "./tts-config.js";
import { listTtsModels } from "./tts-catalog.js";
import { registerRecovery } from "./recovery-admin.js";
import { registerUnreferencedAudio } from "./unreferenced-audio.js";
import { registerProviderChecks } from "./provider-admin.js";
import { registerAdminUi } from "./admin-ui.js";
import {
  cancelSpotifyHeadlessAuth,
  completeSpotifyHeadlessAuth,
  getSpotifyStatus,
  installSaveToSpotify,
  startSpotifyHeadlessAuth,
  updateSaveToSpotify,
} from "./spotify.js";
import {
  createIpFilter,
  createAuthGuard,
  handleLogin,
  handleSetup,
  handleLogout,
  issueSession,
} from "./admin-auth.js";

/**
 * Create an Express Router with admin UI + API routes.
 */
export function createAdminRouter(
  getConfig: () => AppConfig,
  setConfig: (c: AppConfig) => void,
  state: StateManager,
  imports: ImportRunner,
  onConfigChanged?: (config: AppConfig) => void,
  health = new HealthMonitor(getConfig(), state, imports),
): Router {
  const router = Router();
  const audioDir = resolve(getConfig().data_dir, "audio");
  const spotifyRetries = new SpotifyRetryManager(getConfig, state, () => health.spotifyChanged());
  const regeneration = new RegenerationManager(getConfig, state);

  router.use("/admin", (req, res, next) => {
    const ip = req.ip || req.socket.remoteAddress || "unknown";
    const forwardedFor = compactHeader(req.get("x-forwarded-for"));
    const userAgent = compactHeader(req.get("user-agent"));
    const referer = compactHeader(req.get("referer"));

    res.on("finish", () => {
      addLog(
        "info",
        `[access] ${req.method} ${req.originalUrl} status=${res.statusCode} ip=${ip} xff=${forwardedFor} ua=${userAgent} referer=${referer}`,
        "admin"
      );
    });

    next();
  });

  // ── Auth middleware (applied to all /admin and /api/* routes) ──
  router.use(["/admin", "/api"], createIpFilter(getConfig));
  router.use(["/admin", "/api"], createAuthGuard(getConfig));

  // ── Auth routes ──
  router.post("/api/admin/login", (req, res, next) => {
    handleLogin(req, res, getConfig).catch(next);
  });
  router.post("/api/admin/setup", (req, res) => handleSetup(
    req,
    res,
    getConfig,
    setConfig,
    (config) => saveConfig(config, undefined, { mode: "draft" })
  ));
  router.post("/api/admin/logout", (req, res) => handleLogout(req, res));

  registerAdminUi(router);

  router.get("/api/health", (req, res) => {
    const { summary, diagnostics } = health.snapshot(req.query.include === "audio");
    res.set("Cache-Control", "private, no-store").json({ ...summary, diagnostics });
  });

  // The health monitor stops or resumes the scheduler on storage transitions.
  registerRecovery(router, state, () => health.libraryChanged());
  registerUnreferencedAudio(router, state, health);
  router.use(["/api/trigger", "/api/imports", "/api/deleted", "/api/episodes", "/api/spotify/capacity", "/api/providers"], (req, res, next) => {
    if (health.storageBlocked && req.method === "POST") {
      return res.status(409).json({ error: "Check storage in Imports before continuing." });
    }
    next();
  });

  registerProviderChecks(router, state, getConfig, () => health.libraryChanged());

  // ── API: Get config (credentials masked) ──
  router.get("/api/config", (_req, res) => {
    const config = getConfig();
    const masked = JSON.parse(JSON.stringify(config));
    masked.instapaper.password = maskConfiguredSecret(masked.instapaper.password);
    masked.instapaper.consumer_secret = maskConfiguredSecret(masked.instapaper.consumer_secret);
    masked.translation.api_key = maskConfiguredSecret(masked.translation.api_key);
    if (masked.tts.openai) {
      masked.tts.openai.api_key = maskConfiguredSecret(masked.tts.openai.api_key);
    }
    if (masked.admin) {
      masked.admin.password = maskConfiguredSecret(masked.admin.password_hash ?? masked.admin.password);
      delete masked.admin.password_hash;
      delete masked.admin.session_secret;
    }
    res.set("Cache-Control", "no-store").json(masked);
  });

  // ── API: Update config ──
  router.put("/api/config", (req, res) => {
    try {
      const updates = req.body as Partial<AppConfig>;
      const current = getConfig();
      const merged = mergeConfigUpdate(current, updates);

      const saved = saveConfig(merged, undefined, { mode: "draft" });
      setConfig(saved);
      if (saved.admin?.session_secret && saved.admin.session_secret !== current.admin?.session_secret) {
        issueSession(req, res, saved.admin.session_secret);
      }
      onConfigChanged?.(saved);

      res.json({ status: "ok", message: "Configuration saved" });
    } catch (err) {
      if (err instanceof ConfigValidationError) {
        res.status(400).json({
          error: "Invalid configuration",
          issues: err.issues,
          ...configFieldFeedback(err),
        });
        return;
      }

      console.error("[admin] Failed to save config:", err);
      res.status(500).json({ error: "Failed to save configuration" });
    }
  });

  // ── API: Onboarding status and checks ──
  router.get("/api/onboarding/status", (_req, res) => {
    const recovery = health.recoveryMode || !!state.recoveryReason();
    const status = getOnboardingStatus(getConfig(), recovery
      ? health.snapshot().summary : state.getImportStatus());
    if (recovery || health.storageBlocked) {
      status.runnable = false;
      status.blockingIssues.push(recovery
        ? "Library recovery required. Open Imports for details."
        : "Storage unavailable. Open Imports for details.");
    }
    res.json({ ...status, recovery });
  });

  router.post("/api/onboarding/test/instapaper", async (req, res) => {
    try {
      const candidate = mergeConfigUpdate(getConfig(), req.body || {});
      validateConfig(candidate, { mode: "draft" });

      const missing = [
        ["instapaper.consumer_key", candidate.instapaper.consumer_key],
        ["instapaper.consumer_secret", candidate.instapaper.consumer_secret],
        ["instapaper.username", candidate.instapaper.username],
        ["instapaper.password", candidate.instapaper.password],
      ].filter(([, value]) => typeof value !== "string" || value.trim() === "");

      if (missing.length > 0) {
        res.status(400).json({
          ok: false,
          error: "Instapaper credentials are incomplete",
          fieldErrors: requiredFieldErrors(missing.map(([path]) => path)),
        });
        return;
      }

      const client = new InstapaperClient(candidate.instapaper);
      await client.authenticate();
      res.json({ ok: true, message: "Instapaper authentication succeeded" });
    } catch (err) {
      const message = err instanceof ConfigValidationError
        ? err.issues.join("; ")
        : (err as Error).message || "Instapaper test failed";
      res.status(400).json({
        ok: false, error: message,
        ...(err instanceof ConfigValidationError ? configFieldFeedback(err) : {}),
      });
    }
  });

  router.post("/api/onboarding/test/translation", async (req, res) => {
    try {
      const candidate = mergeConfigUpdate(getConfig(), req.body || {});
      validateConfig(candidate, { mode: "draft" });

      const missing = [
        ["translation.api_base", candidate.translation.api_base],
        ["translation.api_key", candidate.translation.api_key],
        ["translation.model", candidate.translation.model],
        ["translation.target_language", candidate.translation.target_language],
      ].filter(([, value]) => typeof value !== "string" || value.trim() === "");

      if (missing.length > 0) {
        res.status(400).json({
          ok: false,
          error: "Translation settings are incomplete",
          fieldErrors: requiredFieldErrors(missing.map(([path]) => path)),
        });
        return;
      }

      const preview = await testTranslationConfig(candidate.translation);
      res.json({ ok: true, message: "Translation API responded", preview });
    } catch (err) {
      const message = err instanceof ConfigValidationError
        ? err.issues.join("; ")
        : (err as Error).message || "Translation test failed";
      res.status(400).json({
        ok: false, error: message,
        ...(err instanceof ConfigValidationError ? configFieldFeedback(err) : {}),
      });
    }
  });

  router.post("/api/tts/models", async (req, res) => {
    res.set("Cache-Control", "no-store");
    const controller = new AbortController();
    const onClose = () => controller.abort();
    res.once("close", onClose);
    try {
      const candidate = mergeConfigUpdate(getConfig(), { tts: req.body?.tts ?? {} });
      const models = await listTtsModels(resolveTtsConfig(candidate.tts).openai, controller.signal);
      if (!controller.signal.aborted) res.json({ models });
    } catch (err) {
      const message = err instanceof ConfigValidationError ? err.issues.join("; ")
        : err instanceof Error ? err.message : "Could not fetch TTS models";
      if (!controller.signal.aborted) res.status(400).json({ error: message });
    } finally {
      res.off("close", onClose);
    }
  });

  // Preview is private, transient, and independent of pipeline readiness.
  let previewInProgress = false;
  router.post("/api/tts/preview", async (req, res) => {
    res.set("Cache-Control", "no-store");
    if (previewInProgress) {
      res.status(409).json({ error: "A voice preview is already running. Please wait." });
      return;
    }
    const text = req.body?.text;
    if (typeof text !== "string" || !text.trim() || text.length > 500) {
      const message = "Enter preview text between 1 and 500 characters.";
      res.status(400).json({ error: message, fieldErrors: { text: message } });
      return;
    }
    let directory: string | undefined;
    let audio: Buffer | undefined;
    let failure: { error: string; fieldErrors?: Record<string, string>; formErrors?: string[] } | undefined;
    const controller = new AbortController();
    const onClose = () => controller.abort();
    res.once("close", onClose);
    try {
      const candidate = mergeConfigUpdate(getConfig(), { tts: req.body.tts ?? {} });
      const issues = getTtsConfigIssues(candidate.tts);
      if (issues.length) throw new ConfigValidationError(issues);
      previewInProgress = true;
      directory = await mkdtemp(join(tmpdir(), "instapod-preview-"));
      const outputPath = join(directory, "preview.mp3");
      await synthesize(text, outputPath, candidate.tts, {
        signal: controller.signal, timeoutMs: candidate.tts.openai?.api_mode === "realtime" ? 300_000 : 120_000,
      });
      audio = await readFile(outputPath);
    } catch (err) {
      failure = err instanceof ConfigValidationError
        ? { error: err.issues.join("; "), ...configFieldFeedback(err) }
        : { error: err instanceof Error ? err.message : "Voice preview failed" };
    } finally {
      try {
        if (directory) await rm(directory, { recursive: true, force: true });
      } finally {
        res.off("close", onClose);
        previewInProgress = false;
      }
    }
    if (!controller.signal.aborted) {
      if (failure) res.status(400).json(failure);
      else res.type("audio/mpeg").send(audio);
    }
  });

  // ── API: List episodes ──
  router.get("/api/episodes", (_req, res) => {
    const episodes = state.readableEpisodes();
    res.set("Cache-Control", "no-store");
    res.json(episodes.map(episode => ({
      ...episode,
      regeneration: regeneration.getJob(episode.bookmarkId),
      spotifyReviewId: spotifyReviewId(episode),
      spotifyRetry: spotifyRetries.getJob(episode.bookmarkId) ??
        (episode.spotify?.uploading ? { status: "running", mode: "upload" } : undefined),
      spotifyRetryIssue: episode.spotify?.error || episode.spotify?.awaitingApproval ? spotifyRetryIssue(getConfig()) : undefined,
    })));
  });

  router.get("/api/episodes/:id/audio", (req, res, next) => {
    res.set("Cache-Control", "private, no-store");
    const episode = state.readableEpisodes().find(ep => ep.bookmarkId === req.params.id);
    if (!episode) {
      res.status(404).json({ error: "Episode not found" });
      return;
    }
    sendAudio(res, next, audioDir, episode.filename);
  });

  router.post("/api/episodes/:id/regenerate", (req, res) => {
    const id = req.params.id;
    if (spotifyRetries.getJob(id) || state.getProcessedBookmarks().find(ep => ep.bookmarkId === id)?.spotify?.uploading) {
      return res.status(409).json({ error: "Wait for the Spotify upload to finish." });
    }
    try {
      res.status(202).json(regeneration.request(id, req.body?.voice));
    } catch (error) {
      if (error instanceof RegenerationError) return res.status(error.statusCode).json({ error: error.message });
      res.status(500).json({ error: "Could not start narration." });
    }
  });

  router.post("/api/episodes/:id/spotify/handle", (req, res) => {
    const id = req.params.id;
    if (spotifyRetries.getJob(id) || regeneration.isBusy(id)) {
      return res.status(409).json({ error: "Wait for the episode job to finish." });
    }
    try {
      if (typeof req.body?.reviewId !== "string" || !state.handleSpotifyError(id, req.body.reviewId)) {
        return res.status(409).json({ error: "The Spotify error changed. Review the current episode." });
      }
      health.spotifyChanged();
      res.sendStatus(204);
    } catch {
      res.status(500).json({ error: "Could not save the Spotify review." });
    }
  });

  router.post("/api/episodes/:id/spotify/retry", (req, res) => {
    if (regeneration.isBusy(req.params.id)) return res.status(409).json({ error: "Wait for narration to finish." });
    try {
      const job = spotifyRetries.request(req.params.id, req.body?.confirmDuplicateRisk === true, req.body?.approval);
      res.status(202).json(job);
    } catch (err) {
      if (err instanceof SpotifyRetryError) {
        res.status(err.statusCode).json({ error: err.message });
      } else {
        res.status(500).json({ error: "Could not start Spotify retry" });
      }
    }
  });

  // ── API: Update episode title ──
  router.put("/api/episodes/:id", (req, res) => {
    const bookmarkId = req.params.id;
    if (regeneration.isBusy(bookmarkId)) return res.status(409).json({ error: "Wait for narration to finish." });
    const title = typeof req.body?.title === "string" ? req.body.title.trim() : "";

    if (!title) {
      return res.status(400).json({ error: "Title is required" });
    }

    const episode = state.updateProcessedTitle(bookmarkId, title);
    if (!episode) {
      return res.status(404).json({ error: "Episode not found" });
    }

    res.json({ status: "ok", episode });
  });

  // ── API: Delete episode ──
  router.delete("/api/episodes/:id", (req, res) => {
    const bookmarkId = req.params.id;
    if (regeneration.isBusy(bookmarkId)) return res.status(409).json({ error: "Wait for narration to finish." });
    if (spotifyRetries.getJob(bookmarkId)) {
      return res.status(409).json({ error: "Wait for the Spotify retry to finish before deleting this episode." });
    }
    const episodes = state.getProcessedBookmarks();
    const episode = episodes.find((e) => e.bookmarkId === bookmarkId);
    if (episode?.spotify?.uploading) return res.status(409).json({ error: "Wait for the Spotify upload to finish." });

    if (!episode || !isAudioFilename(episode.filename)) {
      return res.status(404).json({ error: "Episode not found" });
    }

    // Keep the playable file if persisting the deletion fails (e.g. a busy state lock).
    if (!state.removeProcessed(bookmarkId)) {
      return res.status(404).json({ error: "Episode not found" });
    }
    regeneration.forget(bookmarkId);

    const audioPath = join(audioDir, episode.filename);
    if (existsSync(audioPath) && !state.getProcessedBookmarks().some(ep => ep.filename === episode.filename)) {
      try {
        unlinkSync(audioPath);
      } catch (err) {
        console.error("[admin] Failed to delete audio:", err);
      }
    }

    health.libraryChanged();
    res.json({ status: "ok", message: "Episode deleted" });
  });

  // ── API: Pipeline status ──
  router.get("/api/status", (_req, res) => {
    res.set("Cache-Control", "no-store");
    res.json({
      ...(health.recoveryMode || state.recoveryReason()
        ? { episodeCount: state.readableEpisodes().length, lastRun: null, recovery: true }
        : state.getImportStatus()),
      importStatus: imports.status,
    });
  });

  // ── API: Logs ──
  router.get("/api/logs", (req, res) => {
    const rawLimit = Array.isArray(req.query.limit)
      ? req.query.limit[0]
      : req.query.limit;
    const parsedLimit = Number.parseInt(
      typeof rawLimit === "string" ? rawLimit : "200",
      10
    );
    const limit = Number.isNaN(parsedLimit)
      ? 200
      : Math.min(1000, Math.max(1, parsedLimit));

    const rawSince = Array.isArray(req.query.since)
      ? req.query.since[0]
      : req.query.since;
    const parsedSince = Number.parseInt(
      typeof rawSince === "string" ? rawSince : "",
      10
    );
    const sinceId = Number.isNaN(parsedSince) ? undefined : parsedSince;

    res.json({ logs: getLogs({ limit, sinceId }) });
  });

  // ── API: Spotify onboarding/status ──
  router.get("/api/spotify/capacity", async (_req, res) => {
    res.set("Cache-Control", "no-store");
    const config = getConfig();
    if (!config.spotify_upload?.enabled) return res.json({ enabled: false });
    const failure = health.spotifyFailure;
    let capacity;
    try {
      capacity = await getSpotifyCapacity(config, state);
    } catch {
      return res.status(502).json({ error: "Could not check Spotify episodes. Check authentication and the show ID." });
    }
    // A show ID here means the remote episode list was read, even when empty.
    if (failure && capacity.showId && getConfig() === config && !health.storageBlocked) {
      try {
        state.recordSpotifyRecovery(failure.failureId);
        health.spotifyChanged();
      } catch {
        console.warn("[spotify] Checked capacity but could not save service health. Check library storage.");
      }
    }
    res.json({ enabled: true, ...capacity, autoDelete: config.spotify_upload.auto_delete_oldest === true });
  });

  router.get("/api/spotify/status", async (req, res) => {
    res.set("Cache-Control", "no-store");
    try {
      const status = await getSpotifyStatus(getConfig(), req.query.checkUpdates === "1" ? "always" : "if-installed");
      res.json(status);
    } catch (err) {
      console.error("[admin] Spotify status failed:", err);
      res.status(500).json({ error: "Failed to check Spotify status" });
    }
  });

  router.post("/api/spotify/install", async (_req, res) => {
    try {
      const current = getConfig();
      const result = await installSaveToSpotify(current);

      if (result.ok) {
        // Other settings, including the admin password, could have changed during installation.
        const merged = structuredClone(getConfig());
        merged.spotify_upload = {
          enabled: false,
          language: merged.feed.language || "sv",
          wait_for_ready: false,
          ...merged.spotify_upload,
          cli_path: result.cliPath,
        };
        const saved = saveConfig(merged, undefined, { mode: "draft" });
        setConfig(saved);
        onConfigChanged?.(saved);
      }

      res.status(result.ok ? 200 : 500).json(result);
    } catch (err) {
      console.error("[admin] Spotify install failed:", err);
      res.status(500).json({ error: "Failed to install Save to Spotify" });
    }
  });

  router.post("/api/spotify/update", async (_req, res) => {
    try {
      const result = await updateSaveToSpotify(getConfig());
      res.status(result.ok ? 200 : 500).json(result);
    } catch (err) {
      console.error("[admin] Spotify update failed:", err);
      res.status(500).json({ error: "Failed to update Save to Spotify" });
    }
  });

  router.post("/api/spotify/auth/start", async (_req, res) => {
    try {
      const result = await startSpotifyHeadlessAuth(getConfig());
      res.status(result.ok ? 200 : 500).json(result);
    } catch (err) {
      console.error("[admin] Spotify auth start failed:", err);
      res.status(500).json({ error: "Failed to start Spotify authentication" });
    }
  });

  router.post("/api/spotify/auth/complete", async (req, res) => {
    try {
      const result = await completeSpotifyHeadlessAuth(
        getConfig(),
        String(req.body?.redirectUrl ?? "")
      );
      res.status(result.ok ? 200 : 500).json(result);
    } catch (err) {
      console.error("[admin] Spotify auth complete failed:", err);
      res.status(500).json({ error: "Failed to complete Spotify authentication" });
    }
  });

  router.post("/api/spotify/auth/cancel", (_req, res) => {
    const result = cancelSpotifyHeadlessAuth();
    res.json(result);
  });

  // Only selection IDs cross the process boundary. The worker rechecks them against current state.
  router.get("/api/imports", (_req, res) => {
    if (state.recoveryReason()) return res.json({ runs: [], deleted: [], failures: [], providers: [] });
    const snapshot = state.getImportSnapshot();
    const limit = getConfig().schedule.max_articles_per_run ?? DEFAULT_MAX_ARTICLES_PER_RUN;
    const runs = snapshot.runs.map(run => ({
      ...run,
      issues: run.issues.map(({ bookmarkId, title, stage }) => ({ bookmarkId, title, stage })),
      retryable: Math.min(limit, run.issues.filter(issue => isRetryable(issue, snapshot.excluded)).length),
    }));
    const failures = Array.from(snapshot.failures.values(), ({ bookmarkId, title, stage, attempts, nextRetryAt }) =>
      ({ bookmarkId, title, stage, attempts, nextRetryAt }));
    const deleted = snapshot.deleted.map(({ bookmarkId, title, source, deletedAt }) =>
      ({ bookmarkId, title, source, deletedAt }));
    res.set("Cache-Control", "private, no-store").json({ runs, deleted, failures, providers: state.getProviderPauses() });
  });

  router.post("/api/imports/articles/:id/retry", (req, res) => {
    if (!state.getImportSnapshot().failures.has(req.params.id)) {
      return res.status(404).json({ error: "No outstanding failure for this article." });
    }
    startImport(res, { kind: "retry", bookmarkId: req.params.id });
  });

  router.post("/api/imports/:id/retry", (req, res) => {
    const { runs, excluded } = state.getImportSnapshot();
    const run = runs.find(run => run.id === req.params.id);
    if (!run) return res.status(404).json({ error: "Import no longer in history." });
    if (!run.issues.some(issue => isRetryable(issue, excluded))) {
      return res.status(409).json({ error: "No failed articles remain to retry." });
    }
    startImport(res, { kind: "retry", runId: run.id });
  });

  router.post("/api/deleted/:id/reimport", (req, res) => {
    if (!state.getDeletedBookmarks().some(ep => ep.bookmarkId === req.params.id)) {
      return res.status(404).json({ error: "Deleted episode not found." });
    }
    startImport(res, { kind: "reimport", bookmarkId: req.params.id });
  });

  router.post("/api/trigger", (_req, res) => startImport(res, { kind: "manual" }));

  function startImport(res: Response, request: ImportRequest) {
    const onboarding = getOnboardingStatus(getConfig(), state.getImportStatus());

    if (!onboarding.runnable) {
      res.status(409).json({
        status: "blocked",
        message: "Complete setup before running the pipeline",
        onboarding,
      });
      return;
    }

    if (!imports.start(request)) {
      res.status(409).json({ status: "busy", importStatus: imports.status, message: "An import is already queued or running" });
      return;
    }
    res.status(request.kind === "manual" ? 200 : 202)
      .json({ status: "started", importStatus: imports.status, message: "Pipeline run triggered" });
  }

  return router;
}

export function mergeConfigUpdate(
  current: AppConfig,
  updates: unknown,
  mode: ConfigValidationMode = "draft"
): AppConfig {
  if (!updates || typeof updates !== "object" || Array.isArray(updates)) {
    throw new ConfigValidationError(["Config update must be an object"]);
  }

  assertSafeKeys(updates);
  const typedUpdates = updates as Partial<AppConfig>;
  if (typedUpdates.admin?.password_hash !== undefined || typedUpdates.admin?.session_secret !== undefined) {
    throw new ConfigValidationError(["Admin hashes and session secrets are managed by the server"]);
  }
  if (typedUpdates.server?.trusted_proxies !== undefined &&
      JSON.stringify(typedUpdates.server.trusted_proxies) !== JSON.stringify(current.server.trusted_proxies)) {
    throw new ConfigValidationError(["server.trusted_proxies can only be changed in the YAML file"]);
  }
  const merged = deepMerge(structuredClone(current), typedUpdates) as AppConfig;

  // Don't overwrite masked fields
  if (typedUpdates.instapaper?.password === "••••••••") {
    merged.instapaper.password = current.instapaper.password;
  }
  if (typedUpdates.instapaper?.consumer_secret === "••••••••") {
    merged.instapaper.consumer_secret = current.instapaper.consumer_secret;
  }
  if (typedUpdates.translation?.api_key === "••••••••") {
    merged.translation.api_key = current.translation.api_key;
  }
  if (typedUpdates.tts?.openai?.api_key === "••••••••" && merged.tts.openai) {
    merged.tts.openai.api_key = current.tts.openai?.api_key ?? "";
  }
  if (typedUpdates.admin?.password === "••••••••") {
    if (current.admin?.password) merged.admin!.password = current.admin.password;
    else delete merged.admin!.password;
  } else if (typedUpdates.admin?.password !== undefined) {
    delete merged.admin!.password_hash;
  }

  applyEnvOverrides(merged);
  validateConfig(merged, { mode });
  return merged;
}

function requiredFieldErrors(paths: string[]): Record<string, string> {
  return Object.fromEntries(paths.map(path => [path, "This field is required."]));
}

function configFieldFeedback(error: ConfigValidationError) {
  const fieldErrors = requiredFieldErrors(error.missingFields);
  const formErrors: string[] = [];
  for (const issue of error.issues) {
    if (error.missingFields.length && issue.startsWith("Missing required config fields: ")) continue;
    const match = /^(\w+(?:\.\w+)+) (.+)$/.exec(issue);
    if (match) {
      const [, path, detail] = match;
      fieldErrors[path] ??= `This field ${detail}.`;
    } else {
      formErrors.push(issue);
    }
  }
  return { fieldErrors, formErrors };
}

function compactHeader(value?: string): string {
  if (!value) return "-";
  return value.replace(/\s+/g, " ").trim();
}

function maskConfiguredSecret(value: unknown): string {
  return typeof value === "string" && value.trim().length > 0 ? "••••••••" : "";
}

function assertSafeKeys(value: object, depth = 0): void {
  if (depth > 8) throw new ConfigValidationError(["Config update is nested too deeply"]);
  for (const [key, child] of Object.entries(value)) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") {
      throw new ConfigValidationError(["Unsupported configuration key"]);
    }
    if (child && typeof child === "object") assertSafeKeys(child, depth + 1);
  }
}

function deepMerge(target: Record<string, any>, source: Record<string, any>): Record<string, any> {
  for (const [key, value] of Object.entries(source)) {
    if (Object.hasOwn(target, key) && target[key] && typeof target[key] === "object" &&
        !Array.isArray(target[key]) && value && typeof value === "object" && !Array.isArray(value)) {
      deepMerge(target[key], value);
    } else {
      target[key] = value;
    }
  }
  return target;
}
