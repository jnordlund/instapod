import { createHash, randomUUID } from "node:crypto";
import { existsSync, readdirSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { services, validPause, type ProviderPause, type Service } from "./provider.js";
import { withStateLock } from "./state-lock.js";
import { providerNames, type Observations } from "./provider-calls.js";
import type { AppState, ArticleFailure, DeletedBookmark, ImportIssue, ImportRun, ProcessedBookmark, SpotifyUploadState } from "./types.js";

const HISTORY_LIMIT = 25;
const RETRY_DELAYS_MS = [60 * 60_000, 6 * 60 * 60_000];

export function isArticleFailure(issue: ImportIssue): boolean {
    return issue.stage !== "spotify" && issue.stage !== "approval";
}

export function isRetryable(issue: ImportIssue, blocked: Set<string>): boolean {
    return isArticleFailure(issue) && !blocked.has(issue.bookmarkId);
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Older libraries have no per-attempt ID. Derive a stable key without writing on read.
export function spotifyReviewId({ bookmarkId, spotify }: ProcessedBookmark): string | undefined {
    if (!spotify?.error || spotify.removedAt || spotify.errorHandledAt || spotify.uploading) return;
    return spotify.errorId ?? createHash("sha256").update(JSON.stringify([bookmarkId, spotify])).digest("hex");
}

function isSpotifyState(value: unknown): boolean {
    return isRecord(value)
        && (value.uploading === undefined || typeof value.uploading === "boolean")
        && (value.awaitingApproval === undefined || typeof value.awaitingApproval === "boolean")
        && (value.errorHandledAt === undefined || (typeof value.errorHandledAt === "string"
            && Number.isFinite(Date.parse(value.errorHandledAt))))
        && ["uploadedAt", "episodeId", "episodeUri", "showId", "readyStatus", "removedAt", "error", "errorId"]
            .every(key => value[key] === undefined || typeof value[key] === "string");
}

function isBookmark(value: unknown): value is Record<string, unknown> {
    return isRecord(value) && typeof value.bookmarkId === "string"
        && typeof value.title === "string" && typeof value.source === "string"
        && (value.originalUrl === undefined || typeof value.originalUrl === "string")
        && (value.voice === undefined || typeof value.voice === "string")
        && (value.spotify === undefined || isSpotifyState(value.spotify));
}

function isImportIssue(issue: unknown): issue is ImportIssue {
    return isRecord(issue) && typeof issue.bookmarkId === "string" && typeof issue.title === "string"
        && (issue.originalUrl === undefined || typeof issue.originalUrl === "string")
        && typeof issue.stage === "string"
        && ["fetch", "parse", "translate", "narrate", "save", "spotify", "approval"].includes(issue.stage);
}

function isFailureRecord(id: string, value: unknown): boolean {
    if (!isRecord(value) || !isImportIssue(value) || !isArticleFailure(value) || value.bookmarkId !== id) return false;
    const { attempts, nextRetryAt } = value;
    return typeof attempts === "number" && Number.isSafeInteger(attempts) && attempts > 0
        && (attempts > RETRY_DELAYS_MS.length
            ? nextRetryAt === null
            : typeof nextRetryAt === "string" && Number.isFinite(Date.parse(nextRetryAt)));
}

function isImportRun(run: unknown): boolean {
    return isRecord(run) && typeof run.id === "string"
        && typeof run.kind === "string" && ["startup", "scheduled", "manual", "retry", "reimport"].includes(run.kind)
        && typeof run.status === "string" && ["completed", "partial", "failed"].includes(run.status)
        && typeof run.startedAt === "string" && typeof run.finishedAt === "string"
        && (run.problem === undefined || typeof run.problem === "string")
        && [run.found, run.imported, run.failed, run.waiting ?? 0, run.paused ?? 0, run.deferred ?? 0]
            .every(n => typeof n === "number" && Number.isSafeInteger(n) && n >= 0)
        && (run.providerDeferred === undefined || (isRecord(run.providerDeferred) &&
            Object.entries(run.providerDeferred).every(([service, count]) => services.some(s => s === service)
                && typeof count === "number" && Number.isSafeInteger(count) && count >= 0)))
        && Array.isArray(run.issues) && run.issues.every(isImportIssue);
}

function isObservation(value: unknown): boolean {
    return isRecord(value) && typeof value.failed === "boolean"
        && (value.failureId === undefined || typeof value.failureId === "string")
        && (value.lastSuccess === undefined || typeof value.lastSuccess === "string");
}

function isHealthHistory(value: unknown): boolean {
    return isRecord(value)
        && (value.lastSuccessfulCheck === undefined || typeof value.lastSuccessfulCheck === "string")
        && (value.lastEpisodeCreated === undefined || typeof value.lastEpisodeCreated === "string")
        && (value.consecutiveFailures === undefined || (typeof value.consecutiveFailures === "number"
            && Number.isSafeInteger(value.consecutiveFailures) && value.consecutiveFailures >= 0))
        && (value.automaticOutcome === undefined || (typeof value.automaticOutcome === "string"
            && ["blocked", "empty", "created", "held", "partial", "failed"].includes(value.automaticOutcome)))
        && (value.backup === undefined || isObservation(value.backup))
        && (value.providers === undefined || (isRecord(value.providers) && Object.values(value.providers).every(isObservation)));
}

function mergeObservations(state: AppState, calls: Observations): void {
    const providers = (state.health ??= {}).providers ??= {};
    for (const name of providerNames) {
        const call = calls[name];
        if (!call) continue;
        const next = { ...providers[name], ...call };
        if (name === "spotify") next.failureId = call.failed ? randomUUID() : undefined;
        providers[name] = next;
    }
}

export function isAppState(value: unknown): value is AppState {
    return isRecord(value) && isRecord(value.processedBookmarks)
        && (value.health === undefined || isHealthHistory(value.health))
        && (value.lastRun === null || typeof value.lastRun === "string")
        && (value.importHistory === undefined ||
            (Array.isArray(value.importHistory) && value.importHistory.every(isImportRun)))
        && (value.providerPauses === undefined || (Array.isArray(value.providerPauses) && value.providerPauses.every(validPause)))
        && (value.articleFailures === undefined ||
            (isRecord(value.articleFailures) && Object.entries(value.articleFailures).every(([id, entry]) => isFailureRecord(id, entry))))
        && (value.deletedBookmarks === undefined ||
            (Array.isArray(value.deletedBookmarks) && value.deletedBookmarks.every(ep =>
                isBookmark(ep) && typeof ep.deletedAt === "string")))
        && Object.entries(value.processedBookmarks).every(([id, episode]) =>
            isBookmark(episode) && episode.bookmarkId === id
            && (episode.legacyFilename === undefined || typeof episode.legacyFilename === "string")
            && typeof episode.filename === "string" && Number.isFinite(episode.duration)
            && typeof episode.pubDate === "string");
}

/** Salvage individual records for playback and duplicate prevention only.
 * Never accept a damaged index for writes or as the source of a backup. */
export function readableRecords(data: Buffer): Pick<AppState, "processedBookmarks" | "deletedBookmarks"> {
    const processedBookmarks: AppState["processedBookmarks"] = Object.create(null);
    const deletedBookmarks: DeletedBookmark[] = [];
    let raw;
    try { raw = JSON.parse(data.toString("utf8")); }
    catch { return { processedBookmarks, deletedBookmarks }; }
    if (isRecord(raw?.processedBookmarks)) {
        for (const [id, ep] of Object.entries(raw.processedBookmarks)) {
            const entry = { processedBookmarks: { [id]: ep }, lastRun: null };
            if (isAppState(entry)) processedBookmarks[id] = entry.processedBookmarks[id];
        }
    }
    if (Array.isArray(raw?.deletedBookmarks)) {
        for (const ep of raw.deletedBookmarks) {
            if (isAppState({ processedBookmarks: {}, lastRun: null, deletedBookmarks: [ep] })) deletedBookmarks.push(ep);
        }
    }
    return { processedBookmarks, deletedBookmarks };
}

function newestFirst(index: AppState["processedBookmarks"]): ProcessedBookmark[] {
    return Object.values(index).sort((a, b) => Date.parse(b.pubDate) - Date.parse(a.pubDate));
}

export class StateManager {
    private readonly filePath: string;

    constructor(readonly dataDir: string) {
        mkdirSync(dataDir, { recursive: true });
        this.filePath = join(dataDir, "state.json");
    }

    get journalPath() { return join(this.dataDir, ".recovery.json"); }

    recoveryReason(library?: AppState): "missing" | "unreadable" | "restoring" | "review" | null {
        try {
            if (existsSync(this.journalPath)) {
                return JSON.parse(readFileSync(this.journalPath, "utf8")).phase === "review" ? "review" : "restoring";
            }
            if (!library && !this.readLibrary()) {
                const audio = join(this.dataDir, "audio");
                // A replacement host may have only a mounted backup. Hold its
                // first startup import until the administrator has restored it.
                const backups = process.env.INSTAPOD_BACKUP_DIR || join(this.dataDir, "backups");
                if (existsSync(join(this.dataDir, ".library-initialized")) ||
                    (existsSync(audio) && readdirSync(audio).some(name => /\.mp3$/i.test(name))) ||
                    (existsSync(backups) && readdirSync(backups, { withFileTypes: true }).some(entry =>
                        entry.isDirectory() && existsSync(join(backups, entry.name, "manifest.json"))))) return "missing";
            }
            return null;
        } catch { return "unreadable"; }
    }

    assertOperational(): void {
        if (this.recoveryReason()) throw new Error("Library recovery required. Open admin before importing.");
    }

    beginImport(): void {
        this.assertOperational();
        // Publish an empty index before creating the first MP3. This distinguishes
        // a genuinely empty library from loss of a previously populated index.
        if (!existsSync(this.filePath)) this.mutate(() => true);
        const marker = join(this.dataDir, ".library-initialized");
        if (!existsSync(marker)) writeFileSync(marker, "", { mode: 0o600 });
    }

    private load(): AppState {
        const library = this.readLibrary();
        if (library) return library;
        if (existsSync(join(this.dataDir, ".library-initialized"))) throw new Error("Missing state.json");
        return { processedBookmarks: Object.create(null), lastRun: null };
    }

    /** Diagnostics must distinguish a missing index from a valid, empty one. */
    readLibrary(): AppState | undefined {
        let data: Buffer;
        try {
            data = readFileSync(this.filePath);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
            return undefined;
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
        if (state.articleFailures) Object.setPrototypeOf(state.articleFailures, null);
        return state;
    }

    /** Always read under the writer lock. A null result means no change. */
    private mutate<T>(change: (state: AppState) => T): T {
        return withStateLock(this.filePath, tempFile => {
            if (existsSync(this.journalPath)) throw new Error("Library recovery required");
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

    getProviderPauses(): ProviderPause[] {
        return this.load().providerPauses ?? [];
    }

    setProviderPause(service: Service, pause?: ProviderPause): void {
        this.mutate(state => {
            state.providerPauses = (state.providerPauses ?? []).filter(p => p.service !== service);
            if (pause) state.providerPauses.push(pause);
        });
    }

    getImportSnapshot() {
        const { processedBookmarks, deletedBookmarks = [], importHistory = [], articleFailures } = this.load();
        const excluded = new Set([...Object.keys(processedBookmarks), ...deletedBookmarks.map(ep => ep.bookmarkId)]);
        const failures = new Map(Object.entries(articleFailures ?? {}).filter(([id]) => !excluded.has(id)));
        return { excluded, failures, runs: importHistory, deleted: deletedBookmarks };
    }

    // Persist each failure before starting another article. History can expire independently.
    recordArticleFailure(issue: ImportIssue): void {
        if (!isArticleFailure(issue)) return;
        this.mutate(state => {
            const id = issue.bookmarkId;
            if (state.processedBookmarks[id] || state.deletedBookmarks?.some(ep => ep.bookmarkId === id)) return null;
            const failures: Record<string, ArticleFailure> = state.articleFailures ??= Object.create(null);
            const attempts = (failures[id]?.attempts ?? 0) + 1;
            const delay = RETRY_DELAYS_MS[attempts - 1];
            failures[id] = {
                ...issue, attempts,
                nextRetryAt: delay === undefined ? null : new Date(Date.now() + delay).toISOString(),
            };
        });
    }

    addProcessed(bookmark: ProcessedBookmark, restoreDeletedAt?: string): void {
        this.mutate(state => {
            const deleted = state.deletedBookmarks?.find(ep => ep.bookmarkId === bookmark.bookmarkId);
            if (deleted?.deletedAt !== restoreDeletedAt) throw new Error("Deletion changed during import");
            if (deleted) state.deletedBookmarks = state.deletedBookmarks!.filter(ep => ep !== deleted);
            state.processedBookmarks[bookmark.bookmarkId] = bookmark;
            (state.health ??= {}).lastEpisodeCreated = bookmark.pubDate;
            delete state.articleFailures?.[bookmark.bookmarkId];
        });
    }

    replaceAudio(id: string, previousFilename: string, audio: Pick<ProcessedBookmark, "filename" | "duration" | "voice">): boolean {
        return this.mutate(state => {
            const episode = state.processedBookmarks[id];
            if (!episode || episode.filename !== previousFilename) return null;
            episode.legacyFilename ??= previousFilename;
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
        const { processedBookmarks, lastRun, importHistory, health, deletedBookmarks } = this.load();
        const episodeCount = Object.keys(processedBookmarks).length;
        return {
            episodeCount,
            lastRun,
            lastImportId: importHistory?.[0]?.id,
            createdEpisode: Boolean(health?.lastEpisodeCreated || deletedBookmarks?.length || episodeCount),
        };
    }

    recordAutomaticCheck(): void {
        this.mutate(state => {
            (state.health ??= {}).lastSuccessfulCheck = new Date().toISOString();
        });
    }

    recordProviderCalls(calls: Observations): void {
        this.mutate(state => mergeObservations(state, calls));
    }

    recordSpotifyRecovery(failureId: string | undefined): void {
        this.mutate(state => {
            // Compare under the writer lock. Legacy failures have no ID, new attempts always do.
            const current = state.health?.providers?.spotify;
            if (!current?.failed || current.failureId !== failureId) return null;
            mergeObservations(state, { spotify: { failed: false, lastSuccess: new Date().toISOString() } });
        });
    }

    recordImport(run: ImportRun, calls: Observations = {}): void {
        this.mutate(state => {
            state.importHistory = [run, ...(state.importHistory ?? [])].slice(0, HISTORY_LIMIT);
            mergeObservations(state, calls);
            const held = !run.found && !!(run.waiting || run.paused) && !run.problem;
            if (run.status === "completed" && !held) state.lastRun = run.finishedAt;
            if (run.kind === "startup" || run.kind === "scheduled") {
                const history = state.health!;
                history.automaticOutcome = run.problem ? "blocked" : held ? "held" : run.status === "completed"
                    ? (run.imported ? "created" : "empty") : run.status;
                if (!held) history.consecutiveFailures = run.status === "completed"
                    ? 0 : (history.consecutiveFailures ?? 0) + 1;
            }
        });
    }

    // Called only at a work queue boundary, when no upload can still be active.
    recoverInterruptedUploads(): void {
        this.mutate(state => {
            let changed = false;
            for (const episode of Object.values(state.processedBookmarks)) {
                if (!episode.spotify?.uploading) continue;
                const { uploading, errorHandledAt, ...previous } = episode.spotify;
                episode.spotify = { ...previous, errorId: randomUUID(), error: "Spotify upload interrupted. Check the show before retrying." };
                changed = true;
            }
            return changed ? true : null;
        });
    }

    /** Read-only access to individually valid entries if another section is damaged. */
    private readableIndex(): AppState["processedBookmarks"] {
        try { return this.load().processedBookmarks; }
        catch {
            try { return readableRecords(readFileSync(this.filePath)).processedBookmarks; }
            catch { return Object.create(null); }
        }
    }

    readableEpisodes(): ProcessedBookmark[] {
        return newestFirst(this.readableIndex());
    }

    resolveAudio(id?: string, filename?: string): string | undefined {
        const index = this.readableIndex();
        if (id !== undefined) return index[id]?.filename;
        if (!filename) return;
        const episodes = Object.values(index);
        return (episodes.find(ep => ep.filename === filename)
            ?? episodes.find(ep => ep.legacyFilename === filename))?.filename;
    }

    getProcessedBookmarks(): ProcessedBookmark[] {
        return newestFirst(this.load().processedBookmarks);
    }

    getLastRun(): string | null {
        return this.load().lastRun;
    }

    handleSpotifyError(bookmarkId: string, reviewId: string): boolean {
        return this.mutate(state => {
            const episode = state.processedBookmarks[bookmarkId];
            if (!episode?.spotify || !reviewId || spotifyReviewId(episode) !== reviewId) return null;
            // A review is not a successful provider call. Preserve the error and service observation.
            episode.spotify.errorHandledAt = new Date().toISOString();
            return true;
        }) === true;
    }

    /** Update Spotify alone, preserving episode identity and the last pipeline run. */
    updateSpotify(bookmarkId: string, spotify: SpotifyUploadState): void {
        this.mutate(state => {
            const episode = state.processedBookmarks[bookmarkId];
            if (!episode) throw new Error("Episode not found");
            // Status retries may spread the previous state, even for an identical new failure.
            const { errorId, errorHandledAt, ...result } = spotify;
            episode.spotify = result.error ? { ...result, errorId: randomUUID() } : result;
            if (!spotify.uploading && !spotify.removedAt) {
                mergeObservations(state, { spotify: spotify.error
                    ? { failed: true } : { failed: false, lastSuccess: new Date().toISOString() } });
            }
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
