import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { withStateLock } from "./state-lock.js";
import type { AppState, DeletedBookmark, ImportIssue, ImportRun, ProcessedBookmark, SpotifyUploadState } from "./types.js";

const HISTORY_LIMIT = 25;

export function isArticleFailure(issue: ImportIssue): boolean {
    return issue.stage !== "spotify" && issue.stage !== "approval";
}

export function isRetryable(issue: ImportIssue, blocked: Set<string>): boolean {
    return isArticleFailure(issue) && !blocked.has(issue.bookmarkId);
}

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

function isBookmark(value: unknown): value is Record<string, unknown> {
    return isRecord(value) && typeof value.bookmarkId === "string"
        && typeof value.title === "string" && typeof value.source === "string"
        && (value.originalUrl === undefined || typeof value.originalUrl === "string")
        && (value.voice === undefined || typeof value.voice === "string")
        && (value.spotify === undefined || isSpotifyState(value.spotify));
}

function isImportRun(run: unknown): boolean {
    return isRecord(run) && typeof run.id === "string"
        && typeof run.kind === "string" && ["startup", "scheduled", "manual", "retry", "reimport"].includes(run.kind)
        && typeof run.status === "string" && ["completed", "partial", "failed"].includes(run.status)
        && typeof run.startedAt === "string" && typeof run.finishedAt === "string"
        && (run.problem === undefined || typeof run.problem === "string")
        && [run.found, run.imported, run.failed].every(n => typeof n === "number" && Number.isSafeInteger(n) && n >= 0)
        && Array.isArray(run.issues) && run.issues.every(issue => isRecord(issue)
            && typeof issue.bookmarkId === "string" && typeof issue.title === "string"
            && (issue.originalUrl === undefined || typeof issue.originalUrl === "string")
            && typeof issue.stage === "string"
            && ["fetch", "parse", "translate", "narrate", "save", "spotify", "approval"].includes(issue.stage));
}

function isAppState(value: unknown): value is AppState {
    return isRecord(value) && isRecord(value.processedBookmarks)
        && (value.lastRun === null || typeof value.lastRun === "string")
        && (value.importHistory === undefined ||
            (Array.isArray(value.importHistory) && value.importHistory.every(isImportRun)))
        && (value.deletedBookmarks === undefined ||
            (Array.isArray(value.deletedBookmarks) && value.deletedBookmarks.every(ep =>
                isBookmark(ep) && typeof ep.deletedAt === "string")))
        && Object.entries(value.processedBookmarks).every(([id, episode]) =>
            isBookmark(episode) && episode.bookmarkId === id
            && typeof episode.filename === "string" && Number.isFinite(episode.duration)
            && typeof episode.pubDate === "string");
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

    getExcludedIds(): Set<string> {
        const state = this.load();
        return new Set([...Object.keys(state.processedBookmarks), ...(state.deletedBookmarks ?? []).map(ep => ep.bookmarkId)]);
    }

    addProcessed(bookmark: ProcessedBookmark, restoreDeletedAt?: string): void {
        this.mutate(state => {
            const deleted = state.deletedBookmarks?.find(ep => ep.bookmarkId === bookmark.bookmarkId);
            if (deleted?.deletedAt !== restoreDeletedAt) throw new Error("Deletion changed during import");
            if (deleted) state.deletedBookmarks = state.deletedBookmarks!.filter(ep => ep !== deleted);
            state.processedBookmarks[bookmark.bookmarkId] = bookmark;
        });
    }

    replaceAudio(id: string, previousFilename: string, audio: Pick<ProcessedBookmark, "filename" | "duration" | "voice">): boolean {
        return this.mutate(state => {
            const episode = state.processedBookmarks[id];
            if (!episode || episode.filename !== previousFilename) return null;
            Object.assign(episode, audio);
            return true;
        }) === true;
    }

    getDeletedBookmarks(): DeletedBookmark[] {
        return this.load().deletedBookmarks ?? [];
    }

    getImportHistory(): ImportRun[] {
        return this.load().importHistory ?? [];
    }

    getImportStatus() {
        const { processedBookmarks, lastRun, importHistory } = this.load();
        return {
            episodeCount: Object.keys(processedBookmarks).length,
            lastRun,
            lastImportId: importHistory?.[0]?.id,
        };
    }

    recordImport(run: ImportRun): void {
        this.mutate(state => {
            state.importHistory = [run, ...(state.importHistory ?? [])].slice(0, HISTORY_LIMIT);
            if (run.status === "completed") state.lastRun = run.finishedAt;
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
            const { title, source, originalUrl, spotify } = episode;
            (state.deletedBookmarks ??= []).unshift({
                bookmarkId, title, source, originalUrl, spotify, deletedAt: new Date().toISOString(),
            });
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
