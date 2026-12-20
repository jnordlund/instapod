import { checkProvider, DeferredProvider, ProviderChecks, providerRequest } from "./provider.js";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { mkdirSync } from "node:fs";
import type { AppConfig, DeletedBookmark, ImportIssue, ImportRequest, ImportRun, ImportStage, ProcessedBookmark } from "./types.js";
import { InstapaperClient } from "./instapaper.js";
import { articleIntro } from "./article-text.js";
import { DEFAULT_MAX_ARTICLES_PER_RUN } from "./config.js";
import { parseArticle } from "./parser.js";
import { clearImportTranslation, pruneImportTranslations, translateForImport } from "./translation-cache.js";
import { synthesize, generateFilename } from "./tts.js";
import { isArticleFailure, isRetryable, StateManager } from "./state.js";
import { uploadSavedEpisode } from "./spotify-capacity.js";
import { ProviderCalls } from "./provider-calls.js";
import { enqueueWork } from "./work-queue.js";

interface Candidate {
    bookmarkId: string;
    title: string;
    originalUrl?: string;
    deleted?: DeletedBookmark;
}

function articleUrl(raw: string): string | undefined {
    try {
        const url = new URL(raw);
        if (["http:", "https:"].includes(url.protocol) && !url.username && !url.password) return url.href;
    } catch { /* Older bookmarks may lack a usable link. */ }
}

async function selectArticles(
    client: InstapaperClient, config: AppConfig, state: StateManager, request: ImportRequest, report: ImportRun, calls: ProviderCalls
): Promise<Candidate[]> {
    const snapshot = state.getImportSnapshot();
    if (request.kind === "reimport") {
        const deleted = snapshot.deleted.find(ep => ep.bookmarkId === request.bookmarkId);
        if (!deleted) throw new Error("Deleted episode no longer available");
        const { bookmarkId, title, originalUrl } = deleted;
        return [{ bookmarkId, title, originalUrl, deleted }];
    }
    const { excluded, failures } = snapshot;
    const queue: Candidate[] = [];
    const limit = config.schedule.max_articles_per_run ?? DEFAULT_MAX_ARTICLES_PER_RUN;
    const now = Date.now();
    function consider({ bookmarkId, title, originalUrl }: Candidate) {
        if (excluded.has(bookmarkId)) return;
        excluded.add(bookmarkId);
        // Only a targeted retry may override a waiting period or pause.
        const failure = failures.get(bookmarkId);
        if (request.kind !== "retry" && failure) {
            if (failure.nextRetryAt === null) {
                report.paused = (report.paused ?? 0) + 1;
                return;
            }
            if (Date.parse(failure.nextRetryAt) > now) {
                report.waiting = (report.waiting ?? 0) + 1;
                return;
            }
        }
        if (queue.length >= limit) {
            report.deferred = (report.deferred ?? 0) + 1;
            return;
        }
        queue.push({ bookmarkId, title, originalUrl });
    }

    if (request.kind === "retry") {
        if ("bookmarkId" in request) {
            const failure = failures.get(request.bookmarkId);
            if (!failure) throw new Error("No outstanding article failure");
            consider(failure);
        } else {
            const run = snapshot.runs.find(r => r.id === request.runId);
            if (!run) throw new Error("Import no longer in history");
            for (const issue of run.issues) {
                if (isRetryable(issue, excluded)) consider(failures.get(issue.bookmarkId) ?? issue);
            }
        }
        return queue;
    }

    console.log("[worker] Fetching bookmarks from Instapaper...");
    const tags = config.filters.tags;
    for (const tag of tags.length ? tags : [undefined]) {
        const bookmarks = await providerRequest("instapaper", () =>
            calls.track("instapaper", client.getBookmarks(tag !== undefined ? { tag } : undefined)));
        for (const bookmark of bookmarks) {
            consider({ bookmarkId: String(bookmark.bookmark_id), title: bookmark.title, originalUrl: articleUrl(bookmark.url) });
        }
    }
    if (request.kind === "scheduled" || request.kind === "startup") state.recordAutomaticCheck();
    return queue;
}

export class PartialImportError extends Error {}

/** Keep failure context without persisting provider output, article text or credentials. */
export async function runPipeline(
    config: AppConfig, state: StateManager, request: ImportRequest = { kind: "manual" }
): Promise<ImportRun> {
    state.beginImport();
    const checks = new ProviderChecks(state);
    return checks.run(() => importArticles(config, state, request, checks));
}

