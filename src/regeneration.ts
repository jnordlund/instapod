import { ProviderCalls } from "./provider-calls.js";
import { randomUUID } from "node:crypto";
import { lstatSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { articleIntro } from "./article-text.js";
import { isAudioFilename } from "./audio.js";
import { InstapaperClient } from "./instapaper.js";
import { addLog } from "./logs.js";
import { parseArticle } from "./parser.js";
import type { StateManager } from "./state.js";
import { translateText } from "./translator.js";
import { getTtsConfigIssues, resolveTtsConfig } from "./tts-config.js";
import { synthesize } from "./tts.js";
import type { AppConfig, ProcessedBookmark } from "./types.js";
import { enqueueWork } from "./work-queue.js";

export interface RegenerationJob {
    status: "queued" | "running" | "failed" | "completed";
    voice: string;
    error?: string;
}

export class RegenerationError extends Error {
    constructor(public readonly statusCode: number, message: string) { super(message); }
}

function narrationConfig(config: AppConfig, voice: string) {
    const tts = resolveTtsConfig(config.tts);
    if (tts.provider === "openai") tts.openai.voice = voice;
    else tts.voice = voice;
    const issues = getTtsConfigIssues(tts);
    if (issues.length) throw new RegenerationError(400, issues.join(" "));
    return tts;
}

async function narrationText(episode: ProcessedBookmark, config: AppConfig, calls: ProviderCalls): Promise<string> {
    const { bookmarkId, title, source } = episode;
    const client = new InstapaperClient(config.instapaper);
    const html = await calls.track("instapaper", client.getBookmarkText(bookmarkId)).catch(() => {
        throw new RegenerationError(502, "Could not retrieve the article from Instapaper. Check the bookmark and credentials.");
    });
    const translating = Boolean(config.translation.api_key);
    const language = translating ? config.translation.target_language : config.feed.language;
    let body: string;
    try {
        body = parseArticle(bookmarkId, title, source, html, language).body;
    } catch {
        throw new RegenerationError(502, "Could not extract readable text from the Instapaper article.");
    }
    if (translating) {
        body = await translateText(body, config.translation, calls).catch(() => {
            throw new RegenerationError(502, "Could not translate the article. Check the translation settings.");
        });
        if (!body.trim()) throw new RegenerationError(502, "The translation returned no text to narrate.");
    }
    // The title may already be translated or edited, and the saved source is the attribution.
    return `${articleIntro(title, source, language)}\n\n${body}`;
}

export class RegenerationManager {
    private readonly jobs = new Map<string, RegenerationJob>();
    private readonly audioDir: string;

    constructor(private readonly getConfig: () => AppConfig, private readonly state: StateManager) {
        // The server's audio routes and StateManager use the startup directory.
        this.audioDir = resolve(getConfig().data_dir, "audio");
    }

    getJob(id: string): RegenerationJob | undefined { return this.jobs.get(id); }

    forget(id: string): void { this.jobs.delete(id); }

    isBusy(id: string): boolean {
        const status = this.jobs.get(id)?.status;
        return status === "queued" || status === "running";
    }

    request(id: string, voice: unknown): RegenerationJob {
        if (this.isBusy(id)) throw new RegenerationError(409, "Narration is already queued or running for this episode.");
        const episode = this.episode(id);
        // Edge inserts the voice name directly into an SSML attribute.
        if (typeof voice !== "string" || !voice.trim() || voice.length > 128 || /[\p{Cc}<>"&]/u.test(voice) || voice.includes("://")) {
            throw new RegenerationError(400, "Enter a valid narration voice (1–128 characters).");
        }
        const name = voice.trim();
        narrationConfig(this.getConfig(), name);
        const job: RegenerationJob = { status: "queued", voice: name };
        this.jobs.set(id, job);
        void enqueueWork(async () => {
            job.status = "running";
            const calls = new ProviderCalls();
            try {
                await this.regenerate(episode, name, calls);
                job.status = "completed";
                addLog("info", `Regenerated narration for ${id}`, "regeneration");
            } catch (error) {
                job.status = "failed";
                job.error = error instanceof RegenerationError ? error.message : "Could not save the new narration.";
                addLog("error", `Narration failed for ${id}: ${job.error}`, "regeneration");
            } finally {
                try {
                    if (Object.keys(calls.results).length) this.state.recordProviderCalls(calls.results);
                } catch {
                    addLog("warn", "Could not save provider diagnostics.", "regeneration");
                }
            }
        });
        return job;
    }

    private episode(id: string): ProcessedBookmark {
        let episode: ProcessedBookmark | undefined;
        try {
            episode = this.state.getProcessedBookmarks().find(ep => ep.bookmarkId === id);
        } catch {
            throw new RegenerationError(500, "Could not read the saved episode.");
        }
        if (!episode) throw new RegenerationError(404, "Episode not found");
        if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw new RegenerationError(400, "Invalid bookmark ID");
        if (!isAudioFilename(episode.filename)) throw new RegenerationError(400, "Invalid audio filename");
        return episode;
    }

    private async regenerate(queued: ProcessedBookmark, voice: string, calls: ProviderCalls): Promise<void> {
        const id = queued.bookmarkId;
        this.state.assertOperational();
        const current = this.episode(id);
        const changed = new RegenerationError(409, "The episode changed. Request narration again.");
        if (current.filename !== queued.filename || current.pubDate !== queued.pubDate) throw changed;
        const config = this.getConfig();
        const tts = narrationConfig(config, voice);
        const text = await narrationText(current, config, calls);
        this.state.assertOperational();
        // Keep the numeric Instapaper ID recoverable even if the index is lost.
        const prefix = /^\d+$/.test(id) ? id + "-" : "";
        const filename = `${prefix}narration-${randomUUID()}.mp3`;
        const output = join(this.audioDir, filename);
        try {
            const duration = await calls.track("tts", synthesize(text, output, tts)).catch(() => {
                throw new RegenerationError(502, "Could not generate audio. Check the narration voice and TTS settings.");
            });
            const file = lstatSync(output, { throwIfNoEntry: false });
            if (!file?.isFile() || !file.size || !Number.isFinite(duration) || duration <= 0) {
                throw new RegenerationError(502, "The TTS provider returned no usable audio.");
            }
            const latest = this.episode(id);
            if (latest.title !== current.title || latest.source !== current.source || latest.pubDate !== current.pubDate) throw changed;
            if (!this.state.replaceAudio(id, current.filename, { filename, duration, voice })) throw changed;
        } catch (error) {
            this.removeUnusedAudio(filename);
            throw error;
        }
        this.removeUnusedAudio(current.filename);
    }

    private removeUnusedAudio(filename: string): void {
        try {
            // A shared filename or a committed state write must always remain playable.
            if (this.state.getProcessedBookmarks().some(ep => ep.filename === filename)) return;
            unlinkSync(join(this.audioDir, filename));
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
                addLog("warn", "Could not remove unused narration audio.", "regeneration");
            }
        }
    }
}
