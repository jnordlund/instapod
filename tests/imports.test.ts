import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { secureAdminCredentials } from "../src/admin-credentials.js";
import { createServer } from "../src/server.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { InstapaperClient } from "../src/instapaper.js";
import { getOnboardingStatus } from "../src/onboarding.js";
import { ImportRunner } from "../src/scheduler.js";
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
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.clearAllMocks();
    rmSync(dir, { recursive: true, force: true });
});

it("remembers a deletion across restarts and restores only the requested local episode", async () => {
    await runPipeline(config, state);
    state.updateProcessedTitle("1", "Edited");
    state.removeProcessed("1");
    state = new StateManager(dir);
    for (const kind of ["startup", "scheduled", "manual"] as const) {
        expect((await runPipeline(config, state, { kind })).found).toBe(0);
    }
    expect(state.getProcessedBookmarks()).toEqual([]);
    expect(synthesize).toHaveBeenCalledTimes(1);
    expect(InstapaperClient.prototype.getBookmarkText).toHaveBeenCalledTimes(1);
    vi.mocked(InstapaperClient.prototype.getBookmarks).mockResolvedValue([article(2)]);
    vi.mocked(InstapaperClient.prototype.getBookmarkText).mockRejectedValueOnce(Error("offline"));
    const request = { kind: "reimport", bookmarkId: "1" } as const;
    await expect(runPipeline(config, state, request)).rejects.toThrow("Could not import");
    expect(state.getDeletedBookmarks()).toHaveLength(1);
    expect(state.getImportSnapshot().failures.size).toBe(0);
    await runPipeline(config, state, request);
    expect(state.getDeletedBookmarks()).toEqual([]);
    expect(state.getProcessedBookmarks()).toMatchObject([{
        bookmarkId: "1", title: "Edited", originalUrl: article(1).url, spotify: { episodeId: "remote" },
    }]);
    expect(synthesize).toHaveBeenCalledTimes(2);
    expect(spotify.uploadEpisodeToSpotify).toHaveBeenCalledTimes(1);
});

it("persists local playback before the first Spotify request and retains a known remote ID after a write failure", async () => {
    vi.mocked(spotify.resolveSpotifyShowId).mockImplementationOnce(async () => {
        expect(new StateManager(dir).getProcessedBookmarks()[0].spotify).toEqual({ uploading: true });
        return undefined;
    });
    vi.spyOn(state, "updateSpotify").mockImplementationOnce(() => { throw Error("save failed"); });
    const run = await runPipeline(config, state);
    expect(run).toMatchObject({ status: "partial", imported: 1, failed: 0, issues: [{ stage: "spotify" }] });
    expect(state.getImportSnapshot().failures.size).toBe(0);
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
    expect(state.getImportHistory()[0].issues[0].stage).toBe("save");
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

it("records a failed list request and all-failed imports without claiming first-run success", async () => {
    vi.mocked(InstapaperClient.prototype.getBookmarks).mockRejectedValueOnce(Error("private response"));
    await expect(runPipeline(config, state)).rejects.toThrow("private response");
    vi.mocked(InstapaperClient.prototype.getBookmarkText).mockResolvedValueOnce("<p><img src='x'></p>");
    await expect(runPipeline(config, state)).rejects.toThrow("Could not import");
    expect(synthesize).not.toHaveBeenCalled();
    expect(state.getLastRun()).toBeNull();
    expect(getOnboardingStatus(config, state.getImportStatus()).firstRunComplete).toBe(false);
    const history = new StateManager(dir).getImportHistory();
    expect(history[0]).toMatchObject({ status: "failed", failed: 1, issues: [{ stage: "parse" }] });
    expect(history[1]).toMatchObject({ status: "failed", problem: expect.stringContaining("Instapaper") });
    expect(JSON.stringify(history)).not.toContain("private response");
});

it("never sends a blank translation to narration", async () => {
    Object.assign(config.translation, { api_key: "key", skip_if_same: false });
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ choices: [{ message: { content: "Title" } }] }))
        .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: " " } }] }));
    await expect(runPipeline(config, state)).rejects.toThrow("Could not import");
    expect(state.getImportHistory()[0].issues[0].stage).toBe("translate");
    expect(synthesize).not.toHaveBeenCalled();
    expect(spotify.uploadEpisodeToSpotify).not.toHaveBeenCalled();
});

