import { Router } from "express";
import { unlinkSync, existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { AppConfig } from "./types.js";
import { isAudioFilename, sendAudio } from "./audio.js";
import type { ImportRunner } from "./scheduler.js";
import { StateManager } from "./state.js";
import { SpotifyRetryError, SpotifyRetryManager, spotifyRetryIssue } from "./spotify-retry.js";
import { getSpotifyCapacity } from "./spotify-capacity.js";
import {
  ConfigValidationError,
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
import { DEFAULT_OPENAI_TTS, getTtsConfigIssues, resolveTtsConfig } from "./tts-config.js";
import { listTtsModels, TTS_VOICE_SUGGESTIONS } from "./tts-catalog.js";
import {
  DEFAULT_TEXT_PROMPT_TEMPLATE,
  DEFAULT_TITLE_PROMPT_TEMPLATE,
} from "./translation-prompts.js";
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
  onConfigChanged?: (config: AppConfig) => void
): Router {
  const router = Router();
  const audioDir = resolve(getConfig().data_dir, "audio");
  const spotifyRetries = new SpotifyRetryManager(getConfig, state);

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

  // ── Admin page ──
  router.get("/admin", (_req, res) => {
    res.set("Content-Type", "text/html; charset=utf-8");
    res.send(renderAdminPage());
  });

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
    const episodes = state.getProcessedBookmarks();
    res.json(getOnboardingStatus(getConfig(), {
      episodeCount: episodes.length,
      lastRun: state.getLastRun(),
    }));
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
    const episodes = state.getProcessedBookmarks();
    res.set("Cache-Control", "no-store");
    res.json(episodes.map(episode => ({
      ...episode,
      spotifyRetry: spotifyRetries.getJob(episode.bookmarkId),
      spotifyRetryIssue: episode.spotify?.error || episode.spotify?.awaitingApproval ? spotifyRetryIssue(getConfig()) : undefined,
    })));
  });

  router.get("/api/episodes/:id/audio", (req, res, next) => {
    res.set("Cache-Control", "private, no-store");
    const episode = state.getProcessedBookmarks().find(ep => ep.bookmarkId === req.params.id);
    if (!episode) {
      res.status(404).json({ error: "Episode not found" });
      return;
    }
    sendAudio(res, next, audioDir, episode.filename);
  });

  router.post("/api/episodes/:id/spotify/retry", (req, res) => {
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
    if (spotifyRetries.getJob(bookmarkId)) {
      return res.status(409).json({ error: "Wait for the Spotify retry to finish before deleting this episode." });
    }
    const episodes = state.getProcessedBookmarks();
    const episode = episodes.find((e) => e.bookmarkId === bookmarkId);

    if (!episode || !isAudioFilename(episode.filename)) {
      return res.status(404).json({ error: "Episode not found" });
    }

    // Keep the playable file if persisting the deletion fails (e.g. a busy state lock).
    if (!state.removeProcessed(bookmarkId)) {
      return res.status(404).json({ error: "Episode not found" });
    }

    const audioPath = join(audioDir, episode.filename);
    if (existsSync(audioPath)) {
      try {
        unlinkSync(audioPath);
      } catch (err) {
        console.error("[admin] Failed to delete audio:", err);
      }
    }

    res.json({ status: "ok", message: "Episode deleted" });
  });

  // ── API: Pipeline status ──
  router.get("/api/status", (_req, res) => {
    const episodes = state.getProcessedBookmarks();
    res.set("Cache-Control", "no-store");
    res.json({
      episodeCount: episodes.length,
      lastRun: state.getLastRun(),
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
    try {
      const capacity = await getSpotifyCapacity(config, state);
      res.json({ enabled: true, ...capacity, autoDelete: config.spotify_upload.auto_delete_oldest === true });
    } catch {
      res.status(502).json({ error: "Could not check Spotify episodes. Check authentication and the show ID." });
    }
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

  // ── API: Trigger pipeline ──
  router.post("/api/trigger", (_req, res) => {
    const episodes = state.getProcessedBookmarks();
    const onboarding = getOnboardingStatus(getConfig(), {
      episodeCount: episodes.length,
      lastRun: state.getLastRun(),
    });

    if (!onboarding.runnable) {
      res.status(409).json({
        status: "blocked",
        message: "Complete setup before running the pipeline",
        onboarding,
      });
      return;
    }

    if (!imports.start()) {
      res.status(409).json({ status: "busy", importStatus: imports.status, message: "An import is already queued or running" });
      return;
    }
    res.json({ status: "started", importStatus: imports.status, message: "Pipeline run triggered" });
  });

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

// ── HTML Template ──

function renderAdminPage(): string {
  const defaultOpenAiTtsJs = JSON.stringify(DEFAULT_OPENAI_TTS);
  const ttsVoiceSuggestionsJs = JSON.stringify(TTS_VOICE_SUGGESTIONS);
  const defaultTitlePromptJs = JSON.stringify(DEFAULT_TITLE_PROMPT_TEMPLATE);
  const defaultTextPromptJs = JSON.stringify(DEFAULT_TEXT_PROMPT_TEMPLATE);

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<link rel="icon" href="data:,">
<title>Instapod Admin</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600&family=Newsreader:opsz,wght@6..72,400;6..72,500&display=swap" rel="stylesheet">
<style>
:root {
  --bg: #f6f4ef;
  --surface: #ffffff;
  --surface2: #efece5;
  --input-bg: #fbfaf7;
  --border: #e3ded4;
  --border-strong: #ccc5b7;
  --text: #191917;
  --text2: #5f5d57;
  --accent: #1f4e43;
  --accent-hover: #173d34;
  --accent-fg: #f7f5f0;
  --accent-soft: rgba(31, 78, 67, 0.09);
  --accent-soft-hover: rgba(31, 78, 67, 0.16);
  --accent-text: #1f4e43;
  --danger: #b42318;
  --danger-soft: rgba(180, 35, 24, 0.08);
  --danger-text: #b42318;
  --success: #1f6b48;
  --success-soft: rgba(31, 107, 72, 0.1);
  --warning: #9a5b13;
  --warning-soft: rgba(154, 91, 19, 0.11);
  --focus: rgba(31, 78, 67, 0.32);
  --shadow-pop: 0 10px 28px rgba(25, 25, 23, 0.1);
  --backdrop: rgba(25, 25, 23, 0.45);
  --radius: 10px;
  --font: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
  --font-display: 'Newsreader', Georgia, 'Times New Roman', serif;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #131412;
    --surface: #1b1d1a;
    --surface2: #242722;
    --input-bg: #151714;
    --border: #2c2f2a;
    --border-strong: #3d413a;
    --text: #eae8e2;
    --text2: #9d9b93;
    --accent: #74a38f;
    --accent-hover: #84b39f;
    --accent-fg: #0f1412;
    --accent-soft: rgba(116, 163, 143, 0.13);
    --accent-soft-hover: rgba(116, 163, 143, 0.22);
    --accent-text: #92bfa9;
    --danger: #d95b55;
    --danger-soft: rgba(217, 91, 85, 0.13);
    --danger-text: #f08d88;
    --success: #63b387;
    --success-soft: rgba(99, 179, 135, 0.14);
    --warning: #dba354;
    --warning-soft: rgba(219, 163, 84, 0.14);
    --focus: rgba(116, 163, 143, 0.38);
    --shadow-pop: 0 12px 32px rgba(0, 0, 0, 0.45);
    --backdrop: rgba(0, 0, 0, 0.65);
  }
}
* { box-sizing: border-box; margin: 0; padding: 0; }
body {
  font-family: var(--font);
  background: var(--bg);
  color: var(--text);
  line-height: 1.55;
  min-height: 100vh;
  -webkit-font-smoothing: antialiased;
}
.container {
  max-width: 940px;
  margin: 0 auto;
  padding: 24px 20px 48px;
}
header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 24px;
  padding-bottom: 18px;
  border-bottom: 1px solid var(--border);
}
header h1 {
  font-family: var(--font-display);
  font-size: 1.65rem;
  font-weight: 500;
  letter-spacing: -0.02em;
  color: var(--text);
}
.badge {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 10px;
  border-radius: 999px;
  font-size: 0.78rem;
  font-weight: 500;
  border: 1px solid transparent;
}
.badge.ok { background: var(--success-soft); color: var(--success); }
.badge.running { background: var(--accent-soft); color: var(--accent-text); }
.badge.warning { background: var(--warning-soft); color: var(--warning); }

.card {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 22px 24px;
  margin-bottom: 18px;
}
.card h2 {
  font-size: 1.05rem;
  font-weight: 600;
  letter-spacing: -0.015em;
  margin-bottom: 16px;
  display: flex;
  align-items: center;
  gap: 8px;
}
.card h2 .icon {
  font-size: 0.92rem;
  font-weight: 500;
  color: var(--text2);
  font-variant-numeric: tabular-nums;
}

.setup-hero {
  display: grid;
  grid-template-columns: minmax(0, 1.5fr) minmax(220px, 0.8fr);
  gap: 16px;
  align-items: stretch;
  margin-bottom: 18px;
}
@media (max-width: 760px) { .setup-hero { grid-template-columns: 1fr; } }
.setup-panel {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 22px;
}
.setup-panel h2 {
  font-size: 1.15rem;
  font-weight: 600;
  letter-spacing: -0.015em;
  margin-bottom: 6px;
}
.setup-panel p {
  color: var(--text2);
  font-size: 0.9rem;
}
.setup-progress {
  display: flex;
  flex-direction: column;
  justify-content: center;
  gap: 6px;
}
.setup-progress .big {
  font-family: var(--font-display);
  font-size: 2.3rem;
  font-weight: 500;
  line-height: 1.05;
  font-variant-numeric: tabular-nums;
}
.setup-progress .caption {
  color: var(--text2);
  font-size: 0.85rem;
}
.setup-steps {
  display: grid;
  gap: 10px;
  margin-top: 14px;
}
.setup-step {
  display: grid;
  grid-template-columns: auto 1fr;
  gap: 10px;
  padding: 12px;
  background: var(--input-bg);
  border: 1px solid var(--border);
  border-radius: 8px;
}
.setup-step .mark {
  width: 24px;
  height: 24px;
  border-radius: 999px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 0.8rem;
  font-weight: 600;
  background: var(--surface2);
  color: var(--text2);
}
.setup-step.complete .mark { background: var(--success-soft); color: var(--success); }
.setup-step.missing .mark { background: var(--warning-soft); color: var(--warning); }
.setup-step.blocked .mark { background: var(--danger-soft); color: var(--danger-text); }
.setup-step.optional .mark { background: var(--surface2); color: var(--text2); }
.setup-step .title {
  font-weight: 500;
  font-size: 0.92rem;
}
.setup-step .detail {
  color: var(--text2);
  font-size: 0.82rem;
  margin-top: 2px;
}
.setup-actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px;
  margin-top: 14px;
}
.setup-blockers {
  margin-top: 12px;
  color: var(--warning);
  font-size: 0.82rem;
}
.setup-blockers ul {
  margin-left: 18px;
}

/* Status bar */
.status-bar {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
  gap: 14px;
  margin-bottom: 22px;
}
.stat {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 15px 18px;
}
.stat .label { font-size: 0.8rem; color: var(--text2); margin-bottom: 4px; }
.stat .value { font-size: 1.35rem; font-weight: 600; letter-spacing: -0.02em; font-variant-numeric: tabular-nums; }
.capacity-heading { display: flex; align-items: center; justify-content: space-between; }
.capacity-refresh { background: none; border: 0; color: var(--text2); cursor: pointer; font-size: 1rem; padding: 0 4px; }
.capacity-refresh:hover { color: var(--text); }
#spotifyMeter { width: 100%; height: 5px; appearance: none; border: 0; border-radius: 6px; background: var(--border); --fill: var(--success); }
#spotifyMeter:not([hidden]) { display: block; margin: 8px 0; }
#spotifyMeter[data-full="true"] { --fill: var(--warning); }
#spotifyMeter::-webkit-progress-bar { background: var(--border); border-radius: 6px; }
#spotifyMeter::-webkit-progress-value { background: var(--fill); border-radius: 6px; }
#spotifyMeter::-moz-progress-bar { background: var(--fill); border-radius: 6px; }
#spotifyCapacity[aria-busy="true"] .capacity-refresh { opacity: 0.5; }
#spotifyCapacityNote { margin-top: 0; }
.spotify-limit { grid-column: 1 / -1; display: grid; grid-template-columns: 1fr 1fr; gap: 14px; border-top: 1px solid var(--border); padding-top: 14px; }
.spotify-switch { display: flex; align-items: center; gap: 10px; cursor: pointer; font-size: 0.9rem; font-weight: 500; }
.spotify-switch input { appearance: none; flex: none; width: 36px; height: 21px; padding: 3px; border-radius: 16px; background: var(--border-strong); cursor: pointer; transition: background-color 150ms ease; }
.spotify-switch input::before { content: ""; display: block; width: 15px; height: 15px; border-radius: 50%; background: #ffffff; }
.spotify-switch input:checked { background: var(--accent); }
.spotify-switch input:checked::before { transform: translateX(15px); }
.spotify-switch input:focus-visible { outline: 2px solid var(--focus); outline-offset: 3px; }
#spotifyReview { margin: auto; width: min(440px, 92vw); padding: 24px; background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); color: var(--text); overflow-wrap: anywhere; box-shadow: var(--shadow-pop); }
#spotifyReview::backdrop { background: var(--backdrop); }
#spotifyReview h2 { font-size: 1.08rem; font-weight: 600; }
#spotifyReview p { margin: 12px 0; font-size: 0.9rem; }
#spotifyReview form { margin-top: 20px; display: flex; justify-content: flex-end; gap: 10px; }
@media (max-width: 600px) {
  .spotify-limit { grid-template-columns: 1fr; }
  .status-bar { grid-template-columns: 1fr 1fr; gap: 10px; }
  .stat { padding: 12px 14px; }
  .stat .value { font-size: 1.15rem; }
  .tabs { gap: 16px; }
  .tabs .tab { padding: 10px 2px; font-size: 0.82rem; }
}

/* Buttons */
.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 8px 16px;
  border: 1px solid transparent;
  border-radius: 8px;
  font-family: var(--font);
  font-size: 0.85rem;
  font-weight: 500;
  cursor: pointer;
  transition: background-color 150ms ease, border-color 150ms ease, color 150ms ease, transform 150ms cubic-bezier(0.22, 1, 0.36, 1);
}
.btn:hover { transform: translateY(-1px); }
.btn:active { transform: translateY(0); }
.btn:disabled {
  opacity: 0.52;
  cursor: not-allowed;
  transform: none;
}
.btn:focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; }
.btn-primary {
  background: var(--accent);
  color: var(--accent-fg);
}
.btn-primary:hover:enabled { background: var(--accent-hover); }
.btn-danger { background: var(--danger); color: #ffffff; }
.btn-danger:hover:enabled { opacity: 0.92; }
.btn-ghost {
  background: transparent;
  color: var(--text2);
  border-color: var(--border);
}
.btn-ghost:hover:enabled { background: var(--surface2); border-color: var(--border-strong); color: var(--text); }
.btn-sm { padding: 5px 12px; font-size: 0.8rem; }

.tts-check {
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 10px 12px;
  margin-top: 6px;
  font-size: 0.82rem;
  color: var(--text2);
  background: var(--input-bg);
}
.tts-check[data-state="checking"] { border-color: var(--accent); color: var(--accent-text); }
.tts-check[data-state="verified"] { border-color: var(--success); color: var(--success); }
.tts-check[data-state="failed"] { border-color: var(--danger); color: var(--danger-text); }
.tts-check-title { display: block; font-weight: 600; }
.tts-check-detail { display: block; color: var(--text2); margin-top: 4px; }
.tts-model-picker { display: flex; gap: 8px; }
.tts-model-picker input { flex: 1; min-width: 0; width: 0; }
.tts-model-picker button { white-space: nowrap; }
#tts-openai-fields > .form-group { min-width: 0; }

/* Form elements */
.form-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 14px;
}
@media (max-width: 600px) { .form-grid { grid-template-columns: 1fr; } }
.form-group { display: flex; flex-direction: column; gap: 5px; }
.form-group.full { grid-column: 1 / -1; }
.form-group label {
  font-size: 0.83rem;
  font-weight: 500;
  color: var(--text2);
}
.form-group input, .form-group select, .form-group textarea {
  padding: 9px 12px;
  background: var(--input-bg);
  border: 1px solid var(--border);
  border-radius: 8px;
  color: var(--text);
  font-family: var(--font);
  font-size: 0.9rem;
  outline: none;
  transition: border-color 150ms ease, box-shadow 150ms ease;
}
.form-group input:focus, .form-group select:focus, .form-group textarea:focus {
  border-color: var(--accent);
  box-shadow: 0 0 0 3px var(--focus);
}
.form-help {
  margin-top: 3px;
  font-size: 0.78rem;
  color: var(--text2);
  line-height: 1.45;
}
.form-help code {
  background: var(--surface2);
  padding: 1px 5px;
  border-radius: 4px;
  font-size: 0.76rem;
}
.field-with-action {
  display: flex;
  gap: 8px;
  align-items: center;
}
.field-with-action input { flex: 1; min-width: 0; }
@media (max-width: 600px) {
  .field-with-action {
    flex-direction: column;
    align-items: stretch;
  }
  .field-with-action .btn {
    justify-content: center;
  }
}
.checkbox-row {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  color: var(--text);
  font-size: 0.9rem;
  font-weight: 500;
}
.checkbox-row input { width: 16px; height: 16px; accent-color: var(--accent); }
/* Spotify settings */
.spotify-card { --muted: var(--text2); --target: 36px; overflow-wrap: anywhere; }
.spotify-card [hidden] { display: none; }
.spotify-heading, .spotify-release, .spotify-actions {
  display: flex;
  align-items: center;
  gap: 10px;
}
.spotify-heading { flex-wrap: wrap; }
.spotify-heading h2 { margin: 0; line-height: 1.3; letter-spacing: -0.02em; }
.spotify-mark { flex: none; width: 36px; height: 36px; }
#spotifyStatus { flex: 1 1 140px; min-width: 0; }
#spotifyStatusMain, .spotify-version, #spotifyStatusDetail, #spotifyCliPathHint {
  font-size: 0.81rem;
  line-height: 1.45;
  color: var(--muted);
}
#spotifyStatusMain { display: flex; align-items: center; gap: 6px; margin-top: 2px; }
#spotifyStatusMain::before { content: ''; flex: none; width: 7px; height: 7px; border-radius: 50%; background: currentColor; }
#spotifyStatus.status-ok #spotifyStatusMain { color: var(--success); }
#spotifyStatusDetail:not(:empty) { margin-top: 10px; }
.spotify-release {
  flex-wrap: wrap;
  justify-content: space-between;
  margin: 16px 0 0;
  padding: 14px 0;
  border-block: 1px solid var(--border);
}
.spotify-cli {
  position: relative;
  display: flex;
  flex-direction: column;
  justify-content: center;
  gap: 3px;
  min-height: var(--target);
}
.spotify-release a {
  color: inherit;
  font-size: 0.92rem;
  font-weight: 550;
  line-height: 1.35;
  text-decoration: none;
}
.spotify-release a::after { content: ''; position: absolute; inset: 0; }
.spotify-release a svg { width: 13px; height: 13px; vertical-align: -1px; color: var(--muted); }
.spotify-version { font-weight: 400; font-variant-numeric: tabular-nums; }
#spotifyVersion:not(:empty) + #spotifyVersionDetail:not(:empty)::before { content: '·'; margin: 0 6px; color: var(--muted); }
#spotifyVersionDetail[data-state="available"] { color: var(--warning); }
#spotifyVersionDetail[data-state="error"], #spotifyStatus.status-error #spotifyStatusMain { color: var(--danger-text); }
.spotify-actions { flex-wrap: wrap; gap: 8px; }
.spotify-card :is(button, summary) {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: var(--target);
  padding: 0 12px;
  gap: 8px;
  border: 1px solid transparent;
  border-radius: 8px;
  background: transparent;
  color: var(--text);
  cursor: pointer;
  touch-action: manipulation;
  font: 500 0.84rem/1.35 var(--font);
  transition: background-color 140ms ease, border-color 140ms ease, color 140ms ease;
}
.spotify-card button:disabled { opacity: 0.55; cursor: default; }
.spotify-card :is(button, summary, a):focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; }
.spotify-card .spotify-primary { background: var(--accent); color: var(--accent-fg); }
#spotifyCheckBtn { background: var(--accent-soft); color: var(--accent-text); }
.spotify-card summary { list-style: none; }
.spotify-card summary::-webkit-details-marker { display: none; }
.spotify-options { position: relative; }
.spotify-options summary { width: var(--target); padding: 0; color: var(--muted); }
.spotify-options[open] summary { background: var(--surface2); color: var(--text); }
.spotify-options > div {
  position: absolute;
  z-index: 2;
  inset: calc(100% + 6px) 0 auto auto;
  width: min(208px, 70vw);
  padding: 5px;
  background: var(--surface);
  border: 1px solid var(--border-strong);
  border-radius: 10px;
  box-shadow: var(--shadow-pop);
}
.spotify-options button { width: 100%; justify-content: flex-start; font-weight: 500; }
.spotify-card .spotify-switch { justify-content: space-between; min-height: var(--target); }
.spotify-card .spotify-switch input { order: 1; }
.spotify-card .form-group, .spotify-card .form-group > * { min-width: 0; }
.spotify-card .form-group label { font-size: 0.83rem; color: var(--text2); }
.spotify-card .form-help { color: var(--muted); line-height: 1.5; }
#spotifyCliPathHint:empty { display: none; }
.spotify-advanced { grid-column: 1 / -1; border-top: 1px solid var(--border); padding-top: 10px; }
.spotify-advanced summary { width: 100%; justify-content: space-between; padding: 0; color: var(--muted); }
.spotify-advanced[open] svg { transform: rotate(180deg); }
.spotify-advanced .form-grid { margin-top: 12px; align-items: end; }
@media (max-width: 600px), (pointer: coarse) {
  .spotify-card { --target: 44px; }
  .spotify-card .form-group :is(input, textarea, select) { min-height: 44px; font-size: 1rem; }
}
@media (max-width: 600px) {
  .spotify-card { padding: 18px; }
  .spotify-actions:has(#spotifyInstallBtn:not([hidden])) { flex-basis: 100%; }
  .spotify-actions button { flex: auto; }
}
@media (max-width: 480px) {
  #spotifyAuthBtn { order: 1; flex-basis: 100%; }
}
@media (max-width: 365px) {
  .spotify-actions { flex-basis: 100%; }
}
@media (hover: hover) and (pointer: fine) {
  .spotify-options :is(summary, button:enabled):hover { background: var(--surface2); }
  .spotify-release a:hover, .spotify-advanced summary:hover { color: var(--accent-text); }
  #spotifyCheckBtn:enabled:hover { background: var(--accent-soft-hover); }
  .spotify-primary:enabled:hover { background: var(--accent-hover); }
}
@media (prefers-reduced-motion: no-preference) {
  .spotify-card :is(button, summary), .spotify-switch input::before { transition: transform 140ms cubic-bezier(.23, 1, .32, 1), background-color 140ms ease; }
  .spotify-card :is(button:enabled, summary):active:not(:focus-visible) { transform: scale(.97); }
  .spotify-switch input:focus-visible::before { transition: none; }
}
.auth-panel { display: none; margin-top: 12px; gap: 12px; }
.auth-panel.active { display: grid; }
.auth-panel a { display: flex; align-items: center; min-height: var(--target); color: var(--accent-text); font-size: 0.9rem; }
.auth-panel textarea { width: 100%; resize: vertical; }
.auth-panel > div:last-child { display: flex; justify-content: flex-end; gap: 8px; flex-wrap: wrap; }

/* Episode list */
.playlist {
  --target: 38px;
  --column-gap: 12px;
  --spotify-width: 112px;
  --muted: var(--text2);
  padding: 0 20px 6px;
  line-height: 1.4;
}
.episode-grid {
  display: grid;
  grid-template-columns: var(--target) minmax(0, 1fr) var(--spotify-width) var(--target) var(--target);
  column-gap: var(--column-gap);
  align-items: center;
  min-height: 70px;
}
.playlist-heading {
  min-height: 52px;
  border-bottom: 1px solid var(--border);
  font-size: 0.8rem;
  font-weight: 500;
  color: var(--muted);
}
.playlist-heading h2 {
  grid-column: 1 / 3;
  color: var(--text);
  margin: 0;
  padding-left: 2px;
  letter-spacing: -0.02em;
}
.playlist-heading span { padding-left: 6px; }
.playlist:has(#spotifyColumn[hidden]) .episode-grid { grid-template-columns: var(--target) minmax(0, 1fr) var(--target) var(--target); }
.episode-list { list-style: none; }
.episode-item + .episode-item { border-top: 1px solid var(--border); }
.episode-info { padding: 10px 0; overflow-wrap: anywhere; }
.episode-title {
  font-size: 0.94rem;
  font-weight: 500;
  letter-spacing: -0.015em;
  text-wrap: pretty;
}
.episode-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 2px 7px;
  margin-top: 3px;
  font-size: 0.79rem;
  font-variant-numeric: tabular-nums;
  color: var(--muted);
}
.episode-meta > * + *::before { content: '·'; margin-right: 7px; }
.episode-list button, .episode-status {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: var(--target);
  font: 500 0.8rem/1.35 var(--font);
  color: var(--muted);
}
.episode-list button {
  border: 0;
  border-radius: 8px;
  background: transparent;
  cursor: pointer;
  touch-action: manipulation;
}
.episode-list button:disabled { opacity: 0.5; cursor: not-allowed; }
.episode-list button:focus-visible { outline: 2px solid var(--focus); outline-offset: 1px; }
.episode-list svg { width: 16px; height: 16px; flex: none; }
.episode-play span {
  display: grid;
  place-items: center;
  width: 32px;
  height: 32px;
  border-radius: 50%;
  background: var(--surface2);
  border: 1px solid var(--border);
  color: var(--text);
  transition: background-color 140ms ease, border-color 140ms ease, color 140ms ease;
}
.episode-play svg { width: 13px; height: 13px; fill: currentColor; }
.episode-play[data-playing="true"] span { background: var(--accent); border-color: var(--accent); color: var(--accent-fg); }
.episode-edit-btn { grid-column: -3; }
.episode-delete { grid-column: -2; }
.episode-delete svg { width: 17px; height: 17px; }
.episode-grid .episode-status { justify-content: flex-start; padding: 0 6px; }
.episode-uploaded svg { color: var(--success); stroke-width: 2.4; }
.episode-grid .episode-progress { color: var(--accent-text); }
.episode-grid .episode-review { color: var(--warning); }
.episode-review svg:last-child { width: 13px; }
.episode-review[aria-expanded="true"] svg:last-child { transform: rotate(180deg); }
.episode-panel:not([hidden]), .episode-playback:not([hidden]) {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 0 0 13px calc(var(--target) + var(--column-gap));
  color: var(--muted);
  font-size: 0.81rem;
}
.episode-panel { flex-wrap: wrap; }
.episode-panel > div { flex: 1 1 220px; min-width: 0; overflow-wrap: anywhere; }
.episode-panel strong { display: block; color: var(--text); font-weight: 600; }
.episode-panel pre { white-space: pre-wrap; font: inherit; }
.episode-panel button { border: 1px solid var(--border); padding: 0 12px; color: var(--text); }
.episode-panel .episode-confirm, .episode-delete[aria-expanded="true"] { color: var(--danger-text); }
.episode-edit-btn[aria-expanded="true"], .episode-panel .episode-save { color: var(--accent-text); }
.episode-title-input {
  flex: 1 1 220px;
  min-width: 0;
  min-height: var(--target);
  padding: 6px 10px;
  background: var(--input-bg);
  border: 1px solid var(--border);
  border-radius: 8px;
  color: var(--text);
  font-family: var(--font);
  font-size: 0.88rem;
  outline: none;
  transition: border-color 150ms ease, box-shadow 150ms ease;
}
.episode-title-input:focus { border-color: var(--accent); box-shadow: 0 0 0 3px var(--focus); }
.episode-title-input[aria-invalid="true"] { border-color: var(--danger); }
.episode-panel.episode-undo:not([hidden]) { min-height: 70px; padding: 8px; }
.episode-undo button { color: var(--accent-text); }
.spotify-retry-issue { color: var(--warning); margin-top: 4px; }
.episode-playback { flex-wrap: wrap; font-variant-numeric: tabular-nums; }
.episode-playback input { flex: 1; min-width: 0; accent-color: var(--accent); cursor: pointer; }
.episode-playback-error:not(:empty) { flex-basis: 100%; }
.episode-playback-error:empty { display: none; }
.episode-playback-error, .field-error { color: var(--danger-text); font-size: 0.82rem; }
.form-group [aria-invalid="true"] { border-color: var(--danger); }
.import-status { margin-top: 4px; }
@media (hover: hover) and (pointer: fine) {
  .episode-play:hover span { background: var(--accent); border-color: var(--accent); color: var(--accent-fg); }
  .episode-delete:enabled:hover, .episode-confirm:enabled:hover { background: var(--danger-soft); color: var(--danger-text); }
  .episode-review:hover { background: var(--warning-soft); }
  .episode-panel button:enabled:not(.episode-confirm):hover { background: var(--surface2); }
}
@media (prefers-reduced-motion: no-preference) {
  .episode-list button:not(:focus-visible) { transition: transform 125ms cubic-bezier(.23, 1, .32, 1); }
  .episode-list button:enabled:not(:focus-visible):active { transform: scale(.97); }
}
@media (pointer: coarse) {
  .playlist { --target: 44px; }
  .episode-playback input { height: 44px; }
}
@media (max-width: 600px) {
  .playlist { --column-gap: 5px; --spotify-width: 52px; padding-inline: 10px; }
  .playlist-heading span { padding: 0; text-align: center; }
  .episode-grid .episode-status { padding: 0; justify-content: center; gap: 2px; }
  .episode-status span { display: none; }
  .episode-title { font-size: 0.88rem; }
  .episode-meta { font-size: 0.76rem; }
  .episode-panel:not([hidden]), .episode-playback:not([hidden]) { padding-inline: 8px; }
  .episode-panel > div { flex-basis: 100%; }
}
@media (max-width: 465px) {
  .playlist { --column-gap: 3px; --spotify-width: 46px; padding-inline: 8px; }
  .playlist-heading h2 { padding-left: 4px; }
  .episode-source { order: -1; flex-basis: 100%; }
  .episode-source::before { display: none; }
  .episode-play span { width: 29px; height: 29px; }
}
@media (max-width: 350px) {
  .playlist { margin-inline: -8px; --column-gap: 2px; --spotify-width: 44px; }
  .episode-title { font-size: 0.84rem; }
}

/* Toast */
.toast {
  position: fixed;
  top: 24px;
  right: 24px;
  max-width: calc(100vw - 48px);
  padding: 11px 18px;
  border-radius: 8px;
  font-size: 0.85rem;
  font-weight: 500;
  color: #ffffff;
  box-shadow: var(--shadow-pop);
  opacity: 0;
  transform: translateY(-10px);
  transition: opacity 220ms ease, transform 220ms cubic-bezier(0.22, 1, 0.36, 1);
  z-index: 100;
  pointer-events: none;
}
.toast.show { opacity: 1; transform: translateY(0); }
.toast.success { background: var(--success); }
.toast.warning { background: var(--warning); color: #ffffff; }
.toast.error { background: var(--danger); }

/* Section toggle */
.section-header {
  cursor: pointer;
  user-select: none;
}
.section-header::after {
  content: '▾';
  margin-left: auto;
  font-size: 0.9rem;
  color: var(--text2);
  transition: transform 0.2s;
}
.section-header.collapsed::after { transform: rotate(-90deg); }

/* Tabs */
.tabs {
  display: flex;
  gap: 24px;
  margin-bottom: 20px;
  border-bottom: 1px solid var(--border);
  overflow-x: auto;
}
.tab {
  appearance: none;
  background: transparent;
  border: 0;
  border-bottom: 2px solid transparent;
  margin-bottom: -1px;
  padding: 10px 2px;
  font-family: var(--font);
  font-size: 0.9rem;
  font-weight: 500;
  cursor: pointer;
  color: var(--text2);
  white-space: nowrap;
  transition: color 150ms ease, border-color 150ms ease;
}
.tab[hidden] { display: none; }
.tab:hover { color: var(--text); }
.tab.active {
  color: var(--text);
  font-weight: 600;
  border-bottom-color: var(--accent);
}
.tab:focus-visible {
  outline: 2px solid var(--focus);
  outline-offset: -2px;
  border-radius: 4px;
}
.tab-content { display: none; }
.tab-content.active { display: block; }

.log-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 12px;
}
.log-viewer {
  margin: 0;
  padding: 14px;
  min-height: 220px;
  max-height: 480px;
  overflow: auto;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--input-bg);
  color: var(--text);
  font-family: ui-monospace, 'SFMono-Regular', Menlo, Monaco, Consolas, monospace;
  font-size: 0.78rem;
  line-height: 1.5;
  white-space: pre-wrap;
  word-break: break-word;
}
.log-meta {
  color: var(--text2);
  font-size: 0.8rem;
  font-variant-numeric: tabular-nums;
}

