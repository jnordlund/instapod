import { join } from "node:path";
import { mkdirSync } from "node:fs";
import type { AppConfig, ProcessedBookmark } from "./types.js";
import { InstapaperClient } from "./instapaper.js";
import { articleIntro } from "./article-text.js";
import { parseArticle } from "./parser.js";
import { translateText, translateTitle } from "./translator.js";
import { synthesize, generateFilename } from "./tts.js";
import { StateManager } from "./state.js";
import { uploadWithSpotifyCapacity } from "./spotify-capacity.js";
import { enqueueWork } from "./work-queue.js";

const MAX_CONCURRENCY = Math.max(
    1,
    Number.parseInt(process.env.PIPELINE_MAX_CONCURRENCY ?? "1", 10) || 1
);

/**
 * Run the full pipeline: fetch → parse → translate → TTS → update state.
 */
export async function runPipeline(
    config: AppConfig,
    state: StateManager
): Promise<void> {
    const client = new InstapaperClient(config.instapaper);

    console.log("[worker] Fetching bookmarks from Instapaper...");

    // Fetch bookmarks, filtered by tag if configured
    let bookmarks;

    if (config.filters.tags.length > 0) {
        console.log(`[worker] Filtering for tags: ${JSON.stringify(config.filters.tags)}`);

        const taggedBookmarks = [];
        for (const tag of config.filters.tags) {
            const tagBookmarks = await client.getBookmarks({ tag });
            console.log(`[worker] Tag "${tag}": ${tagBookmarks.length} bookmark(s)`);
            taggedBookmarks.push(...tagBookmarks);
        }

        // Deduplicate by bookmark_id
        const seen = new Set<number>();
        bookmarks = taggedBookmarks.filter((b) => {
            if (seen.has(b.bookmark_id)) return false;
            seen.add(b.bookmark_id);
            return true;
        });
    } else {
        bookmarks = await client.getBookmarks();
    }

    // Take one snapshot instead of reading state.json for every incoming bookmark.
    const processedIds = new Set(state.getProcessedBookmarks().map(episode => episode.bookmarkId));
    const newBookmarks = bookmarks.filter(
        (b) => !processedIds.has(String(b.bookmark_id))
    );

    if (newBookmarks.length === 0) {
        console.log("[worker] No new bookmarks to process");
        state.updateLastRun();
        return;
    }

    console.log(`[worker] Found ${newBookmarks.length} new bookmark(s) to process`);

    const audioDir = join(config.data_dir, "audio");
    mkdirSync(audioDir, { recursive: true });

    // Process with limited concurrency.
    // Use a Set + finally cleanup so completed tasks are always removed.
    const queue = [...newBookmarks];
    const running = new Set<Promise<void>>();
    let failed = 0;

    while (queue.length > 0 || running.size > 0) {
        while (running.size < MAX_CONCURRENCY && queue.length > 0) {
            const bookmark = queue.shift()!;
            let task: Promise<void>;
            task = processBookmark(bookmark, client, config, state, audioDir)
                .catch((err) => {
                    failed++;
                    console.error(`[worker] ✗ Failed to process bookmark ${bookmark.bookmark_id}:`, err);
                })
                .finally(() => {
                    running.delete(task);
                });
            running.add(task);
        }

        if (running.size > 0) {
            await Promise.race(running);
        }
    }

    state.updateLastRun();
    if (failed > 0) {
        throw new Error(`Could not import ${failed} of ${newBookmarks.length} bookmarks`);
    }
    console.log("[worker] Pipeline run complete");
}

async function processBookmark(
    bookmark: { bookmark_id: number; title: string; url: string },
    client: InstapaperClient,
    config: AppConfig,
    state: StateManager,
    audioDir: string
): Promise<void> {
    const id = String(bookmark.bookmark_id);

    console.log(`[worker] Processing: "${bookmark.title}" (${id})`);

    // 1. Fetch HTML text
    const html = await client.getBookmarkText(id);

    // 2. Parse
    const parsed = parseArticle(id, bookmark.title, bookmark.url, html, config.feed.language);

    // 3. Translate if needed
    let translatedTitle = parsed.title;
    let textForTTS = parsed.fullText;

    if (config.translation.api_key) {
        translatedTitle = await translateTitle(parsed.title, config.translation);
        const translatedBody = await translateText(parsed.body, config.translation);
        const intro = articleIntro(translatedTitle, parsed.source, config.translation.target_language);
        textForTTS = `${intro}\n\n${translatedBody}`;
    }

    // 4. TTS → mp3
    const filename = generateFilename(id, translatedTitle);
    const outputPath = join(audioDir, filename);
    const duration = await synthesize(textForTTS, outputPath, config.tts);

    const processed: ProcessedBookmark = {
        bookmarkId: id,
        title: translatedTitle,
        source: parsed.source,
        filename,
        duration,
        pubDate: new Date().toISOString(),
    };

    // 5. Optional Spotify upload
    if (config.spotify_upload?.enabled) {
        // Parallel narration jobs in the pipeline child must not compete for the same slot.
        await enqueueWork(async () => {
            try {
                processed.spotify = await uploadWithSpotifyCapacity(config, state, {
                    filePath: outputPath, title: translatedTitle, source: parsed.source,
                });
                if (processed.spotify.awaitingApproval) {
                    console.log(`[worker] Spotify full. Waiting for approval in Episodes for "${translatedTitle}"`);
                } else if (processed.spotify.error) {
                    console.error(`[worker] Spotify status check failed for ${id}:`, processed.spotify.error);
                } else {
                    console.log(`[worker] ✓ Uploaded to Spotify: "${translatedTitle}"`);
                }
            } catch (err) {
                processed.spotify = { error: err instanceof Error ? err.message : String(err) };
                console.error(`[worker] ✗ Spotify upload failed for ${id}:`, err);
            }
            state.addProcessed(processed);
        });
    } else {
        state.addProcessed(processed);
    }

    console.log(`[worker] ✓ Completed: "${translatedTitle}" (${duration}s)`);
}
