import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { withStateLock } from "./state-lock.js";
import type { AppState, ProcessedBookmark, SpotifyUploadState } from "./types.js";

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSpotifyState(value: unknown): boolean {
    return isRecord(value)
        && (value.uploading === undefined || typeof value.uploading === "boolean")
        && (value.awaitingApproval === undefined || typeof value.awaitingApproval === "boolean")
        && ["uploadedAt", "episodeId", "episodeUri", "showId", "readyStatus", "removedAt", "error"]
            .every(key => value[key] === undefined || typeof value[key] === "string");
}

function isAppState(value: unknown): value is AppState {
    return isRecord(value) && isRecord(value.processedBookmarks)
        && (value.lastRun === null || typeof value.lastRun === "string")
        && Object.entries(value.processedBookmarks).every(([id, episode]) =>
            isRecord(episode) && episode.bookmarkId === id
            && typeof episode.title === "string" && typeof episode.source === "string"
            && typeof episode.filename === "string" && Number.isFinite(episode.duration)
            && typeof episode.pubDate === "string"
            && (episode.spotify === undefined || isSpotifyState(episode.spotify)));
}

export class StateManager {
    private readonly filePath: string;

    constructor(dataDir: string) {
        mkdirSync(dataDir, { recursive: true });
        this.filePath = join(dataDir, "state.json");
    }

    private load(): AppState {
        let data: Buffer;
        try {
            data = readFileSync(this.filePath);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
            return { processedBookmarks: Object.create(null), lastRun: null };
        }

        let state: unknown;
        try {
            state = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data));
        } catch (cause) {
            throw new Error(`Invalid state file: ${this.filePath}`, { cause });
        }
        if (!isAppState(state)) throw new Error(`Invalid state file: ${this.filePath}`);
        // Bookmark IDs come from requests too. Treat every key as data.
        Object.setPrototypeOf(state.processedBookmarks, null);
        return state;
    }

    /** Always read under the writer lock. A null result means no change. */
    private mutate<T>(change: (state: AppState) => T): T {
        return withStateLock(this.filePath, tempFile => {
            const state = this.load();
            const result = change(state);
            if (result !== null) {
                if (!isAppState(state)) throw new Error("Refusing to save invalid state");
                writeFileSync(tempFile, JSON.stringify(state, null, 2), "utf-8");
                renameSync(tempFile, this.filePath);
            }
            return result;
        });
    }

    isProcessed(bookmarkId: string): boolean {
        return bookmarkId in this.load().processedBookmarks;
    }

    addProcessed(bookmark: ProcessedBookmark): void {
        this.mutate(state => {
            state.processedBookmarks[bookmark.bookmarkId] = bookmark;
            state.lastRun = new Date().toISOString();
        });
    }

    // Called only at a work queue boundary, when no upload can still be active.
    recoverInterruptedUploads(): void {
        this.mutate(state => {
            let changed = false;
            for (const episode of Object.values(state.processedBookmarks)) {
                if (!episode.spotify?.uploading) continue;
                const { uploading, ...previous } = episode.spotify;
                episode.spotify = { ...previous, error: "Spotify upload interrupted. Check the show before retrying." };
                changed = true;
            }
            return changed ? true : null;
        });
    }

    getProcessedBookmarks(): ProcessedBookmark[] {
        return Object.values(this.load().processedBookmarks).sort(
            (a, b) => new Date(b.pubDate).getTime() - new Date(a.pubDate).getTime()
        );
    }

    getLastRun(): string | null {
        return this.load().lastRun;
    }

    /** Update Spotify alone, preserving episode identity and the last pipeline run. */
    updateSpotify(bookmarkId: string, spotify: SpotifyUploadState): void {
        this.mutate(state => {
            const episode = state.processedBookmarks[bookmarkId];
            if (!episode) throw new Error("Episode not found");
            episode.spotify = spotify;
        });
    }

    updateLastRun(): void {
        this.mutate(state => {
            state.lastRun = new Date().toISOString();
        });
    }

    removeProcessed(bookmarkId: string): boolean {
        return this.mutate(state => {
            const episode = state.processedBookmarks[bookmarkId];
            if (!episode || episode.spotify?.uploading) return null;
            delete state.processedBookmarks[bookmarkId];
            return true;
        }) === true;
    }

    updateProcessedTitle(bookmarkId: string, title: string): ProcessedBookmark | null {
        return this.mutate(state => {
            const bookmark = state.processedBookmarks[bookmarkId];
            if (!bookmark) return null;
            bookmark.title = title;
            return bookmark;
        });
    }
}