.spinner {
  display: inline-block;
  width: 14px;
  height: 14px;
  border: 2px solid color-mix(in srgb, currentColor 28%, transparent);
  border-top-color: currentColor;
  border-radius: 50%;
  animation: spin 0.6s linear infinite;
}
@keyframes spin { to { transform: rotate(360deg); } }

.empty-state {
  text-align: center;
  padding: 40px 20px;
  color: var(--text2);
}
@media (prefers-reduced-motion: reduce) {
  .btn, .form-group input, .form-group select, .form-group textarea, .episode-play span, .toast, .tab {
    transition: none;
  }
  .btn:hover { transform: none; }
}
</style>
</head>
<body>
<div class="container">
  <header>
    <h1>Instapod</h1>
    <div style="display:flex;gap:10px;align-items:center;">
      <span class="badge ok" id="statusBadge">● Online</span>
      <button class="btn btn-ghost btn-sm" onclick="doLogout()">Logout</button>
    </div>
  </header>

  <!-- Status bar -->
  <div class="status-bar">
    <div class="stat">
      <div class="label">Episodes</div>
      <div class="value" id="episodeCount">—</div>
    </div>
    <div class="stat" id="spotifyCapacity" hidden>
      <div class="label capacity-heading">
        Spotify episodes
        <button class="capacity-refresh" aria-label="Refresh Spotify capacity" onclick="loadSpotifyCapacity()">↻</button>
      </div>
      <div class="value" id="spotifyCount" role="status">—</div>
      <progress id="spotifyMeter" aria-label="Spotify episodes" hidden></progress>
      <div class="form-help" id="spotifyCapacityNote"></div>
    </div>
    <div class="stat">
      <div class="label">Last Run</div>
      <div class="value" id="lastRun">—</div>
    </div>
    <div class="stat">
      <div class="label">Actions</div>
      <div class="value">
        <button class="btn btn-primary btn-sm" onclick="triggerPipeline()" id="triggerBtn" disabled>
          ▶ Run Now
        </button>
      </div>
      <div id="importStatus" class="form-help import-status" role="status">Checking import status…</div>
    </div>
  </div>

  <!-- Tabs -->
  <div class="tabs" role="tablist">
    <button type="button" class="tab active" onclick="switchTab('episodes')">Episodes</button>
    <button type="button" class="tab" id="tabBtnSetup" onclick="switchTab('setup')" hidden>Setup</button>
    <button type="button" class="tab" onclick="switchTab('config')">Configuration</button>
    <button type="button" class="tab" onclick="switchTab('logs')">Logs</button>
  </div>

  <!-- Setup tab -->
  <div class="tab-content" id="tab-setup">
    <div class="setup-hero">
      <div class="setup-panel">
        <h2>Finish first-run setup</h2>
        <p id="setupSummary">Checking setup status...</p>
        <div class="setup-actions">
          <button class="btn btn-primary" onclick="saveSetupForm()" id="setupSaveBtn">Save setup</button>
          <button class="btn btn-ghost" onclick="switchTab('config')">Advanced configuration</button>
        </div>
        <div class="field-error" id="setupSaveResult" role="alert"></div>
        <div class="setup-blockers" id="setupBlockers"></div>
      </div>
      <div class="setup-panel setup-progress">
        <div class="big" id="setupProgressValue">—</div>
        <div class="caption" id="setupProgressCaption">Required steps complete</div>
      </div>
    </div>

    <div class="card">
      <h2><span class="icon">1</span> Connect Instapaper</h2>
      <div class="form-grid">
        <div class="form-group">
          <label for="setup-instapaper-username">Username</label>
          <input type="text" id="setup-instapaper-username" autocomplete="username">
        </div>
        <div class="form-group">
          <label for="setup-instapaper-password">Password</label>
          <input type="password" id="setup-instapaper-password" autocomplete="current-password">
        </div>
        <div class="form-group">
          <label for="setup-instapaper-consumer_key">Consumer Key</label>
          <input type="text" id="setup-instapaper-consumer_key">
        </div>
        <div class="form-group">
          <label for="setup-instapaper-consumer_secret">Consumer Secret</label>
          <input type="password" id="setup-instapaper-consumer_secret">
        </div>
        <div class="form-group full" style="align-items:flex-start;">
          <button type="button" class="btn btn-ghost btn-sm" onclick="testInstapaper()" id="setupInstapaperTestBtn">Test Instapaper</button>
          <div class="form-help" id="setupInstapaperTestResult" role="status">Add credentials, then test the connection.</div>
        </div>
      </div>
    </div>

    <div class="card">
      <h2><span class="icon">2</span> Configure translation</h2>
      <div class="form-grid">
        <div class="form-group">
          <label for="setup-translation-api_base">API Base URL</label>
          <input type="url" id="setup-translation-api_base">
        </div>
        <div class="form-group">
          <label for="setup-translation-api_key">API Key</label>
          <input type="password" id="setup-translation-api_key">
        </div>
        <div class="form-group">
          <label for="setup-translation-model">Model</label>
          <input type="text" id="setup-translation-model">
        </div>
        <div class="form-group">
          <label for="setup-translation-target_language">Target Language</label>
          <input type="text" id="setup-translation-target_language">
        </div>
        <div class="form-group full" style="align-items:flex-start;">
          <button type="button" class="btn btn-ghost btn-sm" onclick="testTranslation()" id="setupTranslationTestBtn">Test Translation</button>
          <div class="form-help" id="setupTranslationTestResult" role="status">Use any OpenAI-compatible chat completions API.</div>
        </div>
      </div>
    </div>

    <div class="card">
      <h2><span class="icon">3</span> Publish the feed</h2>
      <div class="form-grid">
        <div class="form-group full">
          <label for="setup-server-base_url">Base URL</label>
          <input type="url" id="setup-server-base_url" placeholder="https://pod.example.com" aria-describedby="setup-base-url-help">
          <div class="form-help" id="setup-base-url-help">This is used to generate the public RSS and audio URLs.</div>
        </div>
        <div class="form-group">
          <label for="setup-feed-title">Feed Title</label>
          <input type="text" id="setup-feed-title">
        </div>
        <div class="form-group">
          <label for="setup-feed-author">Feed Author</label>
          <input type="text" id="setup-feed-author">
        </div>
        <div class="form-group full">
          <label for="setup-feed-description">Feed Description</label>
          <input type="text" id="setup-feed-description">
        </div>
        <div class="form-group">
          <label for="setup-feed-language">Language</label>
          <input type="text" id="setup-feed-language" placeholder="sv">
        </div>
      </div>
    </div>

    <div class="card">
      <h2><span class="icon">4</span> Run the first import</h2>
      <div id="setupSteps" class="setup-steps">
        <div class="empty-state">Checking setup...</div>
      </div>
      <div class="setup-actions">
        <div class="form-help" id="setupRunHint">Complete the required setup before running the pipeline.</div>
        <button class="btn btn-primary" onclick="triggerPipeline()" id="setupRunBtn" disabled>Run Now</button>
      </div>
    </div>
  </div>

  <!-- Episodes tab -->
  <div class="tab-content active" id="tab-episodes">
    <div class="card playlist">
      <div class="episode-grid playlist-heading">
        <h2 id="episodesHeading">Episodes</h2>
        <span id="spotifyColumn" hidden>Spotify</span>
      </div>
      <ul class="episode-list" id="episodeList" aria-labelledby="episodesHeading">
        <li class="empty-state">Loading...</li>
      </ul>
      <audio id="episodeAudio" preload="none"></audio>
      <div id="episodePlayer" class="episode-playback" hidden>
        <span id="episodeElapsed">0:00</span>
        <input type="range" id="episodeSeek" min="0" value="0" aria-label="Playback position">
        <span id="episodeDuration"></span>
        <div id="episodeAudioError" class="episode-playback-error" role="status"></div>
      </div>
    </div>
  </div>

  <!-- Logs tab -->
  <div class="tab-content" id="tab-logs">
    <div class="card">
      <h2>Logs</h2>
      <div class="log-toolbar">
        <div class="log-meta" id="logsMeta">Loading...</div>
        <div style="display:flex;align-items:center;gap:10px;">
          <label style="display:flex;align-items:center;gap:6px;color:var(--text2);font-size:0.8rem;">
            <input type="checkbox" id="logs-auto-refresh" checked>
            Auto refresh
          </label>
          <button type="button" class="btn btn-ghost btn-sm" onclick="loadLogs(true)">Refresh</button>
        </div>
      </div>
      <pre class="log-viewer" id="logViewer">Loading logs...</pre>
    </div>
  </div>

  <!-- Config tab -->
  <div class="tab-content" id="tab-config">

    <!-- Instapaper -->
    <div class="card">
      <h2>Instapaper</h2>
      <div class="form-grid">
        <div class="form-group">
          <label>Username</label>
          <input type="text" id="cfg-instapaper-username">
        </div>
        <div class="form-group">
          <label>Password</label>
          <input type="password" id="cfg-instapaper-password">
        </div>
        <div class="form-group">
          <label>Consumer Key</label>
          <input type="text" id="cfg-instapaper-consumer_key">
        </div>
        <div class="form-group">
          <label>Consumer Secret</label>
          <input type="password" id="cfg-instapaper-consumer_secret">
        </div>
        <div class="form-group full" style="align-items:flex-start;">
          <button type="button" class="btn btn-ghost btn-sm" onclick="testCfgInstapaper()" id="cfgInstapaperTestBtn">Test Instapaper</button>
          <div class="form-help" id="cfgInstapaperTestResult" role="status">Test saved or unsaved credentials against Instapaper.</div>
        </div>
      </div>
    </div>

    <!-- Filters -->
    <div class="card">
      <h2>Filters</h2>
      <div class="form-grid">
        <div class="form-group full">
          <label>Tags (comma-separated)</label>
          <input type="text" id="cfg-filters-tags" placeholder="e.g. pod, tech">
        </div>
      </div>
    </div>

    <!-- Translation -->
    <div class="card">
      <h2>Translation</h2>
      <div class="form-grid">
        <div class="form-group">
          <label>API Base URL</label>
          <input type="url" id="cfg-translation-api_base">
        </div>
        <div class="form-group">
          <label>API Key</label>
          <input type="password" id="cfg-translation-api_key">
        </div>
        <div class="form-group">
          <label>Model</label>
          <input type="text" id="cfg-translation-model">
        </div>
        <div class="form-group">
          <label>Target Language</label>
          <input type="text" id="cfg-translation-target_language">
        </div>
        <div class="form-group full">
          <label>Title Prompt</label>
          <textarea id="cfg-translation-title_prompt" rows="3"></textarea>
        </div>
        <div class="form-group full">
          <label>Text Prompt</label>
          <textarea id="cfg-translation-text_prompt" rows="5"></textarea>
          <div class="form-help">Use <code>{{target_language}}</code> to insert the selected target language.</div>
        </div>
        <div class="form-group full" style="align-items:flex-start;">
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            <button type="button" class="btn btn-ghost btn-sm" onclick="testCfgTranslation()" id="cfgTranslationTestBtn">Test Translation</button>
            <button type="button" class="btn btn-ghost btn-sm" onclick="resetTranslationPrompts()">Reset prompts to default</button>
          </div>
          <div class="form-help" id="cfgTranslationTestResult" role="status">Use any OpenAI-compatible chat completions API.</div>
        </div>
      </div>
    </div>

    <!-- TTS -->
    <div class="card" id="tts-settings">
      <h2>Text-to-Speech</h2>
      <div class="form-grid">
        <div class="form-group">
          <label for="cfg-tts-provider">Provider</label>
          <select id="cfg-tts-provider" onchange="updateTtsFields()">
            <option value="edge-tts">Edge TTS (default)</option>
            <option value="openai">OpenAI / compatible</option>
          </select>
        </div>
        <div class="form-group full"><div class="form-help">Changes apply from the next run. Existing episodes keep their audio. Voices are AI-generated.</div></div>
      </div>
      <div class="form-grid" id="tts-edge-fields">
        <div class="form-group">
          <label for="cfg-tts-voice">Edge Voice</label>
          <input type="text" id="cfg-tts-voice" placeholder="sv-SE-SofieNeural">
        </div>
        <div class="form-group">
          <label for="cfg-tts-rate">Rate</label>
          <input type="text" id="cfg-tts-rate" placeholder="+0%">
        </div>
        <div class="form-group">
          <label for="cfg-tts-pitch">Pitch</label>
          <input type="text" id="cfg-tts-pitch" placeholder="+0Hz">
        </div>
      </div>
      <div class="form-grid" id="tts-openai-fields" style="display:none">
        <div class="form-group">
          <label for="cfg-tts-openai-api_mode">API Mode</label>
          <select id="cfg-tts-openai-api_mode" onchange="changeTtsApiMode()">
            <option value="audio-chat">Audio Chat Completions (OpenAI)</option>
            <option value="speech">Speech API (compatible services)</option>
            <option value="realtime">Realtime (OpenAI / compatible WebSocket)</option>
          </select>
        </div>
        <div class="form-group">
          <label for="cfg-tts-openai-api_base">TTS API Base URL</label>
          <input type="url" id="cfg-tts-openai-api_base" placeholder="https://api.openai.com/v1">
        </div>
        <div class="form-group full">
          <label for="cfg-tts-openai-api_key">TTS API Key</label>
          <input type="password" id="cfg-tts-openai-api_key" autocomplete="off">
          <div class="form-help">Separate from translation. Leave empty for local services that do not require authentication.</div>
        </div>
        <div class="form-group">
          <label for="cfg-tts-openai-model">TTS Model</label>
          <div class="tts-model-picker">
            <input type="text" id="cfg-tts-openai-model" list="tts-model-suggestions" placeholder="gpt-audio-1.5">
            <button type="button" class="btn btn-ghost btn-sm" id="tts-fetch-models-btn" onclick="fetchTtsModels()">Fetch models</button>
          </div>
          <datalist id="tts-model-suggestions"><option value="gpt-audio-1.5"></option><option value="gpt-realtime-2.1-mini"></option></datalist>
          <div id="tts-models-status" role="status" aria-live="polite" class="form-help">Fetch models from your service, or enter a name.</div>
          <div class="form-help" id="tts-mode-help"></div>
        </div>
        <div class="form-group">
          <label for="cfg-tts-openai-voice">TTS Voice</label>
          <input type="text" id="cfg-tts-openai-voice" list="tts-voice-suggestions" placeholder="alloy">
          <datalist id="tts-voice-suggestions"></datalist>
          <div class="form-help" id="tts-voice-help">OpenAI voice suggestions. You can also enter your service's own voice name.</div>
        </div>
        <div class="form-group" id="tts-speed-field">
          <label for="cfg-tts-openai-speed">Speaking Speed</label>
          <input type="number" id="cfg-tts-openai-speed" min="0.25" max="4" step="0.05">
          <div class="form-help" id="tts-speed-help"></div>
        </div>
        <div class="form-group full">
          <label for="cfg-tts-openai-instructions">Voice Instructions (optional)</label>
          <textarea id="cfg-tts-openai-instructions" rows="3" maxlength="4096" placeholder="Read calmly and clearly."></textarea>
          <div class="form-help">Describe delivery and tone. Speech API services must support instructions when provided.</div>
        </div>
        <div class="form-group full"><div class="form-help" id="tts-narration-help">The model controls natural spoken delivery. Audio Chat and Realtime accept generated audio without comparing its transcript to the article.</div></div>
      </div>
      <div class="form-grid" style="margin-top:16px">
        <div class="form-group full">
          <label for="tts-preview-text">Voice Preview Text</label>
          <textarea id="tts-preview-text" rows="2" maxlength="500" aria-describedby="tts-preview-help">Det här är ett röstprov från Instapod.</textarea>
          <div class="form-help" id="tts-preview-help">Tests the current connection, model, and voice by generating a short audio sample, including unsaved settings. API usage may be billed. No episode is created.</div>
        </div>
        <div class="form-group full" id="tts-connection-check">
          <button type="button" class="btn btn-ghost btn-sm" id="tts-preview-btn" onclick="previewTts()">Test connection &amp; voice</button>
          <div id="tts-preview-status" role="status" aria-live="polite" aria-atomic="true" class="tts-check" data-state="untested">Not tested.</div>
          <audio id="tts-preview-audio" controls style="display:none;width:100%;margin-top:8px" aria-label="Generated voice preview"></audio>
        </div>
      </div>
    </div>

    <!-- Spotify Upload -->
    <div class="card spotify-card">
      <div class="spotify-heading">
        <svg class="spotify-mark" viewBox="0 0 40 40" aria-hidden="true">
          <circle cx="20" cy="20" r="20" fill="#1ed760"/>
          <g fill="none" stroke="#10131a" stroke-linecap="round">
            <path d="M8 14Q21 10 32.5 16.4" stroke-width="3.3"/>
            <path d="M9.6 20Q20 16.5 30 22.2" stroke-width="2.8"/>
            <path d="M11 25.8Q20.2 23 28 27.5" stroke-width="2.4"/>
          </g>
        </svg>
        <div id="spotifyStatus">
          <h2>Spotify Upload</h2>
          <div id="spotifyStatusMain" role="status">Checking…</div>
        </div>
        <button type="button" class="spotify-primary" onclick="startSpotifyAuth()" id="spotifyAuthBtn" hidden>Authenticate</button>
        <details class="spotify-options" id="spotifyOptions">
          <summary aria-label="More Spotify options" title="More Spotify options">
            <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
              <circle cx="5" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="19" cy="12" r="1.8"/>
            </svg>
          </summary>
          <div>
            <button type="button" onclick="loadSpotifyStatus(); loadSpotifyCapacity()" id="spotifyRefreshBtn">Refresh status</button>
            <button type="button" onclick="startSpotifyAuth()" id="spotifyReconnectBtn" hidden>Reconnect Spotify</button>
            <button type="button" onclick="installSpotify()" id="spotifyReinstallBtn" hidden>Reinstall CLI</button>
          </div>
        </details>
      </div>
      <div id="spotifyStatusDetail" role="status"></div>
      <div class="auth-panel" id="spotifyAuthPanel">
        <a target="_blank" rel="noreferrer" id="spotifyAuthUrl">Open Spotify login ↗</a>
        <div class="form-group">
          <label for="spotifyRedirectUrl">Redirect URL</label>
          <textarea id="spotifyRedirectUrl" rows="2" placeholder="Paste the redirect URL here"></textarea>
        </div>
        <div>
          <button type="button" onclick="cancelSpotifyAuth()">Cancel</button>
          <button type="button" class="spotify-primary" onclick="completeSpotifyAuth()" id="spotifyCompleteAuthBtn">Complete Auth</button>
        </div>
      </div>
      <div class="spotify-release">
        <div class="spotify-cli">
          <a href="https://github.com/spotify/save-to-spotify/releases" target="_blank" rel="noopener noreferrer"
            aria-label="Save to Spotify · GitHub releases" title="GitHub releases" aria-describedby="spotifyReleaseStatus">
            Save to Spotify
            <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M4 12 12 4M4.5 4H12v7.5"/>
            </svg>
          </a>
          <span class="spotify-version" id="spotifyReleaseStatus" role="status"><span id="spotifyVersion"></span><span id="spotifyVersionDetail"></span></span>
        </div>
        <div class="spotify-actions">
          <button type="button" onclick="loadSpotifyStatus(true)" id="spotifyCheckBtn" disabled>Check for updates</button>
          <button type="button" class="spotify-primary" onclick="installSpotify()" id="spotifyInstallBtn" hidden>Install CLI</button>
        </div>
      </div>
      <div class="form-grid" style="margin-top:10px">
        <label class="spotify-switch" style="grid-column:1/-1">
          Upload new episodes to Spotify
          <input type="checkbox" id="cfg-spotify-enabled" role="switch">
        </label>
        <div class="form-group">
          <label for="cfg-spotify-show_id">Show ID or URI</label>
          <input type="text" id="cfg-spotify-show_id" placeholder="spotify:show:...">
        </div>
        <div class="form-group">
          <label for="cfg-spotify-new_show">New show title</label>
          <input type="text" id="cfg-spotify-new_show" placeholder="Mina Artiklar">
        </div>
        <div class="form-group">
          <label for="cfg-spotify-language">Language</label>
          <input type="text" id="cfg-spotify-language" placeholder="sv">
        </div>
        <div class="form-group">
          <label for="cfg-spotify-summary">Summary template</label>
          <input type="text" id="cfg-spotify-summary" placeholder="Artikel från {{source}}">
          <div class="form-help">Available placeholders: <code>{{title}}</code>, <code>{{source}}</code>.</div>
        </div>
        <div class="spotify-limit">
          <div class="form-group">
            <label for="cfg-spotify-episode_limit">Episode limit per show</label>
            <select id="cfg-spotify-episode_limit" ${process.env.SPOTIFY_UPLOAD_EPISODE_LIMIT !== undefined ? "disabled" : ""}>
              <option value="30">Free · 30 episodes</option>
              <option value="60">Premium · 60 episodes</option>
            </select>
            <div class="form-help">${process.env.SPOTIFY_UPLOAD_EPISODE_LIMIT !== undefined ? "Set by SPOTIFY_UPLOAD_EPISODE_LIMIT." : "Choose your plan. Spotify does not report it to Instapod."}</div>
          </div>
          <div>
            <label class="spotify-switch">
              <input type="checkbox" id="cfg-spotify-auto_delete_oldest" role="switch" aria-describedby="spotifyModeHelp" onchange="updateSpotifyModeHelp()" ${process.env.SPOTIFY_UPLOAD_AUTO_DELETE_OLDEST !== undefined ? "disabled" : ""}>
              Auto-delete the oldest episode
            </label>
            <div class="form-help" id="spotifyModeHelp"></div>
          </div>
        </div>
        <details class="spotify-advanced">
          <summary>Advanced settings
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m3.5 6 4.5 4.5L12.5 6"/></svg>
          </summary>
          <div class="form-grid">
            <div class="form-group">
              <label for="cfg-spotify-cli_path">CLI path</label>
              <input type="text" id="cfg-spotify-cli_path" placeholder="save-to-spotify" aria-describedby="spotifyCliPathHint">
              <span id="spotifyCliPathHint"></span>
            </div>
            <div class="form-group">
              <label for="cfg-spotify-image_path">Cover image path</label>
              <input type="text" id="cfg-spotify-image_path" placeholder="/data/cover.png">
            </div>
            <label class="spotify-switch">Wait until ready
              <input type="checkbox" role="switch" id="cfg-spotify-wait_for_ready">
            </label>
          </div>
        </details>
      </div>
    </div>

    <!-- Schedule -->
    <div class="card">
      <h2>Schedule</h2>
      <div class="form-grid">
        <div class="form-group">
          <label>Run Frequency</label>
          <select id="cfg-schedule-preset" onchange="onSchedulePresetChange()">
            <option value="*/5 * * * *">Every 5 minutes</option>
            <option value="*/15 * * * *">Every 15 minutes</option>
            <option value="*/30 * * * *">Every 30 minutes</option>
            <option value="0 * * * *">Every hour</option>
            <option value="0 */6 * * *">Every 6 hours</option>
            <option value="daily">Daily (choose time)</option>
            <option value="custom">Custom cron</option>
          </select>
        </div>
        <div class="form-group" id="cfg-schedule-daily-group" style="display:none;">
          <label>Daily Time</label>
          <input type="time" id="cfg-schedule-daily-time" value="08:00" onchange="onSchedulePresetChange()">
        </div>
        <div class="form-group full">
          <label>Cron Expression (Advanced)</label>
          <input type="text" id="cfg-schedule-cron" placeholder="*/30 * * * *" oninput="onScheduleCronInput()">
          <div class="form-help" id="cfg-schedule-help">Choose a frequency above, or use custom cron.</div>
        </div>
      </div>
    </div>

    <!-- Server & Feed -->
    <div class="card">
      <h2>Server &amp; Feed</h2>
      <div class="form-grid">
        <div class="form-group">
          <label>Port</label>
          <input type="number" id="cfg-server-port">
        </div>
        <div class="form-group">
          <label>Base URL</label>
          <input type="url" id="cfg-server-base_url" oninput="updateFeedAccessPreview()">
        </div>
        <div class="form-group">
          <label>Feed Title</label>
          <input type="text" id="cfg-feed-title">
        </div>
        <div class="form-group">
          <label>Feed Author</label>
          <input type="text" id="cfg-feed-author">
        </div>
        <div class="form-group full">
          <label>Feed Description</label>
          <input type="text" id="cfg-feed-description">
        </div>
        <div class="form-group">
          <label>Language</label>
          <input type="text" id="cfg-feed-language" placeholder="sv">
        </div>
        <div class="form-group">
          <label>Image URL</label>
          <input type="url" id="cfg-feed-image" placeholder="https://...">
        </div>
      </div>
    </div>

    <!-- Admin / Access Control -->
    <div class="card">
      <h2>Access Control &amp; Security</h2>
      <div class="form-grid">
        <div class="form-group">
          <label>Admin Interface Password</label>
          <input type="password" id="cfg-admin-password" autocomplete="new-password">
          <div class="form-help">Keep the masked value to leave the password unchanged, or replace it to change admin access.</div>
        </div>
        <div class="form-group full" style="align-items:flex-start;">
          <label class="checkbox-row">
            <input type="checkbox" id="cfg-feed-access-enabled" onchange="updateFeedAccessPreview()">
            Require token for feed and audio URLs
          </label>
          <div class="form-help">When enabled, feed and audio are served from /&lt;token&gt;/feed and /&lt;token&gt;/audio/...</div>
        </div>
        <div class="form-group full">
          <label>Feed Token</label>
          <div class="field-with-action">
            <input type="text" id="cfg-feed-access-token" oninput="updateFeedAccessPreview()" autocomplete="off" spellcheck="false">
            <button type="button" class="btn btn-ghost btn-sm" onclick="generateFeedAccessToken()">Generate new token</button>
          </div>
          <div class="form-help">Use 16-128 URL-safe characters: letters, numbers, hyphen, or underscore.</div>
        </div>
        <div class="form-group full">
          <label>Feed URL Preview</label>
          <div class="field-with-action">
            <input type="text" id="cfg-feed-access-preview" readonly>
            <button type="button" class="btn btn-ghost btn-sm" onclick="copyFeedUrl()">Copy feed URL</button>
          </div>
        </div>
        <div class="form-group full">
          <label>Allowed CIDRs (one per line)</label>
          <textarea id="cfg-admin-cidrs" rows="4" style="resize:vertical;width:100%;" placeholder="10.0.0.0/8&#10;172.16.0.0/12&#10;192.168.0.0/16&#10;127.0.0.0/8"></textarea>
        </div>
      </div>
    </div>

    <div style="display:flex; gap:10px; justify-content:flex-end; margin-top:8px; margin-bottom:20px;">
      <button class="btn btn-ghost" onclick="loadConfig()">Discard</button>
      <button class="btn btn-primary" onclick="saveConfigForm()" id="saveBtn">Save Configuration</button>
    </div>
  </div>
