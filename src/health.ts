import { createRequire } from "node:module";
import { inspectStorage, type StorageReport } from "./health-storage.js";
import { getRunnableConfigIssues } from "./onboarding.js";
import { providerNames } from "./provider-calls.js";
import type { ImportRunner } from "./scheduler.js";
import { spotifyReviewId, type StateManager } from "./state.js";
import type { AppConfig, AppState, HealthHistory } from "./types.js";
import { workCounts } from "./work-queue.js";

const { version } = createRequire(import.meta.url)("../package.json");
const lowSpace = 256 * 1024 * 1024;
type Status = "ok" | "degraded" | "unhealthy";

function utc(value?: string | null): string | null {
    if (!value || !Number.isFinite(Date.parse(value))) return null;
    return new Date(value).toISOString();
}

function summarizeLibrary(state?: AppState) {
    const episodes = Object.values(state?.processedBookmarks ?? {});
    const history: HealthHistory = state?.health ?? {};
    const filenames = new Set(episodes.map(ep => ep.filename));
    const excluded = new Set(state?.deletedBookmarks?.map(ep => ep.bookmarkId));
    let waiting = 0, paused = 0;
    for (const failure of Object.values(state?.articleFailures ?? {})) {
        if (excluded.has(failure.bookmarkId) || state?.processedBookmarks[failure.bookmarkId]) continue;
        if (failure.nextRetryAt === null) paused++;
        else waiting++;
    }

    // Legacy libraries have publication dates but no reliable automatic check timestamp.
    let lastEpisodeCreated = utc(history.lastEpisodeCreated);
    if (!lastEpisodeCreated) {
        for (const episode of episodes) {
            const published = utc(episode.pubDate);
            if (published && (!lastEpisodeCreated || published > lastEpisodeCreated)) lastEpisodeCreated = published;
        }
    }
    const spotifyErrors = episodes.filter(spotifyReviewId).length;
    return {
        filenames, history, waiting, paused, lastEpisodeCreated, spotifyErrors,
        suspended: new Set(state?.providerPauses?.map(item => item.service)),
        episodeCount: episodes.length, lastRun: utc(state?.lastRun), missingIndex: !state,
    };
}

function configurationProblems(config: AppConfig) {
    const issues = getRunnableConfigIssues(config);
    if (!issues.length) return [];
    // Only expose known section names, never configuration values or free-form errors.
    const sections = ["instapaper", "translation", "tts", "schedule", "spotify_upload", "server", "feed", "feed_access"];
    const problems = sections.filter(section => issues.some(issue => issue.includes(section + ".")));
    return problems.length ? problems : ["configuration"];
}

export class HealthMonitor {
    private library = summarizeLibrary();
    private recoveryRequired = false;
    private disk: StorageReport | null = null;
    private refreshedAt: string | null = null;
    private checking?: Promise<void>;
    private cpu = process.cpuUsage();
    private sampledAt = performance.now();
    private cpuPercent: number | null = null;
    private problems: string[] = [];
    private spotifyEnabled = false;
    private translationEnabled = false;
    private ttsService: "edge-tts" | "openai" = "edge-tts";
    private readonly dataDir: string;
    onStorageChange?: () => void;

    constructor(config: AppConfig, private readonly state: StateManager, private readonly imports: ImportRunner,
        private readonly inspect = inspectStorage) {
        this.dataDir = config.data_dir;
        this.configure(config);
        this.readState();
    }

    configure(config: AppConfig) {
        this.problems = configurationProblems(config);
        this.spotifyEnabled = !!config.spotify_upload?.enabled;
        this.translationEnabled = !!config.translation.api_key;
        this.ttsService = config.tts.provider ?? "edge-tts";
    }

    private readState() {
        try {
            const loaded = this.state.readLibrary();
            this.library = summarizeLibrary(loaded);
            this.recoveryRequired = !!this.state.recoveryReason(loaded);
        } catch {
            // Retain the last good counts. Never return state errors or paths to the client.
            this.recoveryRequired = true;
        }
    }

    get spotifyFailure() {
        const observation = this.library.history.providers?.spotify;
        return observation?.failed ? observation : undefined;
    }

