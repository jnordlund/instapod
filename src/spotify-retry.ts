import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import type { AppConfig, ProcessedBookmark } from "./types.js";
import type { StateManager } from "./state.js";
import { checkSpotifyEpisodeStatus, resolveSpotifyCliPath } from "./spotify.js";
import { uploadSavedEpisode, type SpotifyApproval } from "./spotify-capacity.js";
import { enqueueWork } from "./work-queue.js";
import { addLog } from "./logs.js";

export interface SpotifyRetryJob {
    status: "queued" | "running";
    mode: "upload" | "status";
}

export class SpotifyRetryError extends Error {
    constructor(public readonly statusCode: number, message: string) { super(message); }
}

export function spotifyRetryIssue(config: AppConfig): string | undefined {
    if (!config.spotify_upload?.enabled) return "Enable Spotify uploads in Configuration before retrying.";
    if (!config.spotify_upload.cli_path?.trim()) return "Set the Spotify CLI path in Configuration before retrying.";
    const cliPath = resolveSpotifyCliPath(config);
    if ((cliPath.includes("/") || cliPath.includes("\\")) && !existsSync(cliPath)) {
        return "Install the Spotify CLI in Setup or correct its path in Configuration before retrying.";
    }
    return undefined;
}

export class SpotifyRetryManager {
    private readonly jobs = new Map<string, SpotifyRetryJob>();

    constructor(private readonly getConfig: () => AppConfig, private readonly state: StateManager,
        private readonly onFinished?: () => void) {}

    getJob(id: string): SpotifyRetryJob | undefined { return this.jobs.get(id); }

    request(id: string, confirmed: boolean, approval?: SpotifyApproval): SpotifyRetryJob {
        if (this.jobs.has(id)) throw new SpotifyRetryError(409, "A Spotify retry is already queued or running for this episode.");
        const episode = this.state.getProcessedBookmarks().find(ep => ep.bookmarkId === id);
        if (!episode) throw new SpotifyRetryError(404, "Episode not found");
        if (!episode.spotify?.error && !episode.spotify?.awaitingApproval) throw new SpotifyRetryError(409, "Only failed Spotify attempts or pending uploads can be retried.");
        const mode = episode.spotify.episodeId || episode.spotify.episodeUri ? "status" : "upload";
        this.validate(this.getConfig(), episode, mode);
        if (episode.spotify.awaitingApproval) {
            if (!approval || typeof approval.showId !== "string" || typeof approval.episodeId !== "string"
                || approval.showId !== episode.spotify.showId) {
                throw new SpotifyRetryError(409, "Review the Spotify deletion before uploading.");
            }
        } else if (approval) {
            throw new SpotifyRetryError(409, "This upload is not awaiting approval.");
        } else if (mode === "upload" && !confirmed) {
            throw new SpotifyRetryError(409, "The previous upload may have succeeded. Retrying could create a duplicate Spotify episode. Continue?");
        }
        const job: SpotifyRetryJob = { status: "queued", mode };
        this.jobs.set(id, job);
        void enqueueWork(async () => {
            job.status = "running";
            try {
                // Configuration and disk state may have changed while waiting for the pipeline.
                if (this.state.recoveryReason()) return;
                const config = this.getConfig();
                const current = this.state.getProcessedBookmarks().find(ep => ep.bookmarkId === id);
                if (!current) throw new Error("Episode not found");
                if (current.spotify?.removedAt || current.spotify?.uploading) return;
                // State can change while queued. A previous attempt may now have an ID.
                if (mode === "upload" && (current.spotify?.episodeId || current.spotify?.episodeUri
                    || !!approval !== !!current.spotify?.awaitingApproval || (!approval && !current.spotify?.error))) return;
                if (mode === "status" && !(current.spotify?.episodeId || current.spotify?.episodeUri)) return;
                this.validate(config, current, mode);
                if (mode === "upload") this.state.updateSpotify(id, { uploading: true });
                // Review metadata belongs to the previous attempt only.
                const { errorId, errorHandledAt, ...previous } = current.spotify!;
                const spotify = mode === "status"
                    ? await checkSpotifyEpisodeStatus(config, previous)
                    : await uploadSavedEpisode(config, this.state, id, {
                        filePath: this.audioPath(config, current), title: current.title, source: current.source,
                    }, approval);
                if (mode === "status") this.state.updateSpotify(id, spotify);
                const outcome = spotify.awaitingApproval ? "waiting for approval in Episodes" : spotify.error || "completed";
                addLog(spotify.error ? "error" : "info", `Spotify ${mode} retry for ${id}: ${outcome}`, "spotify");
            } catch (err) {
                const message = err instanceof Error ? err.message : String(err);
                const current = this.state.getProcessedBookmarks().find(ep => ep.bookmarkId === id);
                if (current) {
                    const { uploading, ...previous } = current.spotify ?? {};
                    this.state.updateSpotify(id, { ...previous, error: message });
                }
                addLog("error", `Spotify ${mode} retry for ${id}: ${message}`, "spotify");
            } finally {
                this.jobs.delete(id);
                this.onFinished?.();
            }
        }).catch(err => {
            this.jobs.delete(id);
            addLog("error", `Could not save Spotify retry for ${id}: ${String(err)}`, "spotify");
        });
        return job;
    }

    private audioPath(config: AppConfig, episode: ProcessedBookmark): string {
        const directory = resolve(config.data_dir, "audio");
        const path = resolve(join(directory, episode.filename));
        if (!path.startsWith(directory + "/")) throw new SpotifyRetryError(400, "Invalid audio filename");
        return path;
    }

    private validate(config: AppConfig, episode: ProcessedBookmark, mode: SpotifyRetryJob["mode"]): void {
        const issue = spotifyRetryIssue(config);
        if (issue) throw new SpotifyRetryError(400, issue);
        if (mode === "upload" && !existsSync(this.audioPath(config, episode))) {
            throw new SpotifyRetryError(400, "The saved audio file is missing. Restore it before retrying the Spotify upload.");
        }
    }
}
