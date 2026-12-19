import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.js";
import { InstapaperClient } from "../src/instapaper.js";
import { StateManager } from "../src/state.js";
import { synthesize } from "../src/tts.js";
import { runPipeline } from "../src/worker.js";
import * as spotify from "../src/spotify.js";

vi.mock("../src/tts.js", async importOriginal => ({
    ...await importOriginal<typeof import("../src/tts.js")>(),
    synthesize: vi.fn(),
}));

afterEach(() => {
    vi.restoreAllMocks();
});

it.each([false, true])("keeps the narrated episode when Spotify is full (automatic deletion %s)", async automatic => {
    const dir = mkdtempSync(join(tmpdir(), "instapod-worker-full-"));
    try {
        const path = join(dir, "config.yaml");
        writeFileSync(path, "{}");
        const config = loadConfig(path, { mode: "draft" });
        config.data_dir = dir;
        config.translation.api_key = "";
        Object.assign(config.spotify_upload!, { enabled: true, auto_delete_oldest: automatic });
        const state = new StateManager(dir);
        state.addProcessed({ bookmarkId: "1", title: "Older", filename: "old.mp3", duration: 1,
            source: "", pubDate: "2025-01-01", spotify: { episodeId: "0" } });
        vi.spyOn(InstapaperClient.prototype, "getBookmarks").mockResolvedValue([
            { bookmark_id: 1, title: "Older", url: "https://old.test", description: "", hash: "", type: "bookmark" },
            { bookmark_id: 2, title: "New", url: "https://example.test", description: "", hash: "", type: "bookmark" },
        ]);
        const getText = vi.spyOn(InstapaperClient.prototype, "getBookmarkText").mockResolvedValue("<p>A new article.</p>");
        vi.mocked(synthesize).mockImplementationOnce(async (_text, output) => {
            writeFileSync(output, "new audio");
            return 45;
        });
        const full = Array.from({ length: 60 }, (_, i) => ({ id: String(i), title: "Show " + i, createdAt: "2025-01-01" }));
        vi.spyOn(spotify, "resolveSpotifyShowId").mockResolvedValue("defaultShow");
        vi.spyOn(spotify, "listSpotifyEpisodes").mockResolvedValueOnce(full).mockResolvedValue(full.slice(1));
        const remove = vi.spyOn(spotify, "deleteSpotifyEpisode").mockResolvedValue(undefined);
        const upload = vi.spyOn(spotify, "uploadEpisodeToSpotify").mockResolvedValue({ episodeId: "new" });

        await runPipeline(config, state);
        expect(getText).toHaveBeenCalledExactlyOnceWith("2");
        const saved = new StateManager(dir).getProcessedBookmarks();
        expect(saved).toHaveLength(2);
        expect(saved.find(ep => ep.bookmarkId === "2")?.spotify).toEqual(automatic
            ? { episodeId: "new" } : { awaitingApproval: true, showId: "defaultShow" });
        expect(remove).toHaveBeenCalledTimes(automatic ? 1 : 0);
        expect(upload).toHaveBeenCalledTimes(automatic ? 1 : 0);
        expect(Boolean(saved.find(ep => ep.bookmarkId === "1")?.spotify?.removedAt)).toBe(automatic);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

it("reports a failed import while keeping successfully processed episodes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "instapod-worker-test-"));
    try {
        const configPath = join(dir, "config.yaml");
        writeFileSync(configPath, "{}");
        const config = loadConfig(configPath, { mode: "draft" });
        config.data_dir = dir;
        config.filters.tags = [];
        config.translation.api_key = "";
        delete config.spotify_upload;
        const state = new StateManager(dir);
        vi.spyOn(InstapaperClient.prototype, "getBookmarks").mockResolvedValue(
            [1, 2].map(id => ({
                bookmark_id: id, title: `Article ${id}`, url: "https://example.test",
                description: "", hash: "", type: "bookmark",
            }))
        );
        vi.spyOn(InstapaperClient.prototype, "getBookmarkText").mockResolvedValue("<p>Sample article.</p>");
        vi.mocked(synthesize).mockRejectedValueOnce(new Error("TTS unavailable")).mockResolvedValueOnce(15);

        await expect(runPipeline(config, state)).rejects.toThrow("Could not import 1 of 2 bookmarks");
        expect(state.getProcessedBookmarks().map(episode => episode.bookmarkId)).toEqual(["2"]);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