it("retries only outstanding failures in a mixed run, skipping unrelated, successful and deleted articles", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const list = vi.mocked(InstapaperClient.prototype.getBookmarks);
    const fetchText = vi.mocked(InstapaperClient.prototype.getBookmarkText);
    list.mockResolvedValueOnce([article(1), article(2), article(3), article(4)]);
    fetchText.mockRejectedValueOnce(Error("offline")).mockRejectedValueOnce(Error("offline")).mockRejectedValueOnce(Error("offline"));
    state.updateLastRun();
    const before = state.getLastRun();
    await expect(runPipeline(config, state)).rejects.toThrow("3 of 4");
    const run = state.getImportHistory()[0];
    expect(run).toMatchObject({ status: "partial", found: 4, imported: 1, failed: 3 });
    expect(state.getLastRun()).toBe(before);
    vi.setSystemTime(Date.now() + 60 * 60_000);
    list.mockResolvedValueOnce([article(2), article(3)]);
    await runPipeline(config, state);
    state.removeProcessed("2");
    list.mockResolvedValue([article(1), article(2), article(3), article(4), article(5)]);
    fetchText.mockClear();
    const retry = await runPipeline(config, state, { kind: "retry", runId: run.id });
    expect(fetchText).toHaveBeenCalledExactlyOnceWith("1");
    expect(retry).toMatchObject({ kind: "retry", status: "completed", imported: 1 });
    expect(state.getLastRun()).toBe(retry.finishedAt);
    expect(state.getDeletedBookmarks()).toHaveLength(1);
});

it("backs off across restarts, pauses at three and reuses translations until a manual retry succeeds", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const hour = 60 * 60_000;
    const start = Date.now();
    Object.assign(config.translation, { api_key: "test-secret", skip_if_same: false });
    vi.mocked(fetch).mockImplementation(async (_url, init) => {
        const input = JSON.parse(String(init?.body)).messages[1].content;
        const content = input === "Article 1" ? "Titel" : "Private translated body";
        return Response.json({ choices: [{ message: { content } }] });
    });
    const tts = vi.mocked(synthesize);
    for (let n = 0; n < 3; n++) tts.mockRejectedValueOnce(Error("offline"));
    const run = (kind: "startup" | "scheduled" | "manual") => runPipeline(config, new StateManager(dir), { kind });
    const failure = () => state.getImportSnapshot().failures.get("1");
    await expect(run("scheduled")).rejects.toThrow("1 of 1");
    expect(failure()).toMatchObject({ attempts: 1, stage: "narrate", nextRetryAt: new Date(start + hour).toISOString() });
    vi.setSystemTime(start + hour - 1);
    for (const kind of ["startup", "manual", "scheduled"] as const) {
        expect(await run(kind)).toMatchObject({ found: 0, waiting: 1, failed: 0 });
    }
    expect(InstapaperClient.prototype.getBookmarkText).toHaveBeenCalledOnce();
    vi.setSystemTime(start + hour);
    await expect(run("scheduled")).rejects.toThrow("1 of 1");
    expect(failure()).toMatchObject({ attempts: 2, nextRetryAt: new Date(start + 7 * hour).toISOString() });
    vi.setSystemTime(start + 7 * hour - 1);
    expect(await run("startup")).toMatchObject({ found: 0, waiting: 1 });
    vi.setSystemTime(start + 7 * hour);
    await expect(run("scheduled")).rejects.toThrow("1 of 1");
    expect(failure()).toMatchObject({ attempts: 3, nextRetryAt: null });
    vi.setSystemTime(start + 48 * hour);
    for (let i = 0; i < 26; i++) expect(await run("scheduled")).toMatchObject({ found: 0, paused: 1 });
    expect(state.getImportHistory().every(r => !r.issues.length)).toBe(true);
    expect(tts).toHaveBeenCalledTimes(3);
    expect(readFileSync(join(dir, "state.json"), "utf8")).not.toMatch(/Private translated body|test-secret/);
    const retry = { kind: "retry", bookmarkId: "1" } as const;
    expect(await runPipeline(config, new StateManager(dir), retry)).toMatchObject({ imported: 1 });
    expect(failure()).toBeUndefined();
    expect(tts).toHaveBeenCalledTimes(4);
    expect(tts.mock.calls.every(([text]) => text.includes("Private translated body"))).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(2); // One title and one body for all four attempts.
    expect(readdirSync(join(dir, "translation-cache"))).toEqual([]);
    expect(spotify.uploadEpisodeToSpotify).toHaveBeenCalledOnce();
    await expect(runPipeline(config, state, retry)).rejects.toThrow("No outstanding article failure");
    expect(tts).toHaveBeenCalledTimes(4);
});