</div>

<dialog id="spotifyReview" aria-labelledby="spotifyReviewHeading" aria-describedby="spotifyReviewText">
  <h2 id="spotifyReviewHeading">Delete an episode from Spotify?</h2>
  <p id="spotifyReviewText"></p>
  <div class="form-help">The original MP3 and RSS entry will stay in Instapod.</div>
  <form method="dialog">
    <button class="btn btn-ghost" value="cancel" autofocus>Cancel</button>
    <button class="btn btn-danger" value="delete">Delete &amp; upload</button>
  </form>
</dialog>
<div class="toast" id="toast"></div>

<script>
// ── State ──
let currentConfig = null;
let onboardingStatus = null;
let importStatus = null;
let startingImport = false;
let statusRequestVersion = 0;
let initialTabApplied = false;
let logEntries = [];
let latestLogId = 0;

// ── Tab switching ──
function switchTab(name) {
  document.querySelectorAll('.tab').forEach((t, i) => {
    t.classList.toggle('active', t.textContent.toLowerCase().includes(name));
  });
  document.querySelectorAll('.tab-content').forEach(tc => {
    tc.classList.toggle('active', tc.id === 'tab-' + name);
  });
  if (name === 'logs') {
    loadLogs(true);
  }
}

// ── Toast notifications ──
function showToast(msg, type = 'success', durationMs = 3000) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.className = 'toast ' + type + ' show';
  setTimeout(() => el.classList.remove('show'), durationMs);
}

