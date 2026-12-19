import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { InstapaperClient } from "../src/instapaper.js";
import { StateManager } from "../src/state.js";
import * as spotify from "../src/spotify.js";
import { SpotifyRetryManager } from "../src/spotify-retry.js";
import { synthesize } from "../src/tts.js";
import { runPipeline } from "../src/worker.js";
import { enqueueWork } from "../src/work-queue.js";
import type { AppConfig } from "../src/types.js";

vi.mock("../src/tts.js", async original => ({
    ...await original<typeof import("../src/tts.js")>(), synthesize: vi.fn(),
}));

const article = (id: number) => ({
    bookmark_id: id, title: "Article " + id, url: "https://example.test/article/" + id,
    type: "bookmark", hash: "", description: "",
});

let state: StateManager;
let config: AppConfig;
let dir: string;
beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "instapod-imports-"));
    const path = join(dir, "config.yaml");
    writeFileSync(path, "{}");
    config = loadConfig(path, { mode: "draft" });
    config.data_dir = dir;
    config.filters.tags = [];
    config.translation.api_key = "";
    config.spotify_upload = { enabled: true, language: "en", wait_for_ready: false, cli_path: "mock-spotify" };
    state = new StateManager(dir);
    vi.spyOn(InstapaperClient.prototype, "getBookmarks").mockResolvedValue([article(1)]);
    vi.spyOn(InstapaperClient.prototype, "getBookmarkText").mockResolvedValue("<p>Some text.</p>");
    vi.mocked(synthesize).mockImplementation(async (_, path) => {
        writeFileSync(path, "audio");
        return 12;
    });
    vi.spyOn(spotify, "resolveSpotifyShowId").mockResolvedValue(undefined);
    vi.spyOn(spotify, "uploadEpisodeToSpotify").mockResolvedValue({ episodeId: "remote" });
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("No external requests in this test")));
});

afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.clearAllMocks();
    rmSync(dir, { recursive: true, force: true });
});

it("persists local playback before the first Spotify request and retains a known remote ID after a write failure", async () => {
    vi.mocked(spotify.resolveSpotifyShowId).mockImplementationOnce(async () => {
        expect(new StateManager(dir).getProcessedBookmarks()[0].spotify).toEqual({ uploading: true });
        return undefined;
    });
    vi.spyOn(state, "updateSpotify").mockImplementationOnce(() => { throw Error("save failed"); });
    await runPipeline(config, state);
    expect(state.getProcessedBookmarks()[0].spotify).toMatchObject({ episodeId: "remote", error: "save failed" });
    await runPipeline(config, new StateManager(dir));
    vi.spyOn(spotify, "checkSpotifyEpisodeStatus").mockResolvedValueOnce({ episodeId: "remote", readyStatus: "ready" });
    expect(new SpotifyRetryManager(() => config, state).request("1", false).mode).toBe("status");
    await enqueueWork(async () => {});
    expect(spotify.checkSpotifyEpisodeStatus).toHaveBeenCalledOnce();
    expect(spotify.uploadEpisodeToSpotify).toHaveBeenCalledOnce();
    expect(synthesize).toHaveBeenCalledOnce();
});

it("does not touch a Spotify show if saving the local episode fails", async () => {
    vi.spyOn(state, "addProcessed").mockImplementationOnce(() => { throw Error("write failed"); });
    await expect(runPipeline(config, state)).rejects.toThrow("Could not import");
    expect(spotify.resolveSpotifyShowId).not.toHaveBeenCalled();
    expect(spotify.uploadEpisodeToSpotify).not.toHaveBeenCalled();
});

it("requires confirmation for an interrupted upload and never automatically repeats a remote write", async () => {
    mkdirSync(join(dir, "audio"));
    writeFileSync(join(dir, "audio", "old.mp3"), "saved audio");
    state.addProcessed({ bookmarkId: "1", filename: "old.mp3", source: "", duration: 10,
        title: "Previous", pubDate: new Date().toISOString(), spotify: { uploading: true } });
    expect(state.removeProcessed("1")).toBe(false);
    const restarted = new StateManager(dir);
    restarted.recoverInterruptedUploads();
    await runPipeline(config, restarted);
    expect(() => new SpotifyRetryManager(() => config, restarted).request("1", false)).toThrow("duplicate");
    expect(synthesize).not.toHaveBeenCalled();
    expect(spotify.resolveSpotifyShowId).not.toHaveBeenCalled();
});

it("persists the remote ID before waiting for Spotify readiness, even if the worker exits mid-check", async () => {
    config.spotify_upload!.wait_for_ready = true;
    vi.spyOn(spotify, "checkSpotifyEpisodeStatus").mockImplementationOnce(async () => {
        const saved = new StateManager(dir).getProcessedBookmarks()[0];
        expect(saved.spotify).toEqual({ uploading: true, episodeId: "remote" });
        return { episodeId: "remote", readyStatus: "ready" };
    });
    await runPipeline(config, state);
    expect(spotify.checkSpotifyEpisodeStatus).toHaveBeenCalledOnce();
    expect(state.getProcessedBookmarks()[0].spotify).toEqual({ episodeId: "remote", readyStatus: "ready" });
});