it("limits paid work after tag deduplication and exclusions and leaves deferred articles eligible", async () => {
    config.filters.tags = ["A", "B"];
    config.schedule.max_articles_per_run = 2;
    const make = (id: string) => state.addProcessed({ bookmarkId: id, title: id, source: "", duration: 1,
        filename: id + ".mp3", pubDate: new Date().toISOString() });
    make("1");
    make("2");
    state.removeProcessed("2");
    for (const id of ["3", "4", "4", "4"]) {
        state.recordArticleFailure({ bookmarkId: id, title: id, stage: "fetch" });
    }
    vi.mocked(InstapaperClient.prototype.getBookmarks).mockImplementation(async opts =>
        (opts?.tag === "A" ? [1, 2, 3, 4, 5] : [3, 4, 5, 6, 7, 8, 8]).map(article));
    const first = await runPipeline(config, state, { kind: "startup" });
    expect(first).toMatchObject({ found: 2, imported: 2, waiting: 1, paused: 1, deferred: 2, failed: 0 });
    const text = vi.mocked(InstapaperClient.prototype.getBookmarkText);
    expect(text.mock.calls).toEqual([["5"], ["6"]]);
    expect(synthesize).toHaveBeenCalledTimes(2);
    const second = await runPipeline(config, new StateManager(dir));
    expect(second).toMatchObject({ imported: 2, waiting: 1, paused: 1 });
    expect(text.mock.calls).toEqual([["5"], ["6"], ["7"], ["8"]]);
    expect(spotify.uploadEpisodeToSpotify).toHaveBeenCalledTimes(4);
});

it("caps targeted batch retries and leaves an unsuccessful explicit retry paused", async () => {
    vi.mocked(InstapaperClient.prototype.getBookmarks).mockResolvedValue([article(1), article(2)]);
    const text = vi.mocked(InstapaperClient.prototype.getBookmarkText);
    text.mockRejectedValue(Error("offline"));
    await expect(runPipeline(config, state)).rejects.toThrow("2 of 2");
    const runId = state.getImportHistory()[0].id;
    config.schedule.max_articles_per_run = 1;
    const batch = { kind: "retry", runId } as const;
    for (let n = 0; n < 3; n++) await expect(runPipeline(config, state, batch)).rejects.toThrow("1 of 1");
    expect(state.getImportHistory()[0]).toMatchObject({ kind: "retry", found: 1, failed: 1, deferred: 1 });
    const failures = state.getImportSnapshot().failures;
    expect(failures.get("1")).toMatchObject({ attempts: 4, nextRetryAt: null });
    expect(failures.get("2")?.attempts).toBe(1);
    text.mockResolvedValue("<p>Back online.</p>");
    await runPipeline(config, state, { kind: "retry", bookmarkId: "2" });
    expect(state.getProcessedBookmarks().map(ep => ep.bookmarkId)).toEqual(["2"]);
    expect(await runPipeline(config, state, batch)).toMatchObject({ found: 1, imported: 1 });
    expect(state.getImportSnapshot().failures.size).toBe(0);
});

it("stores only the 25 most recent reports and recovers after a child exit", async () => {
    const run = await runPipeline(config, state);
    for (let n = 0; n < 30; n++) state.recordImport({ ...run, id: String(n) });
    expect(state.getImportHistory()).toHaveLength(25);
    expect(state.getImportHistory().at(-1)?.id).toBe("5");
    const runner = new ImportRunner(async () => {
        state.updateSpotify("1", { uploading: true });
        throw Error("simulated crash");
    }, state);
    await runner.start();
    expect(state.getProcessedBookmarks()[0].spotify?.error).toMatch(/interrupted/);
});

it.each(["javascript:alert(1)", "https://user:secret@example.test/p", "data:text/html,hi"])(
    "does not save unsafe article URLs (%s)", async url => {
        vi.mocked(InstapaperClient.prototype.getBookmarks).mockResolvedValue([{ ...article(1), url }]);
        await runPipeline(config, state);
        expect(state.getProcessedBookmarks()[0].originalUrl).toBeUndefined();
    });