    // A Spotify update changes the library index but never the local audio.
    spotifyChanged() {
        const previous = this.storageBlocked;
        this.readState();
        if (previous !== this.storageBlocked) this.onStorageChange?.();
    }

    get recoveryMode() {
        return this.recoveryRequired || (this.library.missingIndex && !!this.disk?.unreferenced);
    }

    get storageBlocked() {
        return this.recoveryMode || (this.refreshedAt !== null && !this.disk?.writable);
    }

    refresh(): Promise<void> {
        return this.checking ??= this.collect().finally(() => { this.checking = undefined; });
    }

    // A worker can finish while a previous scan still refers to the old library.
    async libraryChanged() {
        if (this.checking) await this.checking;
        await this.refresh();
    }

    private async collect() {
        const previous = this.storageBlocked;
        this.readState();
        try {
            this.disk = await this.inspect(this.dataDir, this.library.filenames);
        } catch {
            this.disk = null;
        }
        const now = performance.now();
        const delta = process.cpuUsage(this.cpu);
        if (now > this.sampledAt) this.cpuPercent = Math.round((delta.user + delta.system) / (now - this.sampledAt) / 10);
        this.cpu = process.cpuUsage();
        this.sampledAt = now;
        this.refreshedAt = new Date().toISOString();
        if (previous !== this.storageBlocked) this.onStorageChange?.();
    }

    // No disk access, cron parsing or external calls on either request path.
    snapshot(includeAudio = false) {
        const { episodeCount, lastRun, history, lastEpisodeCreated, waiting, paused, spotifyErrors } = this.library;
        const { enabled, nextRun, missed } = this.imports.schedule;
        const providers = providerNames.map(name => {
            const active = name === "spotify" ? this.spotifyEnabled : name !== "openai" || this.translationEnabled;
            const observation = history.providers?.[name];
            const suspended = name !== "spotify" && this.library.suspended.has(
                name === "openai" ? "translation" : name === "tts" ? this.ttsService : name);
            return {
                name, lastSuccess: utc(observation?.lastSuccess),
                status: !active ? "disabled" : suspended || observation?.failed ? "error" : observation ? "ok" : "unknown",
            };
        });
        const backup = {
            lastSuccess: utc(history.backup?.lastSuccess),
            status: !history.backup ? "unknown" : history.backup.failed ? "error" : "ok",
        };
        const { recoveryMode, disk } = this;
        const lowDisk = disk?.freeBytes != null && disk.freeBytes < lowSpace;
        const storageStatus: Status = this.storageBlocked ? "unhealthy"
            : !disk || lowDisk || disk.missing || disk.empty || disk.unreferenced || disk.truncated ? "degraded" : "ok";

        const outcome = history.automaticOutcome;
        const pending = waiting + paused;
        const blocked = outcome === "blocked" || (outcome === "failed" && pending > 0);
        const providerError = providers.some(provider => provider.status === "error");
        const importStatus: Status = this.storageBlocked || this.problems.length || blocked ? "unhealthy"
            : missed || pending || providerError || (this.spotifyEnabled && spotifyErrors) ? "degraded" : "ok";
        const status: Status = storageStatus === "unhealthy" || importStatus === "unhealthy" ? "unhealthy"
            : storageStatus === "degraded" || importStatus === "degraded" || backup.status === "error" ? "degraded" : "ok";
        const summary = {
            status, version, uptimeSeconds: Math.floor(process.uptime()), episodeCount, lastRun,
            imports: {
                status: importStatus, lastSuccessfulCheck: utc(history.lastSuccessfulCheck), lastEpisodeCreated,
                consecutiveFailures: history.consecutiveFailures ?? 0, waiting, paused,
            },
            scheduler: { enabled, nextRun },
            storage: { status: storageStatus },
        };
        return {
            summary,
            diagnostics: {
                refreshedAt: this.refreshedAt, providers, backup, missed, recoveryMode, lastAutomaticOutcome: outcome ?? null,
                configurationProblems: this.problems, spotifyErrors: this.spotifyEnabled ? spotifyErrors : 0,
                disk: disk && { ...disk, unreferencedFiles: includeAudio ? disk.unreferencedFiles : undefined },
                lowDisk, jobs: workCounts(),
                process: { cpuPercent: this.cpuPercent, memoryBytes: process.memoryUsage.rss() },
            },
        };
    }
}