// ── Format helpers ──
function formatDuration(seconds) {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return m + ':' + String(s).padStart(2, '0');
}

function formatDate(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  const now = new Date();
  const diff = now - d;
  if (diff < 60000) return 'just now';
  if (diff < 3600000) return Math.floor(diff / 60000) + 'm ago';
  if (diff < 86400000) return Math.floor(diff / 3600000) + 'h ago';
  return d.toLocaleDateString('sv-SE') + ' ' + d.toLocaleTimeString('sv-SE', { hour: '2-digit', minute: '2-digit' });
}

function formatLogTimestamp(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleDateString('sv-SE') + ' ' + d.toLocaleTimeString('sv-SE', { hour12: false });
}

function episodeDate(iso) {
  const d = new Date(iso);
  if (!iso || Number.isNaN(d.getTime())) return '';
  const year = d.getFullYear() === new Date().getFullYear() ? undefined : 'numeric';
  const date = d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year });
  return \`<time datetime="\${d.toISOString()}" title="\${formatLogTimestamp(d)}">\${date}</time>\`;
}

const episodeIcons = {
  play: 'M6 4.8 Q6 3.2 7.5 4 L20 11 Q21.5 12 20 13 L7.5 20 Q6 20.8 6 19.2Z',
  pause: 'M6 5h4v14H6z M14 5h4v14h-4z',
  edit: 'M12 20h9 M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z',
  trash: 'M3 6h18 M9 6V3h6v3 M5 6l1 14q0 1 1 1h10q1 0 1-1l1-14 M10 10v7 M14 10v7',
  check: 'M5 12l4 4 10-10',
  chevron: 'M6 9l6 6 6-6',
  alert: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0 M12 7v6 M12 17h.01',
  removed: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0 M8 12h8',
  clock: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0 M12 6v6l4 2',
  upload: 'M12 16V3 M6 9l6-6 6 6 M4 15v5h16v-5',
  retry: 'M3 4v6h6 M3 10a9 9 0 1 1 1 7',
};

function episodeIcon(name) {
  return \`<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="\${episodeIcons[name]}"/></svg>\`;
}

function spotifyEpisodeStatus(spotify, job) {
  if (job?.status === 'queued') return { label: 'Queued', title: 'Spotify retry queued', icon: 'clock' };
  if (job?.status === 'running') return job.mode === 'status'
    ? { label: 'Checking', title: 'Checking Spotify status', icon: 'retry' }
    : { label: 'Uploading', title: 'Uploading to Spotify', icon: 'upload' };
  if (!spotify) return null;
  if (spotify.removedAt) return { label: 'Removed', title: 'Removed from Spotify', icon: 'removed' };
  if (spotify.awaitingApproval) return {
    label: 'Review', title: 'Spotify full · Awaiting approval', icon: 'clock', action: 'Review upload',
  };
  if (spotify.error) return spotify.episodeUri || spotify.episodeId
    ? { label: 'Unverified', title: 'Spotify status check failed', icon: 'alert', action: 'Retry status check' }
    : { label: 'Failed', title: 'Spotify upload failed', icon: 'alert', action: 'Retry upload' };
  if (spotify.uploadedAt || spotify.episodeUri || spotify.episodeId) {
    return { label: 'Uploaded', title: 'Spotify uploaded', icon: 'check' };
  }
  return null;
}

// ── API calls ──
async function apiFetch(url, opts = {}) {
  const r = await fetch(url, { credentials: 'include', ...opts });
  if (r.status === 401) { window.location.href = '/admin'; throw new Error('auth'); }
  return r;
}

function stepMark(status) {
  if (status === 'complete') return '✓';
  if (status === 'blocked') return '!';
  if (status === 'optional') return '·';
  return '•';
}

function renderOnboardingStatus(status) {
  onboardingStatus = status;

  const setupComplete = Boolean(status.runnable && status.firstRunComplete);
  const setupTabBtn = document.getElementById('tabBtnSetup');
  if (setupTabBtn) setupTabBtn.hidden = setupComplete;

  const required = (status.steps || []).filter(step => step.required);
  const completeRequired = required.filter(step => step.status === 'complete').length;
  const progressValue = document.getElementById('setupProgressValue');
  const summary = document.getElementById('setupSummary');
  const blockers = document.getElementById('setupBlockers');
  const stepsEl = document.getElementById('setupSteps');
  const statusBadge = document.getElementById('statusBadge');

  if (progressValue) progressValue.textContent = completeRequired + '/' + required.length;
  if (summary) {
    summary.textContent = status.runnable
      ? 'Core setup is complete. You can run the pipeline and subscribe to the feed.'
      : 'Complete the required steps below before Instapod starts scheduled imports.';
  }
  if (statusBadge) {
    statusBadge.textContent = status.runnable ? '● Ready' : '● Setup needed';
    statusBadge.className = 'badge ' + (status.runnable ? 'ok' : 'warning');
  }
  if (blockers) {
    blockers.innerHTML = status.blockingIssues && status.blockingIssues.length > 0
      ? '<div>Blocking setup issues:</div><ul>' + status.blockingIssues.slice(0, 5).map(issue => '<li>' + escapeHtml(issue) + '</li>').join('') + '</ul>'
      : '';
  }
  if (stepsEl) {
    stepsEl.innerHTML = (status.steps || []).map(step => \`
      <div class="setup-step \${escapeHtml(step.status)}">
        <div class="mark">\${stepMark(step.status)}</div>
        <div>
          <div class="title">\${escapeHtml(step.label)}</div>
          <div class="detail">\${escapeHtml(step.detail)}</div>
        </div>
      </div>
    \`).join('');
  }
  updateRunControls();

  if (!initialTabApplied) {
    switchTab(status.runnable ? 'episodes' : 'setup');
    initialTabApplied = true;
  } else if (setupComplete && document.getElementById('tab-setup')?.classList.contains('active')) {
    switchTab('episodes');
  }
}

function updateRunControls() {
  const busy = importStatus === 'queued' || importStatus === 'running';
  const canRun = Boolean(onboardingStatus?.runnable && importStatus && !busy && !startingImport);
  const statusText = {
    idle: '',
    queued: 'Import queued.',
    running: 'Import running…',
    completed: 'Import completed.',
    failed: 'Import failed. See Logs for details.',
  }[importStatus] ?? 'Checking import status…';
  const status = document.getElementById('importStatus');
  if (status.textContent !== statusText) status.textContent = statusText;
  const setupHint = document.getElementById('setupRunHint');
  const setupHintText = onboardingStatus?.runnable
    ? statusText || (onboardingStatus.firstRunComplete ? 'You can run the pipeline again manually.' : 'Run once to create the first episode.')
    : 'Complete the required setup before running the pipeline.';
  if (setupHint.textContent !== setupHintText) setupHint.textContent = setupHintText;
  const label = startingImport ? 'Requesting import…'
    : importStatus === 'queued' ? 'Queued…'
    : importStatus === 'running' ? 'Running…' : '▶ Run Now';
  for (const id of ['triggerBtn', 'setupRunBtn']) {
    const btn = document.getElementById(id);
    if (btn.textContent.trim() !== label) btn.textContent = label;
    btn.disabled = !canRun;
    btn.title = onboardingStatus && !onboardingStatus.runnable ? 'Complete setup before running the pipeline' : '';
  }
}

async function loadOnboardingStatus() {
  try {
    const r = await apiFetch('/api/onboarding/status');
    const status = await r.json();
    renderOnboardingStatus(status);
  } catch (e) {
    if (e.message !== 'auth') console.error('Failed to load onboarding status:', e);
  }
}

async function loadStatus() {
  if (startingImport) return;
  const requestVersion = ++statusRequestVersion;
  try {
    const r = await apiFetch('/api/status');
    if (!r.ok) throw new Error('Could not load import status');
    const data = await r.json();
    if (requestVersion !== statusRequestVersion) return;
    document.getElementById('episodeCount').textContent = data.episodeCount;
    document.getElementById('lastRun').textContent = formatDate(data.lastRun);
    const finished = importStatus !== data.importStatus && ['completed', 'failed'].includes(data.importStatus);
    importStatus = data.importStatus;
    updateRunControls();
    if (finished) {
      loadEpisodes();
      loadOnboardingStatus();
    }
  } catch (e) {
    if (e.message !== 'auth') console.error('Failed to load status:', e);
  }
}

let lastEpisodePayload = '';
let episodesById = new Map();
let episodeRequestVersion = 0;
let playingEpisodeId = null;
const episodeList = document.getElementById('episodeList');
const episodePlayer = document.getElementById('episodePlayer');
const episodeAudio = document.getElementById('episodeAudio');
const episodeAudioError = document.getElementById('episodeAudioError');
const episodeSeek = document.getElementById('episodeSeek');
const pendingDeletes = new Map();

function renderSpotifyStatus(ep, id, status) {
  if (!status) return '';
  const content = episodeIcon(status.icon) + '<span>' + status.label + '</span>';
  if (status.action) {
    return \`<button class="episode-status episode-review" title="\${status.title}" aria-label="\${status.label} · \${status.title}"
      aria-describedby="title-\${id}" aria-expanded="false" aria-controls="spotify-\${id}"
      onclick="toggleEpisodePanel(this)">\${content}\${episodeIcon('chevron')}</button>\`;
  }
  const tone = ep.spotifyRetry ? 'episode-progress' : status.icon === 'check' ? 'episode-uploaded' : '';
  return \`<span class="episode-status \${tone}" role="status" title="\${status.title}" aria-label="\${status.title}">\${content}</span>\`;
}

function renderEpisode(ep) {
  const id = encodeURIComponent(ep.bookmarkId);
  if (pendingDeletes.has(id)) {
    return \`<li class="episode-item episode-panel episode-undo" id="pending-\${id}">
      <div role="status">Deleting “\${escapeHtml(ep.title)}” from Instapod…</div>
      <button onclick="undoEpisodeDelete(this.dataset.episodeId)" data-episode-id="\${id}"
        \${pendingDeletes.get(id) === null ? 'disabled' : ''}>Undo</button>
    </li>\`;
  }
  const status = spotifyEpisodeStatus(ep.spotify, ep.spotifyRetry);
  return \`<li class="episode-item" id="episode-\${id}">
    <div class="episode-grid">
      <button class="episode-play" data-episode-id="\${id}" aria-label="Play episode" title="Play episode"
        aria-describedby="title-\${id}" onclick="playEpisode(this)"><span>\${episodeIcon('play')}</span></button>
      <div class="episode-info">
        <div class="episode-title" id="title-\${id}">\${escapeHtml(ep.title)}</div>
        <div class="episode-meta">
          <span>\${formatDuration(ep.duration)}</span>
          \${ep.source ? '<span class="episode-source">' + escapeHtml(ep.source) + '</span>' : ''}
          \${episodeDate(ep.pubDate)}
        </div>
      </div>
      \${renderSpotifyStatus(ep, id, status)}
      <button class="episode-edit-btn" aria-label="Edit episode title" title="Edit title" aria-describedby="title-\${id}"
        aria-expanded="false" aria-controls="edit-\${id}" onclick="toggleEpisodePanel(this)">\${episodeIcon('edit')}</button>
      <button class="episode-delete" aria-label="Delete episode" title="Delete episode" aria-describedby="title-\${id}"
        aria-expanded="false" aria-controls="delete-\${id}" onclick="toggleEpisodePanel(this)"
        \${ep.spotifyRetry ? 'disabled' : ''}>\${episodeIcon('trash')}</button>
    </div>
    \${status?.action ? \`<div class="episode-panel" id="spotify-\${id}" hidden>
      <div>
        <strong>\${status.title}</strong>
        \${ep.spotify.error ? '<pre>' + escapeHtml(ep.spotify.error) + '</pre>' : ''}
        \${ep.spotifyRetryIssue ? '<div class="spotify-retry-issue">' + escapeHtml(ep.spotifyRetryIssue) + '</div>' : ''}
      </div>
      <button data-episode-id="\${id}" onclick="retrySpotifyEpisode(this)" \${ep.spotifyRetryIssue ? 'disabled' : ''}>
        \${episodeIcon(ep.spotify.awaitingApproval ? 'upload' : 'retry')}\${status.action}
      </button>
    </div>\` : ''}
    <form class="episode-panel episode-edit-panel" id="edit-\${id}" data-episode-id="\${id}" hidden onsubmit="return saveEpisodeTitle(event, this)">
      <input type="text" class="episode-title-input" aria-label="Episode title" required>
      <button type="button" onclick="closeEpisodePanel()">Cancel</button>
      <button type="submit" class="episode-save">Save</button>
    </form>
    <div class="episode-panel" id="delete-\${id}" hidden>
      <div><strong>Delete from Instapod?</strong>This removes the audio file and RSS entry.</div>
      <button onclick="closeEpisodePanel()">Cancel</button>
      <button class="episode-confirm" data-episode-id="\${id}" onclick="scheduleEpisodeDelete(this.dataset.episodeId)">Delete episode</button>
    </div>
  </li>\`;
}

function closeEpisodePanel(restoreFocus = true) {
  const current = episodeList.querySelector('[aria-expanded="true"]');
  if (!current) return;
  document.getElementById(current.getAttribute('aria-controls')).hidden = true;
  current.setAttribute('aria-expanded', 'false');
  if (restoreFocus) current.focus({ preventScroll: true });
}

function toggleEpisodePanel(button) {
  const panel = document.getElementById(button.getAttribute('aria-controls'));
  const opening = panel.hidden;
  closeEpisodePanel(!opening);
  if (!opening) return;
  panel.hidden = false;
  button.setAttribute('aria-expanded', 'true');
  const titleInput = panel.querySelector('.episode-title-input');
  if (titleInput) {
    const ep = episodesById.get(decodeURIComponent(panel.dataset.episodeId || ''));
    if (ep) titleInput.value = ep.title;
    titleInput.removeAttribute('aria-invalid');
    titleInput.focus({ preventScroll: true });
    titleInput.select();
    return;
  }
  panel.querySelector('button:enabled')?.focus({ preventScroll: true });
}

async function saveEpisodeTitle(event, form) {
  event.preventDefault();
  const id = form.dataset.episodeId || '';
  const input = form.querySelector('.episode-title-input');
  const saveBtn = form.querySelector('.episode-save');
  const cancelBtn = form.querySelector('button[type="button"]');
  const title = input ? input.value.trim() : '';
  if (!title) {
    input?.setAttribute('aria-invalid', 'true');
    input?.focus();
    showToast('Title is required', 'error');
    return false;
  }
  input.removeAttribute('aria-invalid');
  input.disabled = true;
  if (cancelBtn) cancelBtn.disabled = true;
  if (saveBtn) {
    saveBtn.disabled = true;
    saveBtn.textContent = 'Saving…';
  }
  try {
    const r = await apiFetch('/api/episodes/' + id, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title }),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || 'Failed to update title');
    closeEpisodePanel(false);
    lastEpisodePayload = '';
    await loadEpisodes();
    showToast('Episode updated');
  } catch (e) {
    if (e.message !== 'auth') showToast(e.message || 'Network error', 'error');
  } finally {
    input.disabled = false;
    if (cancelBtn) cancelBtn.disabled = false;
    if (saveBtn) {
      saveBtn.disabled = false;
      saveBtn.textContent = 'Save';
    }
  }
  return false;
}

episodeList.addEventListener('keydown', event => {
  if (event.key === 'Escape') closeEpisodePanel();
});

async function loadEpisodes() {
  const requestVersion = ++episodeRequestVersion;
  try {
    const r = await apiFetch('/api/episodes');
    if (!r.ok) throw new Error('Could not load episodes');
    const episodes = await r.json();
    if (requestVersion !== episodeRequestVersion) return;
    const payload = JSON.stringify(episodes);
    if (payload === lastEpisodePayload) return;
    if (lastEpisodePayload && !episodes.some(ep => ep.spotifyRetry) && currentConfig?.spotify_upload?.enabled) {
      loadSpotifyCapacity();
    }
    lastEpisodePayload = payload;
    episodesById = new Map(episodes.map(ep => [ep.bookmarkId, ep]));
    const expandedId = episodeList.querySelector('[aria-expanded="true"]')?.getAttribute('aria-controls');
    const activeEditInput = expandedId?.startsWith('edit-')
      ? document.getElementById(expandedId)?.querySelector('.episode-title-input')
      : null;
    const editDraft = activeEditInput ? {
      value: activeEditInput.value,
      focused: document.activeElement === activeEditInput,
      start: activeEditInput.selectionStart,
      end: activeEditInput.selectionEnd,
      invalid: activeEditInput.getAttribute('aria-invalid'),
    } : null;
    document.getElementById('spotifyColumn').hidden = !episodes.some(ep => ep.spotify || ep.spotifyRetry);
    episodeList.innerHTML = episodes.length
      ? episodes.map(renderEpisode).join('')
      : '<li class="empty-state">No episodes yet. Tag an article in Instapaper to get started.</li>';
    if (expandedId) {
      const panel = document.getElementById(expandedId);
      const button = panel?.closest('li').querySelector('[aria-controls="' + expandedId + '"]');
      if (button && !button.disabled) {
        panel.hidden = false;
        button.setAttribute('aria-expanded', 'true');
        if (editDraft) {
          const restoredInput = panel.querySelector('.episode-title-input');
          if (restoredInput) {
            restoredInput.value = editDraft.value;
            if (editDraft.invalid) restoredInput.setAttribute('aria-invalid', editDraft.invalid);
            if (editDraft.focused) {
              restoredInput.focus({ preventScroll: true });
              if (editDraft.start !== null && editDraft.end !== null) {
                restoredInput.setSelectionRange(editDraft.start, editDraft.end);
              }
            }
          }
        }
      }
    }
    attachEpisodePlayer();
  } catch (e) {
    console.error('Failed to load episodes:', e);
  }
}

function renderLogs() {
  const viewer = document.getElementById('logViewer');
  const meta = document.getElementById('logsMeta');
  if (!viewer || !meta) return;

  if (logEntries.length === 0) {
    viewer.textContent = 'No logs yet.';
    meta.textContent = '0 entries';
    return;
  }

  viewer.textContent = logEntries.map((entry) => {
    const timestamp = formatLogTimestamp(entry.timestamp);
    const level = String(entry.level || 'info').toUpperCase().padEnd(5, ' ');
    const source = entry.source ? '[' + entry.source + ']' : '';
    const message = String(entry.message || '');
    return '[' + timestamp + '] ' + level + ' ' + source + ' ' + message;
  }).join('\\n');

  meta.textContent = logEntries.length + ' entries';

  const autoRefresh = document.getElementById('logs-auto-refresh');
  if (autoRefresh && autoRefresh.checked) {
    viewer.scrollTop = viewer.scrollHeight;
  }
}

async function loadLogs(forceFull = false) {
  try {
    const sinceParam = !forceFull && latestLogId > 0
      ? '&since=' + encodeURIComponent(String(latestLogId))
      : '';
    const r = await apiFetch('/api/logs?limit=400' + sinceParam);
    const data = await r.json();
    const incoming = Array.isArray(data.logs) ? data.logs : [];

    if (forceFull || latestLogId === 0) {
      logEntries = incoming;
    } else if (incoming.length > 0) {
      logEntries = logEntries.concat(incoming);
      if (logEntries.length > 800) {
        logEntries = logEntries.slice(logEntries.length - 800);
      }
    }

    if (incoming.length > 0) {
      latestLogId = incoming[incoming.length - 1].id;
    } else if (forceFull && logEntries.length > 0) {
      latestLogId = logEntries[logEntries.length - 1].id;
    }

    renderLogs();
  } catch (e) {
    if (e.message !== 'auth') {
      console.error('Failed to load logs:', e);
    }
  }
}

function escapeHtml(s) {
  const d = document.createElement('div');
  d.textContent = s;
  return d.innerHTML;
}

function setFieldError(field, message) {
  const id = field.id + '-error';
  let error = document.getElementById(id);
  const references = (field.getAttribute('aria-describedby') || '').split(' ').filter(ref => ref && ref !== id);
  if (message) {
    if (!error) {
      error = document.createElement('div');
      error.id = id;
      error.className = 'field-error';
      field.closest('.form-group').append(error);
    }
    error.textContent = message;
    references.push(id);
    field.setAttribute('aria-invalid', 'true');
  } else {
    error?.remove();
    field.removeAttribute('aria-invalid');
  }
  if (references.length) field.setAttribute('aria-describedby', references.join(' '));
  else field.removeAttribute('aria-describedby');
}

function clearFieldErrors(container) {
  container.querySelectorAll('[aria-invalid="true"]').forEach(field => setFieldError(field, ''));
}

function showFieldErrors(data, findFieldId) {
  const remaining = [...(data.formErrors || [])];
  const fields = Object.entries(data.fieldErrors || {}).flatMap(([path, message]) => {
    const field = document.getElementById(findFieldId(path));
    if (!field || !field.getClientRects().length) {
      remaining.push(path + ': ' + message);
      return [];
    }
    setFieldError(field, message);
    return [field];
  });
  fields.sort((a, b) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) ? -1 : 1);
  fields[0]?.focus();
  if (fields.length) remaining.unshift('Check the highlighted fields.');
  return remaining.join(' ');
}

function clearEditedFieldError(event) {
  if (event.target.hasAttribute('aria-invalid')) setFieldError(event.target, '');
}

const setupPanel = document.getElementById('tab-setup');
const configPanel = document.getElementById('tab-config');
const ttsSettings = document.getElementById('tts-settings');
const setupFieldId = path => 'setup-' + path.replaceAll('.', '-');
const cfgFieldId = path => 'cfg-' + path.replaceAll('.', '-');
setupPanel.addEventListener('input', clearEditedFieldError);
configPanel.addEventListener('input', clearEditedFieldError);

function syncPlayButton() {
  if (playingEpisodeId === null) return;
  const playing = !episodeAudio.paused && !episodeAudio.error;
  const button = document.getElementById('episode-' + playingEpisodeId)?.querySelector('.episode-play');
  if (!button) return;
  button.dataset.playing = String(playing);
  button.title = playing ? 'Pause episode' : 'Play episode';
  button.setAttribute('aria-label', button.title);
  button.firstElementChild.innerHTML = episodeIcon(playing ? 'pause' : 'play');
}

function syncPlaybackTime() {
  if (playingEpisodeId === null) return;
  const duration = episodeAudio.duration;
  episodeSeek.disabled = !Number.isFinite(duration);
  episodeSeek.max = episodeSeek.disabled ? 0 : Math.floor(duration);
  episodeSeek.value = Math.floor(episodeAudio.currentTime);
  const elapsed = formatDuration(Number(episodeSeek.value));
  episodeSeek.setAttribute('aria-valuetext', elapsed);
  episodePlayer.querySelector('#episodeElapsed').textContent = elapsed;
  episodePlayer.querySelector('#episodeDuration').textContent = episodeSeek.disabled ? '—' : formatDuration(Number(episodeSeek.max));
}

episodeSeek.addEventListener('input', () => { episodeAudio.currentTime = Number(episodeSeek.value); });
episodeAudio.addEventListener('timeupdate', syncPlaybackTime);
episodeAudio.addEventListener('durationchange', syncPlaybackTime);
episodeAudio.addEventListener('play', syncPlayButton);
episodeAudio.addEventListener('pause', syncPlayButton);
episodeAudio.addEventListener('error', () => {
  if (playingEpisodeId === null) return;
  syncPlayButton();
  episodeAudioError.textContent = 'Could not load episode audio. It may be missing or your session may have expired.';
});

// Only move the controls. Keep the audio element mounted when polling replaces the list.
function attachEpisodePlayer() {
  if (playingEpisodeId === null) return;
  const row = document.getElementById('episode-' + playingEpisodeId);
  if (row) {
    row.querySelector('.episode-grid').after(episodePlayer);
    episodePlayer.hidden = false;
    syncPlayButton();
    syncPlaybackTime();
    return;
  }
  playingEpisodeId = null;
  episodePlayer.hidden = true;
  episodeList.after(episodePlayer);
  episodeAudio.removeAttribute('src');
  episodeAudio.load();
}

function playEpisode(button) {
  const id = button.dataset.episodeId;
  episodeAudioError.textContent = '';
  if (playingEpisodeId !== id || episodeAudio.error) {
    episodeAudio.pause();
    syncPlayButton();
    playingEpisodeId = id;
    episodeAudio.src = '/api/episodes/' + id + '/audio';
    attachEpisodePlayer();
  } else if (!episodeAudio.paused) {
    episodeAudio.pause();
    return;
  }
  episodeAudio.play().catch(error => {
    if (playingEpisodeId === id && error.name === 'NotAllowedError') {
      episodeAudioError.textContent = 'Playback was blocked. Press play to try again.';
    }
  });
}

async function reviewSpotifyDeletion(episode) {
  const capacity = await loadSpotifyCapacity();
  if (!capacity?.enabled) throw new Error('Check the Spotify connection in Configuration before reviewing this upload.');
  if (capacity.showId !== episode.spotify.showId) throw new Error('The Spotify show changed. Select the original show to review this upload.');
  if (capacity.issue) throw new Error(capacity.issue);
  const oldest = capacity.oldest;
  if (oldest) {
    const dialog = document.getElementById('spotifyReview');
    document.getElementById('spotifyReviewText').textContent =
      'Delete “' + (oldest.title || 'Untitled') + '” (' + formatDate(oldest.createdAt) +
      ') from Spotify to make room for “' + episode.title + '”?';
    dialog.returnValue = '';
    dialog.showModal();
    await new Promise(resolve => dialog.addEventListener('close', resolve, { once: true }));
    if (dialog.returnValue !== 'delete') return;
  }
  return { showId: capacity.showId, episodeId: oldest?.id || '' };
}

async function retrySpotifyEpisode(btn) {
  const ep = episodesById.get(decodeURIComponent(btn.dataset.episodeId));
  if (!ep?.spotify) return;
  const confirmDuplicateRisk = !ep.spotify.awaitingApproval && !ep.spotify.episodeId && !ep.spotify.episodeUri;
  if (confirmDuplicateRisk && !confirm('The previous upload may have succeeded. Retrying could create a duplicate Spotify episode. Continue?')) return;
  btn.disabled = true;
  try {
    const approval = ep.spotify.awaitingApproval ? await reviewSpotifyDeletion(ep) : undefined;
    if (ep.spotify.awaitingApproval && !approval) return;
    const r = await apiFetch('/api/episodes/' + btn.dataset.episodeId + '/spotify/retry', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirmDuplicateRisk, approval }),
    });
    const data = await r.json();
    if (!r.ok) throw new Error(data.error || 'Could not start Spotify retry');
    showToast(approval ? 'Spotify upload queued' : 'Spotify retry queued');
    await loadEpisodes();
  } catch (e) {
    if (e.message !== 'auth') showToast(e.message || 'Network error', 'error', 7000);
  } finally {
    btn.disabled = false;
  }
}

// The API permanently removes the MP3. Allow Undo before sending the request.
function scheduleEpisodeDelete(id) {
  const episode = episodesById.get(decodeURIComponent(id));
  if (!episode || episode.spotifyRetry || pendingDeletes.has(id)) return;
  pendingDeletes.set(id, setTimeout(() => deleteEpisode(id), 5000));
  document.getElementById('episode-' + id).outerHTML = renderEpisode(episode);
  if (playingEpisodeId === id) attachEpisodePlayer();
  document.getElementById('pending-' + id).querySelector('button').focus({ preventScroll: true });
}

function undoEpisodeDelete(id) {
  const timer = pendingDeletes.get(id);
  if (timer == null) return;
  clearTimeout(timer);
  restoreEpisode(id);
}

function restoreEpisode(id) {
  pendingDeletes.delete(id);
  const row = document.getElementById('pending-' + id);
  if (!row) return;
  row.outerHTML = renderEpisode(episodesById.get(decodeURIComponent(id)));
  document.getElementById('episode-' + id).querySelector('.episode-delete').focus({ preventScroll: true });
}

async function deleteEpisode(id) {
  const row = document.getElementById('pending-' + id);
  if (!row) {
    pendingDeletes.delete(id);
    return;
  }
  pendingDeletes.set(id, null);
  row.querySelector('button').disabled = true;
  try {
    const r = await apiFetch('/api/episodes/' + id, { method: 'DELETE' });
    if (!r.ok) throw new Error((await r.json()).error || 'Failed to delete');
    pendingDeletes.delete(id);
    document.getElementById('pending-' + id)?.remove();
    showToast('Episode deleted');
    loadStatus();
    loadEpisodes();
  } catch (e) {
    restoreEpisode(id);
    if (e.message !== 'auth') showToast(e.message || 'Network error', 'error');
  }
}

async function triggerPipeline() {
  if (onboardingStatus && !onboardingStatus.runnable) {
    showToast('Complete setup before running the pipeline', 'error');
    switchTab('setup');
    updateRunControls();
    return;
  }
  if (startingImport || importStatus === 'queued' || importStatus === 'running') return;
  startingImport = true;
  statusRequestVersion++;
  updateRunControls();
  try {
    const r = await apiFetch('/api/trigger', { method: 'POST' });
    const data = await r.json();
    if (r.ok || data.status === 'busy') {
      importStatus = data.importStatus;
    } else if (data.status === 'blocked') {
      renderOnboardingStatus(data.onboarding);
      switchTab('setup');
    } else {
      showToast('Failed to trigger', 'error');
    }
  } catch (e) {
    importStatus = null;
    if (e.message !== 'auth') showToast('Failed to request import', 'error');
  } finally {
    startingImport = false;
    updateRunControls();
    loadStatus();
  }
}

// ── Spotify onboarding ──
function updateSpotifyModeHelp() {
  const toggle = document.getElementById('cfg-spotify-auto_delete_oldest');
  const help = toggle.checked
    ? 'When full, remove the oldest Instapod upload from this Spotify show without asking. Local files stay in Instapod.'
    : 'When full, ask me in Episodes before deleting the oldest Instapod upload from this Spotify show.';
  document.getElementById('spotifyModeHelp').textContent = help + (toggle.disabled ? ' Set by the server environment.' : '');
}

let capacityVersion = 0;
async function loadSpotifyCapacity() {
  const version = ++capacityVersion;
  const card = document.getElementById('spotifyCapacity');
  card.hidden = !currentConfig?.spotify_upload?.enabled;
  if (card.hidden) return;
  const count = document.getElementById('spotifyCount');
  const meter = document.getElementById('spotifyMeter');
  const note = document.getElementById('spotifyCapacityNote');
  card.setAttribute('aria-busy', 'true');
  try {
    const r = await apiFetch('/api/spotify/capacity');
    const capacity = await r.json();
    if (!r.ok) throw new Error(capacity.error || 'Spotify unavailable');
    if (version !== capacityVersion) return capacity;
    card.hidden = !capacity.enabled;
    if (card.hidden) return;
    const full = capacity.count >= capacity.limit;
    count.textContent = capacity.count + ' / ' + capacity.limit;
    meter.hidden = false;
    meter.max = capacity.limit;
    meter.value = capacity.count;
    meter.dataset.full = String(full);
    note.textContent = capacity.issue || (!capacity.showId ? 'New show on upload'
      : (full ? 'Full' : (capacity.limit - capacity.count) + ' free') +
        (capacity.autoDelete ? ' · Auto-delete' : ' · Ask each time'));
    return capacity;
  } catch (err) {
    if (version !== capacityVersion) return;
    count.textContent = '—';
    meter.hidden = true;
    note.textContent = 'Unavailable · Check Spotify Upload';
  } finally {
    if (version === capacityVersion) card.removeAttribute('aria-busy');
  }
}

const spotifyOptions = document.getElementById('spotifyOptions');
function closeSpotifyOptions() {
  spotifyOptions.open = false;
  spotifyOptions.querySelector('summary').focus({ preventScroll: true });
}
spotifyOptions.addEventListener('keydown', event => {
  if (event.key === 'Escape' && spotifyOptions.open) closeSpotifyOptions();
});
spotifyOptions.addEventListener('click', event => {
  if (event.target.closest('button')) closeSpotifyOptions();
});
for (const name of ['click', 'focusin']) {
  document.addEventListener(name, event => {
    if (spotifyOptions.open && !spotifyOptions.contains(event.target)) spotifyOptions.open = false;
  });
}

function setSpotifyStatus(main, detail = '', variant = '') {
  const statusEl = document.getElementById('spotifyStatus');
  statusEl.classList.toggle('status-ok', variant === 'ok');
  statusEl.classList.toggle('status-error', variant === 'error');
  document.getElementById('spotifyStatusMain').textContent = main;
  document.getElementById('spotifyStatusDetail').textContent = detail;
}

const ALLOWED_SPOTIFY_AUTH_HOSTS = new Set(['accounts.spotify.com', 'saveto.spotify.com']);
let latestSpotifyStatus = null;

function normalizeSpotifyAuthUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return null;
  try {
    const parsed = new URL(rawUrl);
    if (!['http:', 'https:'].includes(parsed.protocol)) return null;
    if (!ALLOWED_SPOTIFY_AUTH_HOSTS.has(parsed.hostname)) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function setSpotifyCliBusy(busy) {
  const status = latestSpotifyStatus;
  const install = document.getElementById('spotifyInstallBtn');
  const reinstall = document.getElementById('spotifyReinstallBtn');
  document.getElementById('spotifyRefreshBtn').disabled = busy;
  document.getElementById('spotifyCheckBtn').disabled = busy;
  install.disabled = reinstall.disabled = busy || !status;
  if (!busy) {
    install.hidden = !status || (status.installed && !status.updateAvailable);
    install.textContent = status?.updateAvailable ? 'Update CLI' : 'Install CLI';
    reinstall.hidden = !status?.installed || status.updateAvailable;
    const connecting = document.getElementById('spotifyAuthPanel').classList.contains('active');
    document.getElementById('spotifyAuthBtn').hidden = connecting || !status?.installed || status.authenticated;
    document.getElementById('spotifyReconnectBtn').hidden = connecting || !status?.authenticated;
  }
}

function setSpotifyVersionDetail(message, state = '') {
  const detail = document.getElementById('spotifyVersionDetail');
  detail.textContent = message;
  detail.dataset.state = state;
}

function renderSpotifyVersion(status) {
  const version = status.installedVersion;
  document.getElementById('spotifyVersion').textContent = version ? 'v' + version : '';
  if (status.updateCheckError) {
    setSpotifyVersionDetail(status.updateCheckError, 'error');
  } else if (!status.installed) {
    setSpotifyVersionDetail(status.latestVersion ? 'Latest release ' + status.latestVersion : 'Not installed');
  } else if (!status.installedVersion) {
    setSpotifyVersionDetail('Installed version unknown. Latest release ' + status.latestVersion);
  } else if (status.updateAvailable) {
    setSpotifyVersionDetail('v' + status.latestVersion + ' available', 'available');
  } else if (status.installedVersion === status.latestVersion) {
    setSpotifyVersionDetail('Up to date');
  } else {
    setSpotifyVersionDetail('Latest release ' + status.latestVersion);
  }
}

let spotifyStatusRequest = 0;
async function loadSpotifyStatus(checkUpdates = false) {
  const request = ++spotifyStatusRequest;
  setSpotifyCliBusy(true);
  setSpotifyVersionDetail('Checking…');
  try {
    const r = await apiFetch('/api/spotify/status' + (checkUpdates ? '?checkUpdates=1' : ''));
    const status = await r.json();
    if (request !== spotifyStatusRequest) return;
    if (!r.ok) throw new Error(status.error || 'Could not check Spotify status');
    latestSpotifyStatus = status;
    renderSpotifyVersion(status);
    updateSpotifyPathHint();
    if (document.getElementById('spotifyAuthPanel').classList.contains('active')) {
      setSpotifyStatus('Connecting…');
    } else if (!status.installed) {
      setSpotifyStatus('Setup required');
    } else if (!status.authenticated) {
      setSpotifyStatus('Not connected', status.message === 'Not authenticated' ? '' : status.message);
    } else {
      setSpotifyStatus('Connected', '', 'ok');
    }
  } catch (e) {
    if (request === spotifyStatusRequest && e.message !== 'auth') {
      latestSpotifyStatus = null;
      document.getElementById('spotifyVersion').textContent = '';
      updateSpotifyPathHint();
      setSpotifyVersionDetail('Update check failed', 'error');
      setSpotifyStatus('Connection check failed', e.message || String(e), 'error');
    }
  } finally {
    if (request === spotifyStatusRequest) setSpotifyCliBusy(false);
  }
}

function updateSpotifyPathHint() {
  const status = latestSpotifyStatus;
  const hint = document.getElementById('spotifyCliPathHint');
  hint.textContent = !status?.installed ? status?.message || ''
    : status.cliPath !== currentConfig?.spotify_upload?.cli_path ? 'Using ' + status.cliPath : '';
}

async function installSpotify() {
  const btn = document.getElementById('spotifyInstallBtn');
  const shouldUpdate = latestSpotifyStatus?.installed && latestSpotifyStatus?.updateAvailable;
  btn.textContent = shouldUpdate ? 'Updating…' : 'Installing…';
  setSpotifyCliBusy(true);
  setSpotifyVersionDetail(shouldUpdate ? 'Updating CLI…' : 'Installing CLI…');
  try {
    const r = await apiFetch(shouldUpdate ? '/api/spotify/update' : '/api/spotify/install', { method: 'POST' });
    const result = await r.json();
    if (r.ok && result.ok) {
      showToast(shouldUpdate ? 'Save to Spotify updated' : 'Save to Spotify installed');
      if (!shouldUpdate) await loadConfig();
      await loadSpotifyStatus();
    } else {
      setSpotifyVersionDetail(result.error || result.stderr || 'Unknown error', 'error');
      showToast(shouldUpdate ? 'Spotify update failed' : 'Spotify install failed', 'error');
    }
  } catch (e) {
    setSpotifyVersionDetail(e.message || String(e), 'error');
    showToast(shouldUpdate ? 'Spotify update failed' : 'Spotify install failed', 'error');
  } finally {
    setSpotifyCliBusy(false);
  }
}

async function startSpotifyAuth() {
  const btn = document.getElementById('spotifyAuthBtn');
  const reconnect = document.getElementById('spotifyReconnectBtn');
  const panel = document.getElementById('spotifyAuthPanel');
  const authLink = document.getElementById('spotifyAuthUrl');
  btn.disabled = reconnect.disabled = true;
  setSpotifyStatus('Connecting…');
  try {
    const r = await apiFetch('/api/spotify/auth/start', { method: 'POST' });
    const result = await r.json();
    const hasAuthUrl = typeof result.authUrl === 'string' && result.authUrl.length > 0;
    const authUrl = normalizeSpotifyAuthUrl(result.authUrl);
    if (r.ok && result.ok && authUrl) {
      authLink.href = authUrl;
      btn.hidden = reconnect.hidden = true;
      panel.classList.add('active');
      setSpotifyStatus('Connecting…');
      authLink.focus();
    } else {
      const authUrlError = hasAuthUrl ? 'Invalid auth URL returned' : 'No auth URL returned';
      setSpotifyStatus('Connection failed', result.error || result.output || authUrlError, 'error');
      showToast('Spotify auth failed', 'error');
    }
  } catch (e) {
    setSpotifyStatus('Connection failed', e.message || String(e), 'error');
    showToast('Spotify auth failed', 'error');
  } finally {
    btn.disabled = reconnect.disabled = false;
  }
}

async function completeSpotifyAuth() {
  const btn = document.getElementById('spotifyCompleteAuthBtn');
  const panel = document.getElementById('spotifyAuthPanel');
  const redirectUrl = getValue('spotifyRedirectUrl');
  btn.innerHTML = '<span class="spinner"></span> Completing...';
  btn.disabled = true;
  try {
    const r = await apiFetch('/api/spotify/auth/complete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ redirectUrl }),
    });
    const result = await r.json();
    if (r.ok && result.ok) {
      panel.classList.remove('active');
      setValue('spotifyRedirectUrl', '');
      showToast('Spotify authenticated');
      loadSpotifyCapacity();
      await loadSpotifyStatus();
    } else {
      setSpotifyStatus('Connection failed', result.error || result.output || 'Unknown error', 'error');
      showToast('Spotify auth failed', 'error');
    }
  } catch (e) {
    setSpotifyStatus('Connection failed', e.message || String(e), 'error');
    showToast('Spotify auth failed', 'error');
  } finally {
    btn.innerHTML = 'Complete Auth';
    btn.disabled = false;
  }
}

async function cancelSpotifyAuth() {
  try {
    await apiFetch('/api/spotify/auth/cancel', { method: 'POST' });
  } catch {}
  const panel = document.getElementById('spotifyAuthPanel');
  if (panel) panel.classList.remove('active');
  setValue('spotifyRedirectUrl', '');
  loadSpotifyStatus();
}

// ── Config form ──
const DEFAULT_OPENAI_TTS = ${defaultOpenAiTtsJs};
const TTS_VOICE_SUGGESTIONS = ${ttsVoiceSuggestionsJs};
let ttsPreviewUrl = null;
let ttsPreviewController = null;
let ttsModelsController = null;
let ttsModelsSourceValue = '';

function setTtsSuggestions(id, values) {
  const options = values.map(value => {
    const option = document.createElement('option');
    option.value = value;
    return option;
  });
  document.getElementById(id).replaceChildren(...options);
}

function ttsModelsSource() {
  return JSON.stringify([getValue('cfg-tts-provider'), getValue('cfg-tts-openai-api_base').trim(), getValue('cfg-tts-openai-api_key').trim()]);
}

function syncTtsModelsSource() {
  const source = ttsModelsSource();
  if (source === ttsModelsSourceValue) return;
  ttsModelsSourceValue = source;
  if (ttsModelsController) ttsModelsController.abort();
  ttsModelsController = null;
  setTtsSuggestions('tts-model-suggestions', [DEFAULT_OPENAI_TTS.model, 'gpt-realtime-2.1-mini']);
  document.getElementById('tts-models-status').textContent = 'Fetch models from your service, or enter a name.';
  const button = document.getElementById('tts-fetch-models-btn');
  button.disabled = false;
  button.textContent = 'Fetch models';
}

function updateTtsVoiceSuggestions() {
  const mode = getValue('cfg-tts-openai-api_mode');
  const speech = mode === 'speech';
  const legacy = speech && ['tts-1', 'tts-1-hd'].includes(getValue('cfg-tts-openai-model').trim());
  const key = legacy ? 'tts-1' : mode;
  setTtsSuggestions('tts-voice-suggestions', TTS_VOICE_SUGGESTIONS[key]);
  document.getElementById('tts-voice-help').textContent = 'Documented OpenAI voices for ' + (legacy ? 'tts-1 / tts-1-hd' : speech ? 'Speech API' : mode === 'realtime' ? 'Realtime' : 'Audio Chat') + '. Custom voice names are also allowed; verify them with Test connection & voice.';
}

async function fetchTtsModels() {
  syncTtsModelsSource();
  if (ttsModelsController) ttsModelsController.abort();
  const controller = new AbortController();
  ttsModelsController = controller;
  const source = ttsModelsSource();
  const button = document.getElementById('tts-fetch-models-btn');
  const status = document.getElementById('tts-models-status');
  button.disabled = true;
  button.textContent = 'Fetching...';
  status.textContent = 'Fetching model names...';
  try {
    const r = await apiFetch('/api/tts/models', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: controller.signal,
      body: JSON.stringify({ tts: { openai: { api_base: getValue('cfg-tts-openai-api_base').trim(), api_key: getValue('cfg-tts-openai-api_key').trim() } } }),
    });
    const data = await r.json();
    if (controller.signal.aborted || source !== ttsModelsSource()) return;
    if (!r.ok) throw new Error(data.error || 'Could not fetch models. Enter a model manually.');
    if (!Array.isArray(data.models)) throw new Error('Invalid model list. Enter a model manually.');
    setTtsSuggestions('tts-model-suggestions', data.models);
    status.textContent = data.models.length
      ? 'Fetched ' + data.models.length + ' models. The list may include models without audio support. Type to filter, then use Test connection & voice.'
      : 'No models returned. Your selection is unchanged; you can enter a model manually.';
  } catch (e) {
    if (!controller.signal.aborted && source === ttsModelsSource()) status.textContent = e.message || 'Could not fetch models. Enter a model manually.';
  } finally {
    if (ttsModelsController === controller) {
      ttsModelsController = null;
      button.disabled = false;
      button.textContent = 'Fetch models';
    }
  }
}

function setTtsCheckStatus(state, title, detail = '') {
  const status = document.getElementById('tts-preview-status');
  status.dataset.state = state;
  const heading = document.createElement('span');
  heading.className = 'tts-check-title';
  heading.textContent = title;
  status.replaceChildren(heading);
  if (detail) {
    const description = document.createElement('span');
    description.className = 'tts-check-detail';
    description.textContent = detail;
    status.appendChild(description);
  }
}

function clearTtsPreview() {
  if (ttsPreviewController) ttsPreviewController.abort();
  ttsPreviewController = null;
  const audio = document.getElementById('tts-preview-audio');
  audio.pause();
  audio.removeAttribute('src');
  audio.style.display = 'none';
  if (ttsPreviewUrl) URL.revokeObjectURL(ttsPreviewUrl);
  ttsPreviewUrl = null;
  setTtsCheckStatus('untested', 'Not tested', 'Test the connection and voice for the current settings.');
}

function changeTtsApiMode() {
  const mode = getValue('cfg-tts-openai-api_mode');
  const model = document.getElementById('cfg-tts-openai-model');
  if (mode === 'realtime' && (!model.value.trim() || model.value === DEFAULT_OPENAI_TTS.model)) model.value = 'gpt-realtime-2.1-mini';
  if (mode === 'audio-chat' && model.value === 'gpt-realtime-2.1-mini') model.value = DEFAULT_OPENAI_TTS.model;
  updateTtsFields();
}

function updateTtsFields() {
  syncTtsModelsSource();
  updateTtsVoiceSuggestions();
  const openai = getValue('cfg-tts-provider') === 'openai';
  const speech = getValue('cfg-tts-openai-api_mode') === 'speech';
  const realtime = getValue('cfg-tts-openai-api_mode') === 'realtime';
  document.getElementById('tts-edge-fields').style.display = openai ? 'none' : '';
  document.getElementById('tts-openai-fields').style.display = openai ? '' : 'none';
  document.getElementById('tts-speed-field').style.display = speech || realtime ? '' : 'none';
  document.getElementById('cfg-tts-openai-speed').max = realtime ? '1.5' : '4';
  document.getElementById('tts-speed-help').textContent = realtime ? 'Realtime supports 0.25–1.5 (default 1.0).' : 'Speech API supports 0.25–4.0 (default 1.0).';
  document.getElementById('cfg-tts-openai-model').placeholder = realtime ? 'gpt-realtime-2.1-mini' : speech ? "Your service's speech model" : DEFAULT_OPENAI_TTS.model;
  document.getElementById('tts-narration-help').style.display = speech ? 'none' : '';
  document.getElementById('tts-mode-help').textContent = speech
    ? 'Enter a speech model supported by your service. gpt-audio-1.5 uses Audio Chat mode. OpenAI Speech models shut down on January 6, 2027.'
    : realtime ? 'Use gpt-realtime-2.1-mini or a compatible Realtime model. Connects through /realtime using WebSocket; the server needs FFmpeg to produce MP3. One voice is used for all languages.'
    : 'Use an audio-capable chat model, such as gpt-audio-1.5. One voice is used for all languages.';
  clearFieldErrors(ttsSettings);
  clearTtsPreview();
}

function getTtsFormConfig() {
  return {
    provider: getValue('cfg-tts-provider'),
    voice: getValue('cfg-tts-voice'),
    rate: getValue('cfg-tts-rate'),
    pitch: getValue('cfg-tts-pitch'),
    openai: {
      api_mode: getValue('cfg-tts-openai-api_mode'),
      api_base: getValue('cfg-tts-openai-api_base').trim(),
      api_key: getValue('cfg-tts-openai-api_key').trim(),
      model: getValue('cfg-tts-openai-model').trim(),
      voice: getValue('cfg-tts-openai-voice').trim(),
      instructions: getValue('cfg-tts-openai-instructions'),
      speed: Number(getValue('cfg-tts-openai-speed')),
    },
  };
}

async function previewTts() {
  const btn = document.getElementById('tts-preview-btn');
  clearTtsPreview();
  clearFieldErrors(ttsSettings);
  const textField = document.getElementById('tts-preview-text');
  const text = textField.value;
  if (!text.trim() || text.length > textField.maxLength) {
    setFieldError(textField, 'Enter preview text between 1 and 500 characters.');
    textField.focus();
    return;
  }
  btn.disabled = true;
  btn.textContent = 'Testing connection...';
  const controller = new AbortController();
  ttsPreviewController = controller;
  const config = getTtsFormConfig();
  setTtsCheckStatus('checking', 'Checking connection and voice...', 'Generating a short audio sample with the current settings.');
  try {
    const r = await apiFetch('/api/tts/preview', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({ text, tts: config }),
    });
    if (!r.ok) {
      const data = await r.json().catch(() => ({}));
      if (controller.signal.aborted) return;
      const validation = showFieldErrors(data, path => path === 'text' ? 'tts-preview-text' : 'cfg-' + path.replaceAll('.', '-'));
      if (validation) {
        setTtsCheckStatus('failed', 'Check your preview settings', validation);
        return;
      }
      throw new Error(data.error || 'The TTS connection test failed.');
    }
    const blob = await r.blob();
    if (controller.signal.aborted) return;
    ttsPreviewUrl = URL.createObjectURL(blob);
    const audio = document.getElementById('tts-preview-audio');
    audio.src = ttsPreviewUrl;
    audio.style.display = '';
    const checkedAt = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const target = config.provider === 'openai'
      ? 'OpenAI / compatible · ' + config.openai.model + ' · ' + config.openai.voice
      : 'Edge TTS · ' + config.voice;
    setTtsCheckStatus('verified', '✓ Connection and voice verified', target + ' · Tested at ' + checkedAt + '. Audio received successfully. Press play to listen.');
  } catch (e) {
    if (!controller.signal.aborted) {
      setTtsCheckStatus('failed', 'Connection test failed', e.message || 'Could not contact the TTS service. Check the API settings and try again.');
    }
  } finally {
    if (ttsPreviewController === controller) ttsPreviewController = null;
    btn.disabled = false;
    btn.textContent = 'Test connection & voice';
  }
}

ttsSettings.addEventListener('input', event => {
  clearEditedFieldError(event);
  clearTtsPreview();
  syncTtsModelsSource();
  updateTtsVoiceSuggestions();
});

async function loadConfig() {
  try {
    const r = await apiFetch('/api/config');
    currentConfig = await r.json();
    populateForm(currentConfig);
    loadSpotifyCapacity();
    return currentConfig;
  } catch (e) {
    showToast('Failed to load config', 'error');
    return null;
  }
}

const DEFAULT_TITLE_PROMPT = ${defaultTitlePromptJs};
const DEFAULT_TEXT_PROMPT = ${defaultTextPromptJs};

function resetTranslationPrompts() {
  setValue('cfg-translation-title_prompt', DEFAULT_TITLE_PROMPT);
  setValue('cfg-translation-text_prompt', DEFAULT_TEXT_PROMPT);
  showToast('Prompts reset to defaults (not yet saved)');
}

const FIXED_SCHEDULE_PRESETS = [
  '*/5 * * * *',
  '*/15 * * * *',
  '*/30 * * * *',
  '0 * * * *',
  '0 */6 * * *',
];

function cronFromDailyTime(timeValue) {
  const parts = String(timeValue || '08:00').split(':');
  const rawHour = Number.parseInt(parts[0], 10);
  const rawMinute = Number.parseInt(parts[1], 10);
  const hour = Number.isFinite(rawHour) ? Math.min(23, Math.max(0, rawHour)) : 8;
  const minute = Number.isFinite(rawMinute) ? Math.min(59, Math.max(0, rawMinute)) : 0;
  return String(minute) + ' ' + String(hour) + ' * * *';
}

function parseDailyCron(cronExpr) {
  const match = String(cronExpr || '').trim().match(/^([0-5]?\\d)\\s+([01]?\\d|2[0-3])\\s+\\*\\s+\\*\\s+\\*$/);
  if (!match) return null;
  const minute = Number.parseInt(match[1], 10);
  const hour = Number.parseInt(match[2], 10);
  return String(hour).padStart(2, '0') + ':' + String(minute).padStart(2, '0');
}

function getSchedulePresetHint(preset) {
  switch (preset) {
    case '*/5 * * * *':
      return 'Runs every 5 minutes.';
    case '*/15 * * * *':
      return 'Runs every 15 minutes.';
    case '*/30 * * * *':
      return 'Runs every 30 minutes.';
    case '0 * * * *':
      return 'Runs every hour on the hour.';
    case '0 */6 * * *':
      return 'Runs every 6 hours.';
    case 'daily':
      return 'Runs once per day at the selected time.';
    default:
      return 'Custom cron mode. Example: */30 * * * *';
  }
}

function onSchedulePresetChange() {
  const preset = getValue('cfg-schedule-preset');
  const cronEl = document.getElementById('cfg-schedule-cron');
  const dailyGroup = document.getElementById('cfg-schedule-daily-group');
  const helpEl = document.getElementById('cfg-schedule-help');
  if (!cronEl || !dailyGroup || !helpEl) return;

  if (preset === 'custom') {
    dailyGroup.style.display = 'none';
    cronEl.readOnly = false;
    helpEl.textContent = getSchedulePresetHint(preset);
    return;
  }

  cronEl.readOnly = true;

  if (preset === 'daily') {
    dailyGroup.style.display = '';
    cronEl.value = cronFromDailyTime(getValue('cfg-schedule-daily-time'));
    helpEl.textContent = getSchedulePresetHint(preset);
    return;
  }

  dailyGroup.style.display = 'none';
  cronEl.value = preset;
  helpEl.textContent = getSchedulePresetHint(preset);
}

function onScheduleCronInput() {
  const presetEl = document.getElementById('cfg-schedule-preset');
  if (!presetEl) return;
  if (presetEl.value !== 'custom') {
    presetEl.value = 'custom';
    onSchedulePresetChange();
  }
}

function syncScheduleUiFromCron(cronExpr) {
  const normalized = String(cronExpr || '').trim() || '*/30 * * * *';
  setValue('cfg-schedule-cron', normalized);

  const presetEl = document.getElementById('cfg-schedule-preset');
  if (!presetEl) return;

  if (FIXED_SCHEDULE_PRESETS.includes(normalized)) {
    presetEl.value = normalized;
    onSchedulePresetChange();
    return;
  }

  const dailyTime = parseDailyCron(normalized);
  if (dailyTime) {
    presetEl.value = 'daily';
    setValue('cfg-schedule-daily-time', dailyTime);
    onSchedulePresetChange();
    return;
  }

  presetEl.value = 'custom';
  onSchedulePresetChange();
  setValue('cfg-schedule-cron', normalized);
}

function populateForm(c) {
  setValue('setup-instapaper-username', c.instapaper?.username);
  setValue('setup-instapaper-password', c.instapaper?.password);
  setValue('setup-instapaper-consumer_key', c.instapaper?.consumer_key);
  setValue('setup-instapaper-consumer_secret', c.instapaper?.consumer_secret);
  setValue('setup-translation-api_base', c.translation?.api_base);
  setValue('setup-translation-api_key', c.translation?.api_key);
  setValue('setup-translation-model', c.translation?.model);
  setValue('setup-translation-target_language', c.translation?.target_language);
  setValue('setup-server-base_url', c.server?.base_url);
  setValue('setup-feed-title', c.feed?.title);
  setValue('setup-feed-author', c.feed?.author);
  setValue('setup-feed-description', c.feed?.description);
  setValue('setup-feed-language', c.feed?.language);

  setValue('cfg-instapaper-username', c.instapaper?.username);
  setValue('cfg-instapaper-password', c.instapaper?.password);
  setValue('cfg-instapaper-consumer_key', c.instapaper?.consumer_key);
  setValue('cfg-instapaper-consumer_secret', c.instapaper?.consumer_secret);
  setValue('cfg-filters-tags', (c.filters?.tags || []).join(', '));
  setValue('cfg-translation-api_base', c.translation?.api_base);
  setValue('cfg-translation-api_key', c.translation?.api_key);
  setValue('cfg-translation-model', c.translation?.model);
  setValue('cfg-translation-target_language', c.translation?.target_language);
  setValue('cfg-translation-title_prompt', c.translation?.title_prompt ?? DEFAULT_TITLE_PROMPT);
  setValue('cfg-translation-text_prompt', c.translation?.text_prompt ?? DEFAULT_TEXT_PROMPT);
  setValue('cfg-tts-voice', c.tts?.voice);
  setValue('cfg-tts-rate', c.tts?.rate);
  setValue('cfg-tts-pitch', c.tts?.pitch);
  setValue('cfg-tts-provider', c.tts?.provider ?? 'edge-tts');
  const openaiTts = { ...DEFAULT_OPENAI_TTS, ...c.tts?.openai };
  for (const [key, value] of Object.entries(openaiTts)) setValue('cfg-tts-openai-' + key, value);
  updateTtsFields();
  setChecked('cfg-spotify-enabled', c.spotify_upload?.enabled);
  setValue('cfg-spotify-cli_path', c.spotify_upload?.cli_path);
  updateSpotifyPathHint();
  setValue('cfg-spotify-language', c.spotify_upload?.language);
  setValue('cfg-spotify-show_id', c.spotify_upload?.show_id);
  setValue('cfg-spotify-new_show', c.spotify_upload?.new_show);
  setValue('cfg-spotify-summary', c.spotify_upload?.summary);
  setValue('cfg-spotify-image_path', c.spotify_upload?.image_path);
  setChecked('cfg-spotify-wait_for_ready', c.spotify_upload?.wait_for_ready);
  setValue('cfg-spotify-episode_limit', c.spotify_upload?.episode_limit ?? 60);
  setChecked('cfg-spotify-auto_delete_oldest', c.spotify_upload?.auto_delete_oldest);
  updateSpotifyModeHelp();
  syncScheduleUiFromCron(c.schedule?.cron);
  setValue('cfg-server-port', c.server?.port);
  setValue('cfg-server-base_url', c.server?.base_url);
  setValue('cfg-feed-title', c.feed?.title);
  setValue('cfg-feed-author', c.feed?.author);
  setValue('cfg-feed-description', c.feed?.description);
  setValue('cfg-feed-language', c.feed?.language);
  setValue('cfg-feed-image', c.feed?.image);
  setChecked('cfg-feed-access-enabled', c.feed_access?.enabled);
  setValue('cfg-feed-access-token', c.feed_access?.token);
  updateFeedAccessPreview();
  setValue('cfg-admin-password', c.admin?.password);
  const cidrsEl = document.getElementById('cfg-admin-cidrs');
  if (cidrsEl) cidrsEl.value = (c.admin?.allowed_cidrs || []).join('\\n');
}

function setValue(id, val) {
  const el = document.getElementById(id);
  if (el) el.value = val ?? '';
}
function getValue(id) {
  const el = document.getElementById(id);
  return el ? el.value : '';
}
function setChecked(id, val) {
  const el = document.getElementById(id);
  if (el) el.checked = Boolean(val);
}
function getChecked(id) {
  const el = document.getElementById(id);
  return Boolean(el && el.checked);
}

function getFeedAccessPreviewUrl() {
  const baseUrl = getValue('cfg-server-base_url').trim().replace(/\\/$/, '');
  const enabled = getChecked('cfg-feed-access-enabled');
  const token = getValue('cfg-feed-access-token').trim();

  if (!baseUrl) {
    return '';
  }
  if (!enabled) {
    return baseUrl + '/feed';
  }
  return baseUrl + '/' + (token || '<token>') + '/feed';
}

function updateFeedAccessPreview() {
  setValue('cfg-feed-access-preview', getFeedAccessPreviewUrl());
}

function generateFeedAccessToken() {
  if (!window.crypto || !window.crypto.getRandomValues) {
    showToast('Browser crypto is not available', 'error');
    return;
  }

  const bytes = new Uint8Array(32);
  window.crypto.getRandomValues(bytes);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  const token = btoa(binary).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/g, '');

  setValue('cfg-feed-access-token', token);
  setChecked('cfg-feed-access-enabled', true);
  updateFeedAccessPreview();
  showToast('New feed token generated. After saving, update podcast player subscriptions; current feed URLs will stop working.', 'warning', 7000);
}

async function copyFeedUrl() {
  const url = getFeedAccessPreviewUrl();
  if (!url || url.includes('<token>')) {
    showToast('Set base URL and token before copying', 'error');
    return;
  }
  try {
    await navigator.clipboard.writeText(url);
    showToast('Feed URL copied');
  } catch {
    showToast('Could not copy feed URL', 'error');
  }
}

function buildSetupConfigUpdate() {
  return {
    instapaper: {
      username: getValue('setup-instapaper-username'),
      password: getValue('setup-instapaper-password'),
      consumer_key: getValue('setup-instapaper-consumer_key'),
      consumer_secret: getValue('setup-instapaper-consumer_secret'),
    },
    translation: {
      api_base: getValue('setup-translation-api_base'),
      api_key: getValue('setup-translation-api_key'),
      model: getValue('setup-translation-model'),
      target_language: getValue('setup-translation-target_language'),
      skip_if_same: currentConfig?.translation?.skip_if_same ?? true,
      title_prompt: currentConfig?.translation?.title_prompt ?? DEFAULT_TITLE_PROMPT,
      text_prompt: currentConfig?.translation?.text_prompt ?? DEFAULT_TEXT_PROMPT,
    },
    server: {
      port: currentConfig?.server?.port ?? 8080,
      base_url: getValue('setup-server-base_url'),
    },
    feed: {
      title: getValue('setup-feed-title'),
      description: getValue('setup-feed-description'),
      language: getValue('setup-feed-language'),
      author: getValue('setup-feed-author'),
      image: currentConfig?.feed?.image || undefined,
    },
  };
}

async function saveSetupForm() {
  const btn = document.getElementById('setupSaveBtn');
  const result = document.getElementById('setupSaveResult');
  clearFieldErrors(setupPanel);
  result.textContent = '';
  btn.innerHTML = '<span class="spinner"></span> Saving...';
  btn.disabled = true;
  try {
    const r = await apiFetch('/api/config', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildSetupConfigUpdate()),
    });
    if (r.ok) {
      showToast('Setup saved');
      await loadConfig();
      await loadOnboardingStatus();
    } else {
      const data = await r.json().catch(() => ({}));
      result.textContent = showFieldErrors(data, setupFieldId) || data.error || 'Failed to save setup.';
    }
  } catch (e) {
    if (e.message !== 'auth') result.textContent = 'Network error. Try saving again.';
  } finally {
    btn.innerHTML = 'Save setup';
    btn.disabled = false;
  }
}

async function runConnectionTest({ container, fieldId, payload, buttonId, defaultLabel, resultId, url, successMessage, summaryEl }) {
  const btn = document.getElementById(buttonId);
  const result = document.getElementById(resultId);
  clearFieldErrors(container);
  if (summaryEl) summaryEl.textContent = '';
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner"></span> Testing...';
  if (result) result.textContent = 'Testing...';
  try {
    const r = await apiFetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await r.json();
    if (r.ok && data.ok) {
      if (result) result.textContent = successMessage + (data.preview ? ': ' + data.preview : '');
      showToast(successMessage);
    } else {
      if (result) result.textContent = showFieldErrors(data, fieldId) || data.error || 'Test failed';
    }
  } catch (e) {
    if (result) result.textContent = e.message || 'Network error';
    showToast('Test failed', 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = defaultLabel;
  }
}

function testInstapaper() {
  return runConnectionTest({
    container: setupPanel,
    fieldId: setupFieldId,
    payload: buildSetupConfigUpdate(),
    buttonId: 'setupInstapaperTestBtn',
    defaultLabel: 'Test Instapaper',
    resultId: 'setupInstapaperTestResult',
    url: '/api/onboarding/test/instapaper',
    successMessage: 'Instapaper authentication succeeded',
    summaryEl: document.getElementById('setupSaveResult'),
  });
}

function testTranslation() {
  return runConnectionTest({
    container: setupPanel,
    fieldId: setupFieldId,
    payload: buildSetupConfigUpdate(),
    buttonId: 'setupTranslationTestBtn',
    defaultLabel: 'Test Translation',
    resultId: 'setupTranslationTestResult',
    url: '/api/onboarding/test/translation',
    successMessage: 'Translation API responded',
    summaryEl: document.getElementById('setupSaveResult'),
  });
}

function testCfgInstapaper() {
  return runConnectionTest({
    container: configPanel,
    fieldId: cfgFieldId,
    payload: buildConfigFormUpdate(),
    buttonId: 'cfgInstapaperTestBtn',
    defaultLabel: 'Test Instapaper',
    resultId: 'cfgInstapaperTestResult',
    url: '/api/onboarding/test/instapaper',
    successMessage: 'Instapaper authentication succeeded',
  });
}

function testCfgTranslation() {
  return runConnectionTest({
    container: configPanel,
    fieldId: cfgFieldId,
    payload: buildConfigFormUpdate(),
    buttonId: 'cfgTranslationTestBtn',
    defaultLabel: 'Test Translation',
    resultId: 'cfgTranslationTestResult',
    url: '/api/onboarding/test/translation',
    successMessage: 'Translation API responded',
  });
}

function buildConfigFormUpdate() {
  const tags = getValue('cfg-filters-tags')
    .split(',')
    .map(t => t.trim())
    .filter(Boolean);
  onSchedulePresetChange();
  const cronExpr = getValue('cfg-schedule-cron').trim() || '*/30 * * * *';

  return {
    instapaper: {
      username: getValue('cfg-instapaper-username'),
      password: getValue('cfg-instapaper-password'),
      consumer_key: getValue('cfg-instapaper-consumer_key'),
      consumer_secret: getValue('cfg-instapaper-consumer_secret'),
    },
    filters: { tags },
    translation: {
      api_base: getValue('cfg-translation-api_base'),
      api_key: getValue('cfg-translation-api_key'),
      model: getValue('cfg-translation-model'),
      target_language: getValue('cfg-translation-target_language'),
      skip_if_same: currentConfig?.translation?.skip_if_same ?? true,
      title_prompt: getValue('cfg-translation-title_prompt'),
      text_prompt: getValue('cfg-translation-text_prompt'),
    },
    tts: getTtsFormConfig(),
    spotify_upload: {
      enabled: getChecked('cfg-spotify-enabled'),
      cli_path: getValue('cfg-spotify-cli_path') || 'save-to-spotify',
      show_id: getValue('cfg-spotify-show_id').trim(),
      new_show: getValue('cfg-spotify-new_show').trim(),
      language: getValue('cfg-spotify-language') || currentConfig?.feed?.language || 'sv',
      summary: getValue('cfg-spotify-summary') || undefined,
      image_path: getValue('cfg-spotify-image_path') || undefined,
      wait_for_ready: getChecked('cfg-spotify-wait_for_ready'),
      episode_limit: Number(getValue('cfg-spotify-episode_limit')),
      auto_delete_oldest: getChecked('cfg-spotify-auto_delete_oldest'),
    },
    schedule: { cron: cronExpr },
    server: {
      port: parseInt(getValue('cfg-server-port'), 10) || 8080,
      base_url: getValue('cfg-server-base_url'),
    },
    feed: {
      title: getValue('cfg-feed-title'),
      description: getValue('cfg-feed-description'),
      language: getValue('cfg-feed-language'),
      author: getValue('cfg-feed-author'),
      image: getValue('cfg-feed-image') || undefined,
    },
    feed_access: {
      enabled: getChecked('cfg-feed-access-enabled'),
      token: getValue('cfg-feed-access-token').trim(),
    },
    admin: {
      password: getValue('cfg-admin-password'),
      allowed_cidrs: document.getElementById('cfg-admin-cidrs').value
        .split('\\n').map(s => s.trim()).filter(Boolean),
    },
    data_dir: currentConfig?.data_dir ?? '/data',
  };
}

async function saveConfigForm() {
  const btn = document.getElementById('saveBtn');
  clearFieldErrors(configPanel);
  btn.innerHTML = '<span class="spinner"></span> Saving...';
  btn.disabled = true;

  const update = buildConfigFormUpdate();

  try {
    const r = await apiFetch('/api/config', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(update),
    });
    if (r.ok) {
      showToast('Configuration saved');
      if (currentConfig?.spotify_upload?.cli_path !== update.spotify_upload.cli_path) loadSpotifyStatus();
      await loadConfig();
      await loadOnboardingStatus();
    } else {
      const data = await r.json().catch(() => ({}));
      const msg = showFieldErrors(data, cfgFieldId) || data.error || 'Failed to save';
      showToast(msg, 'error');
    }
  } catch (e) {
    showToast('Network error', 'error');
  } finally {
    btn.textContent = 'Save Configuration';
    btn.disabled = false;
  }
}

// ── Logout ──
async function doLogout() {
  await fetch('/api/admin/logout', { method: 'POST' });
  window.location.href = '/admin';
}

// ── Init ──
loadStatus();
loadEpisodes();
loadLogs(true);
loadConfig().then(() => loadOnboardingStatus());
loadSpotifyStatus();
setInterval(loadStatus, 2000);
setInterval(loadEpisodes, 5000);
setInterval(() => { if (!document.hidden && currentConfig?.spotify_upload?.enabled) loadSpotifyCapacity(); }, 60000);
setInterval(loadOnboardingStatus, 30000);
setInterval(() => {
  const logsTab = document.getElementById('tab-logs');
  const autoRefresh = document.getElementById('logs-auto-refresh');
  if (
    logsTab &&
    logsTab.classList.contains('active') &&
    (!autoRefresh || autoRefresh.checked)
  ) {
    loadLogs();
  }
}, 5000);
</script>
</body>
</html>`;
}