it("protects the history, limits targeted actions to stored IDs and serializes narration with other actions", async () => {
    vi.unstubAllGlobals();
    config.admin = secureAdminCredentials({ password: "admin-only-test" });
    Object.assign(config.instapaper, { username: "test", password: "test", consumer_key: "test", consumer_secret: "test" });
    config.server.base_url = "https://example.test";
    config.translation.api_key = "test";
    const episode = { title: "Test", duration: 10, pubDate: new Date().toISOString(), source: "example.com" };
    state.addProcessed({ ...episode, bookmarkId: "1", filename: "1.mp3" });
    state.addProcessed({ ...episode, bookmarkId: "2", filename: "2.mp3" });
    state.removeProcessed("2");
    for (let i = 0; i < 3; i++) {
        state.recordArticleFailure({ bookmarkId: "3", title: "Outstanding", stage: "translate",
            originalUrl: "https://example.test/private-link" });
    }
    const now = new Date().toISOString();
    state.recordImport({
        id: "run", kind: "scheduled", startedAt: now, finishedAt: now,
        status: "partial", found: 4, imported: 1, failed: 3,
        issues: [
            ...["1", "2", "3"].map(bookmarkId => ({ bookmarkId, title: "Old failure", stage: "translate" as const })),
            { bookmarkId: "4", title: "Already saved", stage: "spotify" },
        ],
    });
    const run = vi.fn(async () => {});
    const server = createServer(config, state, new ImportRunner(run)).listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (typeof address !== "object" || !address) throw Error("No port");
    const base = "http://127.0.0.1:" + address.port;
    let cookie = "";
    const request = (path: string, method = "POST", data = {}) => fetch(base + path, {
        method, headers: { cookie, "content-type": "application/json" },
        body: method === "GET" ? undefined : JSON.stringify(data),
    });
    let unblock!: () => void;
    const gate = new Promise<void>(resolve => { unblock = resolve; });
    try {
        expect((await request("/api/imports", "GET")).status).toBe(401);
        for (const endpoint of ["/api/imports/run/retry", "/api/imports/articles/3/retry", "/api/deleted/2/reimport", "/api/episodes/1/regenerate"]) {
            expect((await request(endpoint)).status).toBe(401);
        }
        const login = await request("/api/admin/login", "POST", { password: "admin-only-test" });
        cookie = login.headers.get("set-cookie")!.split(";")[0];
        const history = await request("/api/imports", "GET");
        expect(history.headers.get("cache-control")).toContain("no-store");
        const snapshot = await history.json();
        expect(snapshot).toMatchObject({ runs: [{ retryable: 1 }], deleted: [{ bookmarkId: "2" }] });
        expect(snapshot.failures).toEqual([{ bookmarkId: "3", title: "Outstanding", stage: "translate", attempts: 3, nextRetryAt: null }]);
        expect(JSON.stringify(snapshot)).not.toContain("private-link");
        for (const id of ["1", "2", "4", "missing", "__proto__"]) {
            expect((await request("/api/imports/articles/" + id + "/retry")).status).toBe(404);
        }
        expect((await request("/api/imports/unknown/retry")).status).toBe(404);
        expect((await request("/api/deleted/1/reimport")).status).toBe(404);
        expect((await request("/api/imports/run/retry", "POST", { ids: ["unrelated"] })).status).toBe(202);
        await enqueueWork(async () => {});
        expect((await request("/api/deleted/2/reimport")).status).toBe(202);
        await enqueueWork(async () => {});
        expect((await request("/api/imports/articles/3/retry", "POST", { bookmarkId: "other" })).status).toBe(202);
        await enqueueWork(async () => {});
        expect(run.mock.calls).toEqual([[{ kind: "retry", runId: "run" }], [{ kind: "reimport", bookmarkId: "2" }],
            [{ kind: "retry", bookmarkId: "3" }]]);
        state.addProcessed({ ...episode, bookmarkId: "3", filename: "3.mp3" });
        expect((await request("/api/imports/run/retry")).status).toBe(409);
        expect((await request("/api/imports/articles/3/retry")).status).toBe(404);
        const path = "/api/episodes/1";
        expect((await request(path + "/regenerate", "POST", { voice: "" })).status).toBe(400);
        void enqueueWork(() => gate);
        vi.mocked(InstapaperClient.prototype.getBookmarkText).mockRejectedValueOnce(Error("offline"));
        const voice = { voice: "sv-SE-MattiasNeural" };
        expect((await request(path + "/regenerate", "POST", voice)).status).toBe(202);
        expect((await request(path + "/regenerate", "POST", voice)).status).toBe(409);
        expect((await request(path + "/spotify/retry")).status).toBe(409);
        expect((await request(path, "DELETE")).status).toBe(409);
        expect((await request(path, "PUT", { title: "Changed" })).status).toBe(409);
        unblock();
        await enqueueWork(async () => {});
        const library = await (await request("/api/episodes", "GET")).json();
        expect(library).toContainEqual(expect.objectContaining({ bookmarkId: "1", filename: "1.mp3",
            regeneration: expect.objectContaining({ status: "failed" }) }));
    } finally {
        unblock();
        await enqueueWork(async () => {});
        await new Promise<void>(resolve => server.close(() => resolve()));
    }
});
