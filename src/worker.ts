import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { mkdirSync } from "node:fs";
import type { AppConfig, DeletedBookmark, ImportIssue, ImportRequest, ImportRun, ImportStage, ProcessedBookmark } from "./types.js";
import { InstapaperClient } from "./instapaper.js";
import { articleIntro } from "./article-text.js";
import { parseArticle } from "./parser.js";
import { translateText, translateTitle } from "./translator.js";
import { synthesize, generateFilename } from "./tts.js";
import { isArticleFailure, isRetryable, StateManager } from "./state.js";
import { uploadSavedEpisode } from "./spotify-capacity.js";
import { enqueueWork } from "./work-queue.js";

const MAX_CONCURRENCY = Math.max(
    1,
    Number.parseInt(process.env.PIPELINE_MAX_CONCURRENCY ?? "1", 10) || 1
);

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
    client: InstapaperClient, config: AppConfig, state: StateManager, request: ImportRequest
): Promise<Candidate[]> {
    if (request.kind === "reimport") {
        const deleted = state.getDeletedBookmarks().find(ep => ep.bookmarkId === request.bookmarkId);
        if (!deleted) throw new Error("Deleted episode no longer available");
        const { bookmarkId, title, originalUrl } = deleted;
        return [{ bookmarkId, title, originalUrl, deleted }];
    }
    const blocked = state.getExcludedIds();
    if (request.kind === "retry") {
        const run = state.getImportHistory().find(r => r.id === request.runId);
        if (!run) throw new Error("Import no longer in history");
        return run.issues.filter(issue => isRetryable(issue, blocked))
            .map(({ bookmarkId, title, originalUrl }) => ({ bookmarkId, title, originalUrl }));
    }

    console.log("[worker] Fetching bookmarks from Instapaper...");
    const tags = config.filters.tags;
    const queue: Candidate[] = [];
    for (const tag of tags.length ? tags : [undefined]) {
        const bookmarks = await client.getBookmarks(tag !== undefined ? { tag } : undefined);
        for (const bookmark of bookmarks) {
            const bookmarkId = String(bookmark.bookmark_id);
            if (blocked.has(bookmarkId)) continue;
            blocked.add(bookmarkId);
            queue.push({ bookmarkId, title: bookmark.title, originalUrl: articleUrl(bookmark.url) });
        }
    }
    return queue;
}

export class PartialImportError extends Error {}

/** Keep failure context without persisting provider output, article text or credentials. */
export async function runPipeline(
    config: AppConfig, state: StateManager, request: ImportRequest = { kind: "manual" }
): Promise<ImportRun> {
    const run: ImportRun = {
        id: randomUUID(), kind: request.kind, startedAt: new Date().toISOString(), finishedAt: "",
        status: "failed", found: 0, imported: 0, failed: 0, issues: [],
    };
    try {
        const client = new InstapaperClient(config.instapaper);
        const queue = await selectArticles(client, config, state, request);
        run.found = queue.length;
        if (!queue.length) {
            console.log("[worker] No new bookmarks to process");
        } else {
            const audioDir = join(config.data_dir, "audio");
            mkdirSync(audioDir, { recursive: true });
            const consume = async () => {
                for (let item = queue.shift(); item; item = queue.shift()) {
                    const issue = await processBookmark(item, client, config, state, audioDir);
                    if (issue) run.issues.push(issue);
                    if (issue && isArticleFailure(issue)) run.failed++;
                    else run.imported++;
                }
            };
            await Promise.all(Array.from({ length: Math.min(MAX_CONCURRENCY, queue.length) }, consume));
        }
        const hasErrors = run.failed > 0 || run.issues.some(issue => issue.stage === "spotify");
        run.status = hasErrors ? (run.imported ? "partial" : "failed") : "completed";
    } catch (error) {
        run.problem = request.kind === "retry" || request.kind === "reimport"
            ? "Could not prepare this selection. Refresh Imports and try again."
            : "Could not prepare the import. Check Instapaper access and local storage.";
        throw error;
    } finally {
        run.finishedAt = new Date().toISOString();
        state.recordImport(run);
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
    audioDir: string
): Promise<ImportIssue | undefined> {
    const { bookmarkId: id, title, originalUrl, deleted } = article;
    let stage: ImportStage = "fetch";
    try {
        const html = await client.getBookmarkText(id);
        stage = "parse";
        const parsed = parseArticle(id, title, originalUrl ?? deleted?.source ?? "", html, config.feed.language);
        stage = "translate";
        let translatedTitle = parsed.title;
        let textForTTS = parsed.fullText;
        if (config.translation.api_key) {
            // A deleted episode already has a translated, possibly hand-edited title.
            if (!deleted) translatedTitle = await translateTitle(parsed.title, config.translation);
            const translatedBody = await translateText(parsed.body, config.translation);
            const intro = articleIntro(translatedTitle, parsed.source, config.translation.target_language);
            textForTTS = `${intro}\n\n${translatedBody}`;
        }

        stage = "narrate";
        const filename = generateFilename(id, translatedTitle);
        const outputPath = join(audioDir, filename);
        const duration = await synthesize(textForTTS, outputPath, config.tts);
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
        console.error(`[worker] Failed at ${stage} for bookmark ${id}:`, error);
        return { bookmarkId: id, title, stage, originalUrl };
    }
}