async function importArticles(
    config: AppConfig, state: StateManager, request: ImportRequest, checks: ProviderChecks
): Promise<ImportRun> {
    const calls = new ProviderCalls();
    const run: ImportRun = {
        id: randomUUID(), kind: request.kind, startedAt: new Date().toISOString(), finishedAt: "",
        status: "failed", found: 0, imported: 0, failed: 0, issues: [],
    };
    try {
        const client = new InstapaperClient(config.instapaper);
        await pruneImportTranslations(config.data_dir);
        const queue = await selectArticles(client, config, state, request, run, calls);
        run.found = queue.length;
        if (!queue.length) {
            console.log("[worker] No eligible bookmarks to process");
        } else {
            const audioDir = join(config.data_dir, "audio");
            mkdirSync(audioDir, { recursive: true });
            const consume = async () => {
                for (let item = queue.shift(); item; item = queue.shift()) {
                    const issue = await processBookmark(item, client, config, state, audioDir, calls);
                    if (issue instanceof DeferredProvider) {
                        checks.defer(issue.service);
                        continue;
                    }
                    if (issue) run.issues.push(issue);
                    if (issue && isArticleFailure(issue)) {
                        run.failed++;
                        if (!item.deleted) state.recordArticleFailure(issue);
                    } else {
                        run.imported++;
                    }
                }
            };
            // If saving retry state fails, stop starting paid work and let in-flight jobs finish.
            const concurrency = Math.max(1, Number.parseInt(process.env.PIPELINE_MAX_CONCURRENCY ?? "1", 10) || 1);
            const workers = Array.from({ length: Math.min(checks.recovering ? 1 : concurrency, queue.length) }, consume);
            try {
                await Promise.all(workers);
            } catch (error) {
                queue.length = 0;
                await Promise.allSettled(workers);
                throw error;
            }
        }
        const blocked = checks.finish();
        if (Object.keys(blocked).length) run.providerDeferred = blocked;
        const hasErrors = !!run.providerDeferred || run.failed > 0 || run.issues.some(issue => issue.stage === "spotify");
        const held = !run.found && (run.waiting || run.paused);
        run.status = hasErrors ? (run.imported ? "partial" : "failed") : held ? "partial" : "completed";
    } catch (error) {
        if (error instanceof DeferredProvider) {
            run.problem = "Instapaper is paused. Check the provider status in Imports.";
            throw error;
        }
        run.problem = request.kind === "retry" || request.kind === "reimport"
            ? "Could not prepare this selection. Refresh Imports and try again."
            : "Could not prepare the import. Check Instapaper access and local storage.";
        throw error;
    } finally {
        run.finishedAt = new Date().toISOString();
        state.recordImport(run, calls.results);
    }

    if (run.providerDeferred && !run.failed) {
        const ErrorType = run.imported ? PartialImportError : Error;
        throw new ErrorType("Provider unavailable. See Imports.");
    }
    if (run.failed) {
        const ErrorType = run.imported ? PartialImportError : Error;
        throw new ErrorType(`Could not import ${run.failed} of ${run.found} bookmarks`);
    }
    return run;
}

async function processBookmark(
    article: Candidate,
    client: InstapaperClient,
    config: AppConfig,
    state: StateManager,
    audioDir: string,
    calls: ProviderCalls,
): Promise<ImportIssue | DeferredProvider | undefined> {
    const { bookmarkId: id, title, originalUrl, deleted } = article;
    let stage: ImportStage = "fetch";
    try {
        state.assertOperational();
        const tts = config.tts.provider ?? "edge-tts";
        checkProvider(tts);
        const html = await providerRequest("instapaper", () => calls.track("instapaper", client.getBookmarkText(id)));
        stage = "parse";
        const parsed = parseArticle(id, title, originalUrl ?? deleted?.source ?? "", html, config.feed.language);
        stage = "translate";
        let translatedTitle = parsed.title;
        let textForTTS = parsed.fullText;
        if (config.translation.api_key) {
            const translated = await translateForImport(config.data_dir, id, {
                title: parsed.title, body: parsed.body, preserveTitle: Boolean(deleted),
            }, config.translation, calls);
            translatedTitle = translated.title;
            const intro = articleIntro(translatedTitle, parsed.source, config.translation.target_language);
            textForTTS = `${intro}\n\n${translated.body}`;
        }

        stage = "narrate";
        const filename = generateFilename(id, translatedTitle);
        const outputPath = join(audioDir, filename);
        state.assertOperational();
        const duration = await providerRequest(tts, () => calls.track("tts", synthesize(textForTTS, outputPath, config.tts)));
        const episode: ProcessedBookmark = {
            bookmarkId: id, title: translatedTitle, source: parsed.source, originalUrl,
            voice: config.tts.provider === "openai" ? config.tts.openai?.voice : config.tts.voice,
            filename, duration, pubDate: new Date().toISOString(),
        };

        // Save the playable episode before even checking Spotify capacity. Restoring is local only.
        stage = "save";
        const upload = !deleted && config.spotify_upload?.enabled;
        episode.spotify = upload ? { uploading: true } : deleted?.spotify;
        state.addProcessed(episode, deleted?.deletedAt);
        await clearImportTranslation(config.data_dir, id);
        if (upload) {
            stage = "spotify";
            const result = await enqueueWork(() => uploadSavedEpisode(config, state, id, {
                filePath: outputPath, title: translatedTitle, source: parsed.source,
            }));
            if (result.awaitingApproval || result.error) {
                const stage = result.awaitingApproval ? "approval" : "spotify";
                console.log(`[worker] Spotify needs attention for ${id}: ${stage}`);
                return { bookmarkId: id, title: translatedTitle, stage };
            }
        }
        console.log(`[worker] ✓ Completed: "${translatedTitle}" (${duration}s)`);
    } catch (error) {
        if (error instanceof DeferredProvider) return error;
        console.error(`[worker] Failed at ${stage} for bookmark ${id}:`, error);
        return { bookmarkId: id, title, stage, originalUrl };
    }
}
