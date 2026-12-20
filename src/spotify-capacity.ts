import { setTimeout as delay } from "node:timers/promises";
import {
    checkSpotifyEpisodeStatus, checkSpotifyUploadFiles, deleteSpotifyEpisode, listSpotifyEpisodes, resolveSpotifyShowId,
    uploadEpisodeToSpotify, type SpotifyEpisode,
} from "./spotify.js";
import type { StateManager } from "./state.js";
import type { AppConfig, SpotifyUploadState } from "./types.js";

export interface SpotifyApproval {
    showId: string;
    episodeId: string;
}

/** Call only after persisting the episode with uploading=true. Never replay a remote write. */
export async function uploadSavedEpisode(
    config: AppConfig, state: StateManager, id: string,
    input: Parameters<typeof uploadEpisodeToSpotify>[1], approval?: SpotifyApproval,
): Promise<SpotifyUploadState> {
    const wait = config.spotify_upload?.wait_for_ready;
    const immediate = wait
        ? { ...config, spotify_upload: { ...config.spotify_upload!, wait_for_ready: false } }
        : config;
    let result: SpotifyUploadState | undefined;
    try {
        result = await uploadWithSpotifyCapacity(immediate, state, input, approval);
        if (wait && (result.episodeId || result.episodeUri)) {
            // A crash during the long readiness check must leave only a status retry.
            state.updateSpotify(id, { ...result, uploading: true });
            result = await checkSpotifyEpisodeStatus(config, result);
        }
        state.updateSpotify(id, result);
    } catch (error) {
        // Keep any ID already obtained, including when the final state write failed.
        result = { ...result, error: error instanceof Error ? error.message : String(error) };
        state.updateSpotify(id, result);
    }
    return result;
}

interface SpotifyCapacity {
    showId?: string;
    count: number;
    limit: number;
    oldest?: SpotifyEpisode & { bookmarkId: string };
    issue?: string;
}

export async function getSpotifyCapacity(config: AppConfig, state: StateManager): Promise<SpotifyCapacity> {
    const limit = config.spotify_upload?.episode_limit ?? 60;
    const showId = await resolveSpotifyShowId(config);
    if (!showId) return { count: 0, limit };
    const episodes = await listSpotifyEpisodes(config, showId);
    const capacity: SpotifyCapacity = { showId, count: episodes.length, limit };
    if (episodes.length < limit) return capacity;
    if (episodes.length > limit) {
        return { ...capacity, issue: "More episodes than expected. Check the episode limit in Spotify Upload." };
    }

    // A remote URI match also identifies older uploads for which the CLI never returned a show ID.
    const remoteIds = new Set(episodes.map(ep => ep.id));
    const local = new Map<string, string>();
    for (const { bookmarkId, spotify } of state.getProcessedBookmarks()) {
        if (!spotify) continue;
        if (spotify.showId && spotify.showId.replace(/^spotify:show:/, "") !== showId) continue;
        const id = (spotify.episodeUri || spotify.episodeId)?.replace(/^spotify:episode:/, "");
        if (!id || !remoteIds.has(id)) continue;
        if (spotify.removedAt) {
            return { ...capacity, issue: "Spotify is still processing a previous deletion. Try again later." };
        }
        local.set(id, bookmarkId);
    }
    const owned = episodes.filter(ep => local.has(ep.id));
    if (!owned.length) return { ...capacity, issue: "No Instapod uploads could be identified in this show." };
    if (owned.some(ep => !Number.isFinite(Date.parse(ep.createdAt)))) {
        return { ...capacity, issue: "Spotify did not provide enough dates to identify the oldest upload." };
    }
    const oldest = owned.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))[0];
    capacity.oldest = { ...oldest, bookmarkId: local.get(oldest.id)! };
    return capacity;
}

/** Called inside the upload queue. A review authorizes one specific episode, never the next in line. */
export async function uploadWithSpotifyCapacity(
    config: AppConfig,
    state: StateManager,
    input: Parameters<typeof uploadEpisodeToSpotify>[1],
    approval?: SpotifyApproval,
): Promise<SpotifyUploadState> {
    state.assertOperational();
    const upload = (target: AppConfig) => {
        state.assertOperational();
        return uploadEpisodeToSpotify(target, input);
    };
    const spotify = config.spotify_upload;
    if (!spotify?.enabled) throw new Error("Spotify uploads are disabled.");
    let capacity: SpotifyCapacity;
    try {
        capacity = await getSpotifyCapacity(config, state);
    } catch (err) {
        // Keep ordinary uploads working with older CLIs. Never infer a full show from a CLI error.
        if (approval) throw err;
        console.warn("[spotify] Capacity unavailable, uploading without deletion:", err);
        return upload(config);
    }
    const { showId, oldest, issue } = capacity;
    if (approval && approval.showId !== showId) throw new Error("The Spotify show changed. Review the upload again.");
    if (!showId) return upload(config);
    const target = { ...config, spotify_upload: { ...spotify, show_id: showId } };
    if (issue) throw new Error(issue);
    if (!oldest) return upload(target);

    const canDelete = approval ? approval.episodeId === oldest.id : spotify.auto_delete_oldest === true;
    if (!canDelete) return { awaitingApproval: true, showId };

    checkSpotifyUploadFiles(config, input.filePath);
    state.assertOperational();
    await deleteSpotifyEpisode(config, oldest.id);
    const previous = state.getProcessedBookmarks().find(ep => ep.bookmarkId === oldest.bookmarkId);
    if (previous?.spotify) {
        const { error: _error, ...uploaded } = previous.spotify;
        state.updateSpotify(oldest.bookmarkId, { ...uploaded, removedAt: new Date().toISOString() });
    }
    console.log(`[spotify] Removed "${oldest.title}" (${oldest.id}) from show ${showId}`);

    // Spotify can acknowledge a delete before the slot is actually available.
    for (const wait of [0, 500, 1500, 3000]) {
        if (wait) await delay(wait);
        const remaining = await listSpotifyEpisodes(config, showId);
        if (!remaining.some(ep => ep.id === oldest.id) && remaining.length < capacity.limit) {
            return upload(target);
        }
    }
    throw new Error("Spotify accepted the deletion but no slot is available yet. Retry the upload later.");
}
