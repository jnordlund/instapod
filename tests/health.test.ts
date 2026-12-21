import { once } from "node:events";
import {
    linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync,
    utimesSync, writeFileSync,
} from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { loadServerConfig } from "../src/config.js";
import { HealthMonitor } from "../src/health.js";
import { inspectStorage, type StorageReport } from "../src/health-storage.js";
import { InstapaperClient } from "../src/instapaper.js";
import { getOnboardingStatus } from "../src/onboarding.js";
import { ImportRunner, startScheduler } from "../src/scheduler.js";
import { createServer } from "../src/server.js";
import * as spotify from "../src/spotify.js";
import { StateManager } from "../src/state.js";
import { synthesize } from "../src/tts.js";
import type { AppConfig, ImportRun } from "../src/types.js";
import { runPipeline } from "../src/worker.js";
import { enqueueWork } from "../src/work-queue.js";

vi.mock("../src/tts.js", async original => ({
    ...await original<typeof import("../src/tts.js")>(), synthesize: vi.fn(),
}));

const now = "2026-12-20T08:00:00.000Z";
const later = "2026-12-20T08:30:00.000Z";
const okDisk: StorageReport = {
    unreferencedFiles: [],
    freeBytes: 2 ** 32, libraryBytes: 0, missing: 0, empty: 0, unreferenced: 0, writable: true, truncated: false,
};
const scan = vi.fn<typeof inspectStorage>();
const launch = vi.fn(async () => {});
const episode = {
    bookmarkId: "private-id", filename: "private-name.mp3", title: "Private article", source: "private-source",
    duration: 10, pubDate: now,
};
const run: ImportRun = {
    id: "private-job", kind: "scheduled", startedAt: now, finishedAt: now,
    status: "completed", found: 0, imported: 0, failed: 0, issues: [],
};
let dir: string, config: AppConfig, state: StateManager, runner: ImportRunner, monitor: HealthMonitor;
let server: Server | undefined;

beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(now));
    dir = mkdtempSync(join(tmpdir(), "instapod-health-"));
    const path = join(dir, "config.yaml");
    writeFileSync(path, 'admin:\n  password: test-password\n');
    config = loadServerConfig(path);
    config.data_dir = dir;
    config.server.base_url = "https://private-feed.example.test";
    config.feed_access = { enabled: true, token: "private-token-is-secret" };
    Object.assign(config.instapaper, { consumer_key: "test", consumer_secret: "test", username: "test", password: "test" });
    config.translation.api_key = "private-api-key";
    config.filters.tags = [];
    config.spotify_upload!.enabled = false;
    state = new StateManager(dir);
    runner = new ImportRunner(launch, state);
    scan.mockReset().mockResolvedValue(okDisk);
    monitor = new HealthMonitor(config, state, runner, scan);
});

afterEach(async () => {
    if (server) {
        server.closeAllConnections();
        await new Promise<void>(resolve => server!.close(() => resolve()));
        server = undefined;
    }
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    rmSync(dir, { recursive: true, force: true });
});

async function start() {
    server = createServer(config, state, runner, undefined, monitor).listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw Error("Missing test address");
    return (path: string, init?: RequestInit) => fetch("http://127.0.0.1:" + address.port + path, init);
}

it("keeps live probes independent, protects diagnostics and recovers after a real failed list operation", async () => {
    const list = vi.spyOn(InstapaperClient.prototype, "getBookmarks")
        .mockRejectedValueOnce(Error("private API error")).mockResolvedValue([]);
    state.addProcessed(episode);
    await expect(runPipeline(config, state, { kind: "startup" })).rejects.toThrow("private API error");
    await monitor.refresh();
    const request = await start();
    expect((await request("/api/health")).status).toBe(401);
    const login = await request("/api/admin/login", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test-password" }),
    });
    const headers = { cookie: login.headers.get("set-cookie")!.split(";")[0] };
    config.admin!.allowed_cidrs = ["192.0.2.0/24"];
    expect((await request("/api/health", { headers })).status).toBe(403);
    config.admin!.allowed_cidrs = [];
    const read = vi.spyOn(state, "readLibrary");
    const probe = async () => {
        const live = await request("/healthz");
        expect(live.status).toBe(200);
        expect(await live.json()).toEqual({ status: "ok" });
        const response = await request("/health");
        expect(response.status).toBe(200);
        const summary = await response.json();
        const admin = await request("/api/health", { headers });
        expect(admin.status).toBe(200);
        expect(admin.headers.get("cache-control")).toBe("private, no-store");
        const { diagnostics, ...snapshot } = await admin.json();
        expect(snapshot).toEqual({ ...summary, uptimeSeconds: expect.any(Number) });
        expect(JSON.stringify({ summary, diagnostics })).not.toMatch(/private|test-password|test-secret|https?:|\.mp3/i);
        expect(JSON.stringify(summary)).not.toMatch(/spotify|openai|instapaper|provider|problem|cpu|disk|job/i);
        return { summary, diagnostics };
    };
    const first = await probe();
    expect(first.summary).toEqual({
        status: "unhealthy", episodeCount: 1, version: expect.any(String), uptimeSeconds: expect.any(Number), lastRun: null,
        imports: { status: "unhealthy", lastSuccessfulCheck: null, lastEpisodeCreated: now, consecutiveFailures: 1, waiting: 0, paused: 0 },
        scheduler: { enabled: false, nextRun: null }, storage: { status: "ok" },
    });
    expect(first.diagnostics.providers).toEqual([
        { name: "instapaper", status: "error", lastSuccess: null },
        { name: "openai", status: "unknown", lastSuccess: null },
        { name: "tts", status: "unknown", lastSuccess: null },
        { name: "spotify", status: "disabled", lastSuccess: null },
    ]);
    await probe();
    expect(read).not.toHaveBeenCalled();
    expect(scan).toHaveBeenCalledTimes(1);
    expect(list).toHaveBeenCalledTimes(1);
    expect(launch).not.toHaveBeenCalled();
    expect(synthesize).not.toHaveBeenCalled();

    vi.setSystemTime(new Date(later));
    await runPipeline(config, state, { kind: "scheduled" });
    await monitor.refresh();
    const recovered = await probe();
    expect(recovered.summary).toMatchObject({
        status: "ok", lastRun: later, imports: { lastSuccessfulCheck: later, lastEpisodeCreated: now, consecutiveFailures: 0 },
    });
    expect(recovered.diagnostics.providers[0]).toMatchObject({ status: "ok", lastSuccess: later });
    expect(recovered.diagnostics.lastAutomaticOutcome).toBe("empty");
    scan.mockRejectedValueOnce(new Error("private-storage-path"));
    await monitor.refresh();
    expect((await probe()).summary).toMatchObject({ status: "unhealthy", storage: { status: "unhealthy" } });
});

it("never marks setup complete on an empty, waiting or paused automatic check", async () => {
    const list = vi.spyOn(InstapaperClient.prototype, "getBookmarks").mockResolvedValue([]);
    await runPipeline(config, state, { kind: "startup" });
    await monitor.refresh();
    expect(monitor.snapshot().summary).toMatchObject({ status: "ok", lastRun: now, imports: { lastEpisodeCreated: null } });
    expect(getOnboardingStatus(config, state.getImportStatus()).firstRunComplete).toBe(false);

    const issue = { bookmarkId: "1", title: "private", stage: "parse" as const };
    list.mockResolvedValue([{ bookmark_id: 1, title: "private", url: "", type: "bookmark", description: "", hash: "" }]);
    vi.setSystemTime(new Date(later));
    for (let n = 1; n <= 3; n++) {
        state.recordArticleFailure(issue);
        const result = await runPipeline(config, state, { kind: "scheduled" });
        expect(result).toMatchObject({ found: 0, status: "partial" });
        await monitor.refresh();
        expect(monitor.snapshot().summary).toMatchObject({
            lastRun: now, status: "degraded",
            imports: { lastSuccessfulCheck: later, waiting: n === 3 ? 0 : 1, paused: n === 3 ? 1 : 0, consecutiveFailures: 0 },
        });
        expect(monitor.snapshot().diagnostics.lastAutomaticOutcome).toBe("held");
        expect(getOnboardingStatus(config, state.getImportStatus()).firstRunComplete).toBe(false);
    }
    expect(synthesize).not.toHaveBeenCalled();
});

it("keeps automatic and episode history beyond retention, through retry, deletion, manual import and re-import", async () => {
    state.recordAutomaticCheck();
    state.recordArticleFailure({ bookmarkId: "1", title: "private", stage: "narrate" });
    for (let n = 0; n < 30; n++) state.recordImport({ ...run, status: "failed", found: 1, failed: 1 });
    vi.setSystemTime(new Date(later));
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ choices: [{ message: { content: "Ok" } }] })));
    vi.spyOn(InstapaperClient.prototype, "getBookmarkText").mockResolvedValue("<p>Some text</p>");
    const list = vi.spyOn(InstapaperClient.prototype, "getBookmarks").mockResolvedValue([]);
    vi.mocked(synthesize).mockResolvedValue(10);
    await runPipeline(config, state, { kind: "retry", bookmarkId: "1" });
    state.removeProcessed("1");
    expect(getOnboardingStatus(config, state.getImportStatus()).firstRunComplete).toBe(true);
    await runPipeline(config, state, { kind: "reimport", bookmarkId: "1" });
    expect(list).not.toHaveBeenCalled();
    await runPipeline(config, state, { kind: "manual" });
    const restarted = new HealthMonitor(config, new StateManager(dir), runner, scan);
    await restarted.refresh();
    expect(restarted.snapshot().summary).toMatchObject({
        status: "ok", episodeCount: 1, imports: { lastSuccessfulCheck: now, lastEpisodeCreated: later, consecutiveFailures: 30 },
    });
    expect(restarted.snapshot().diagnostics.providers[2]).toMatchObject({ status: "ok", lastSuccess: later });
});

it("persists actual translation calls, detects partial runs and clears active warnings after a successful retry", async () => {
    config.translation.skip_if_same = false;
    const mock = vi.fn().mockImplementation(() => Promise.resolve(Response.json({ choices: [{ message: { content: "Ok" } }] })));
    vi.stubGlobal("fetch", mock);
    vi.spyOn(InstapaperClient.prototype, "getBookmarks").mockResolvedValue(
        [1, 2].map(bookmark_id => ({ bookmark_id, title: "Private", url: "", type: "bookmark", description: "", hash: "" })));
    vi.spyOn(InstapaperClient.prototype, "getBookmarkText").mockResolvedValue("<p>Article</p>");
    vi.mocked(synthesize).mockResolvedValueOnce(12).mockRejectedValueOnce(Error("provider error")).mockResolvedValue(10);
    await expect(runPipeline(config, state, { kind: "scheduled" })).rejects.toThrow("1 of 2");
    await monitor.refresh();
    expect(monitor.snapshot()).toMatchObject({
        summary: { status: "degraded", imports: { lastSuccessfulCheck: now, lastEpisodeCreated: now, consecutiveFailures: 1 } },
        diagnostics: { lastAutomaticOutcome: "partial" },
    });
    expect(monitor.snapshot().diagnostics.providers[2]).toMatchObject({ status: "error", lastSuccess: now });
    vi.setSystemTime(new Date(later));
    await runPipeline(config, state, { kind: "retry", bookmarkId: "2" });
    await monitor.refresh();
    expect(monitor.snapshot().summary.status).toBe("ok");
    expect(monitor.snapshot().diagnostics.providers[1]).toMatchObject({ status: "ok", lastSuccess: now });
    expect(monitor.snapshot().diagnostics.providers[2]).toMatchObject({ status: "ok", lastSuccess: later });
    expect(mock).toHaveBeenCalledTimes(4);
});

it("observes a real cron task, detects missed slots and distinguishes stopped scheduling", async () => {
    const task = startScheduler("*/30 * * * *", runner);
    try {
        await monitor.refresh();
        expect(monitor.snapshot().summary.scheduler).toEqual({ enabled: true, nextRun: later });
        vi.setSystemTime(new Date(Date.parse(later) + 60_001));
        expect(monitor.snapshot()).toMatchObject({ summary: { status: "degraded" }, diagnostics: { missed: true } });
        runner.scheduleTick(task, false);
        expect(monitor.snapshot().summary.status).toBe("ok");
        runner.scheduleTick(task, true);
        expect(monitor.snapshot().diagnostics.missed).toBe(true);
    } finally {
        task.destroy();
    }
    expect(monitor.snapshot().summary.scheduler).toEqual({ enabled: false, nextRun: null });
    expect(monitor.snapshot().summary.status).toBe("ok");
});

it("reports backup problems, full storage, recovery, disabled integrations and configuration without leaking stored values", async () => {
    const path = join(dir, "state.json");
    writeFileSync(path, JSON.stringify({
        processedBookmarks: { [episode.bookmarkId]: episode }, lastRun: later,
        health: { backup: { lastSuccess: now, failed: true, message: "private" }, providers: { spotify: { failed: true } } },
    }));
    await monitor.refresh();
    expect(monitor.snapshot()).toMatchObject({
        summary: { status: "degraded", imports: { status: "ok", lastSuccessfulCheck: null, lastEpisodeCreated: now } },
        diagnostics: { backup: { status: "error", lastSuccess: now }, recoveryMode: false },
    });
    expect(JSON.stringify(monitor.snapshot())).not.toContain("private");
    writeFileSync(path, JSON.stringify({ processedBookmarks: {}, lastRun: now }));
    scan.mockResolvedValueOnce({ ...okDisk, freeBytes: 0, writable: false });
    await monitor.refresh();
    expect(monitor.snapshot().summary.storage.status).toBe("unhealthy");
    scan.mockResolvedValueOnce({ ...okDisk, freeBytes: 10 });
    await monitor.refresh();
    expect(monitor.snapshot().summary.storage.status).toBe("degraded");
    writeFileSync(path, "private-invalid-data");
    await monitor.refresh();
    expect(monitor.snapshot().diagnostics.recoveryMode).toBe(true);
    expect(readFileSync(path, "utf8")).toBe("private-invalid-data");
    rmSync(path);
    scan.mockResolvedValueOnce({ ...okDisk, unreferenced: 2 });
    await monitor.refresh();
    expect(monitor.snapshot().diagnostics.recoveryMode).toBe(true);
    await monitor.refresh();
    expect(monitor.snapshot().summary.status).toBe("ok");
    config.instapaper.password = "";
    monitor.configure(config);
    expect(monitor.snapshot()).toMatchObject({ summary: { status: "unhealthy" }, diagnostics: { configurationProblems: ["instapaper"] } });
});

it("reviews private cached audio and nine saved errors independently of the service after an empty run", async () => {
    config.spotify_upload!.enabled = true;
    const audio = join(dir, "audio");
    mkdirSync(audio);
    for (let i = 0; i < 10; i++) {
        const filename = i + ".mp3";
        state.addProcessed({ ...episode, filename, bookmarkId: String(i),
            spotify: i === 9 ? undefined : { error: "private failure", episodeId: i % 2 ? "remote" : undefined } });
        writeFileSync(join(audio, filename), "audio");
    }
    const extras = ["private <extra>.mp3", "över.MP3"];
    for (const name of extras) writeFileSync(join(audio, name), "spare");
    const list = vi.spyOn(InstapaperClient.prototype, "getBookmarks").mockResolvedValue([]);
    await runPipeline(config, state, { kind: "scheduled" });
    state.recordProviderCalls({ spotify: { failed: true } });
    scan.mockImplementation(inspectStorage);
    monitor.configure(config);
    await monitor.refresh();
    const request = await start();
    const login = await request("/api/admin/login", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test-password" }),
    });
    const headers = { cookie: login.headers.get("set-cookie")!.split(";")[0], "content-type": "application/json" };
    const details = "/api/health?include=audio";
    const review = (id: string, reviewId: string) => request(`/api/episodes/${id}/spotify/handle`, {
        method: "POST", headers, body: JSON.stringify({ reviewId }),
    });
    const before = readFileSync(join(dir, "state.json"), "utf8");
    for (const path of [details, "/api/episodes"]) expect((await request(path)).status).toBe(401);
    expect((await request("/api/episodes/0/spotify/handle", { method: "POST" })).status).toBe(401);
    config.admin!.allowed_cidrs = ["192.0.2.0/24"];
    expect((await request(details, { headers })).status).toBe(403);
    config.admin!.allowed_cidrs = [];
    for (const path of ["/health?include=audio", "/healthz?include=audio", "/api/health"]) {
        expect(await (await request(path, { headers })).text()).not.toMatch(/unreferencedFiles|private|\.mp3/i);
    }
    const response = await request(details, { headers });
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    const { diagnostics } = await response.json();
    expect(diagnostics).toMatchObject({
        lastAutomaticOutcome: "empty", spotifyErrors: 9, disk: { missing: 0, empty: 0, unreferenced: 2 },
    });
    expect(diagnostics.disk.unreferencedFiles).toHaveLength(2);
    expect(diagnostics.disk.unreferencedFiles).toEqual(expect.arrayContaining(extras.map(filename => ({
        filename, bytes: 5, modifiedAt: statSync(join(audio, filename)).mtime.toISOString(),
        reviewId: expect.stringMatching(/^[a-f0-9]{64}$/),
    }))));
    const episodes = await (await request("/api/episodes", { headers })).json();
    const errors = episodes.filter((ep: { spotifyReviewId?: string }) => ep.spotifyReviewId);
    expect(errors).toHaveLength(9);
    expect(readFileSync(join(dir, "state.json"), "utf8")).toBe(before);
    expect(scan).toHaveBeenCalledOnce();
    expect(list).toHaveBeenCalledOnce();
    expect((await review("0", "stale")).status).toBe(409);
    expect((await review("0", episodes.find((ep: typeof episode) => ep.bookmarkId === "2").spotifyReviewId)).status).toBe(409);
    for (const [i, ep] of errors.entries()) {
        expect((await review(ep.bookmarkId, ep.spotifyReviewId)).status).toBe(204);
        expect(monitor.snapshot().diagnostics.spotifyErrors).toBe(8 - i);
    }
    expect(scan).toHaveBeenCalledOnce();
    expect((await review("0", errors[0].spotifyReviewId)).status).toBe(409);
    const saved = new StateManager(dir).readLibrary()!;
    expect(saved.processedBookmarks["1"].spotify).toMatchObject({
        error: "private failure", episodeId: "remote", errorHandledAt: now,
    });
    expect(saved.health?.providers?.spotify?.failed).toBe(true);
    const summary = async () => (await request("/health")).json();
    expect(await summary()).toMatchObject({ status: "degraded", imports: { status: "degraded" }, storage: { status: "degraded" } });
    for (const name of extras) {
        expect(readFileSync(join(audio, name), "utf8")).toBe("spare");
        rmSync(join(audio, name));
    }
    await monitor.refresh();
    expect(await summary()).toMatchObject({ status: "degraded", storage: { status: "ok" } });
    state.recordProviderCalls({ spotify: { failed: false, lastSuccess: later } });
    await monitor.refresh();
    expect(await summary()).toMatchObject({ status: "ok" });
});

async function spotifyHealth() {
    Object.assign(config.spotify_upload!, { enabled: true, show_id: "show" });
    const list = vi.spyOn(spotify, "listSpotifyEpisodes").mockResolvedValue([]);
    monitor.configure(config);
    await monitor.refresh();
    const request = await start();
    const login = await request("/api/admin/login", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test-password" }),
    });
    const headers = { cookie: login.headers.get("set-cookie")!.split(";")[0] };
    const capacity = () => request("/api/spotify/capacity", { headers });
    const health = async () => (await request("/api/health", { headers })).json();
    const summary = async () => (await request("/health")).json();
    return { list, capacity, health, summary, request, headers };
}

it("clears a stale Spotify warning on a successful episode list and keeps the recovery across restarts", async () => {
    // Older indexes can retain a failed service call after the episode was deleted.
    writeFileSync(join(dir, "state.json"), JSON.stringify({
        processedBookmarks: {}, lastRun: now, health: { providers: { spotify: { failed: true, lastSuccess: now } } },
    }));
    const { capacity, health, summary, list } = await spotifyHealth();
    expect(await summary()).toMatchObject({ status: "degraded", storage: { status: "ok" } });
    vi.setSystemTime(new Date(later));
    expect(await (await capacity()).json()).toMatchObject({ showId: "show", count: 0 });
    expect(await summary()).toMatchObject({ status: "ok", lastRun: now });
    expect((await health()).diagnostics.providers).toContainEqual({ name: "spotify", status: "ok", lastSuccess: later });
    const restarted = new HealthMonitor(config, new StateManager(dir), runner, scan);
    await restarted.refresh();
    expect(restarted.snapshot().summary.status).toBe("ok");
    expect(list).toHaveBeenCalledOnce();
});

it("keeps open Spotify episode errors and only writes the service recovery once", async () => {
    state.addProcessed(episode);
    state.addProcessed({ ...episode, bookmarkId: "reviewed", filename: "reviewed.mp3",
        spotify: { error: "Previous failure", errorHandledAt: now } });
    state.updateSpotify(episode.bookmarkId, { error: "429 Too many requests" });
    const { capacity, health, summary, list } = await spotifyHealth();
    list.mockResolvedValue([{ id: "remote", title: "Test", createdAt: now }]);
    const original = state.getProcessedBookmarks();
    expect((await capacity()).status).toBe(200);
    const { diagnostics } = await health();
    expect(diagnostics.providers).toContainEqual({ name: "spotify", status: "ok", lastSuccess: now });
    expect(diagnostics.spotifyErrors).toBe(1);
    expect((await summary()).status).toBe("degraded");
    expect(state.getProcessedBookmarks()).toEqual(original);

    vi.setSystemTime(new Date(later));
    expect((await capacity()).status).toBe(200);
    expect((await health()).diagnostics.providers).toEqual(diagnostics.providers);
});

it("requires a live Spotify episode list to clear the service warning", async () => {
    state.recordProviderCalls({ spotify: { failed: true } });
    const { capacity, list, request, headers, health } = await spotifyHealth();
    vi.spyOn(spotify, "getSpotifyStatus").mockResolvedValue({ installed: true, authenticated: true, cliPath: "test" });
    expect((await request("/api/spotify/status", { headers })).status).toBe(200);
    vi.spyOn(spotify, "resolveSpotifyShowId").mockResolvedValueOnce(undefined);
    expect(await (await capacity()).json()).toMatchObject({ enabled: true, count: 0 });
    list.mockRejectedValueOnce(Error("429"));
    expect((await capacity()).status).toBe(502);
    config.spotify_upload!.enabled = false;
    expect(await (await capacity()).json()).toEqual({ enabled: false });
    expect(list).toHaveBeenCalledOnce();
    await monitor.refresh();
    expect((await health()).diagnostics.providers).toContainEqual({ name: "spotify", status: "error", lastSuccess: null });
});

it("does not let a slow Spotify check clear a newer failure from the import worker", async () => {
    state.addProcessed(episode);
    state.updateSpotify(episode.bookmarkId, { error: "429" });
    const { capacity, health, list } = await spotifyHealth();
    list.mockImplementationOnce(async () => {
        // Same message and time, but a different attempt in another process.
        new StateManager(dir).updateSpotify(episode.bookmarkId, { error: "429" });
        return [];
    });
    expect((await capacity()).status).toBe(200);
    await monitor.refresh();
    expect((await health()).diagnostics.providers).toContainEqual({ name: "spotify", status: "error", lastSuccess: null });
    expect((await capacity()).status).toBe(200);
    expect((await health()).diagnostics.providers).toContainEqual({ name: "spotify", status: "ok", lastSuccess: now });
});

it("ignores Spotify results for a show that changed during the check", async () => {
    state.recordProviderCalls({ spotify: { failed: true } });
    const { capacity, list, request, headers, summary } = await spotifyHealth();
    vi.stubEnv("CONFIG_PATH", join(dir, "config.yaml"));
    try {
        list.mockImplementationOnce(async () => {
            const response = await request("/api/config", {
                method: "PUT", headers: { ...headers, "content-type": "application/json" },
                body: JSON.stringify({ spotify_upload: { show_id: "another" } }),
            });
            expect(response.status).toBe(200);
            return [];
        });
        expect((await capacity()).status).toBe(200);
        expect((await summary()).status).toBe("degraded");
        expect(await (await capacity()).json()).toMatchObject({ showId: "another" });
        expect((await summary()).status).toBe("ok");
    } finally {
        vi.unstubAllEnvs();
    }
});

it.each(["read-only storage", "a failed write"])("keeps live Spotify capacity readable during %s", async problem => {
    state.recordProviderCalls({ spotify: { failed: true } });
    if (problem === "read-only storage") scan.mockResolvedValue({ ...okDisk, writable: false });
    const { capacity, health } = await spotifyHealth();
    if (problem === "a failed write") writeFileSync(join(dir, "state.json.lock"), "unavailable");
    expect(await (await capacity()).json()).toMatchObject({ showId: "show", count: 0 });
    expect((await health()).diagnostics.providers).toContainEqual({ name: "spotify", status: "error", lastSuccess: null });
});

async function audioFixture() {
    const audio = join(dir, "audio");
    const filename = "spare <song> å.MP3";
    const path = join(audio, filename);
    mkdirSync(audio);
    state.addProcessed(episode);
    writeFileSync(join(audio, episode.filename), "episode");
    writeFileSync(path, "recording");
    config.spotify_upload!.enabled = true;
    monitor.configure(config);
    state.recordProviderCalls({ spotify: { failed: true } });
    scan.mockImplementation(inspectStorage);
    await monitor.refresh();
    const request = await start();
    const login = await request("/api/admin/login", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test-password" }),
    });
    const headers = { cookie: login.headers.get("set-cookie")!.split(";")[0], "content-type": "application/json" };
    const details = async () => (await (await request("/api/health?include=audio", { headers })).json()).diagnostics;
    const [file] = (await details()).disk.unreferencedFiles;
    const url = "/api/unreferenced-audio/" + file.reviewId;
    const remove = (target = url) => request(target, { method: "DELETE", headers, body: '{"confirm":true}' });
    return { request, headers, url, details, remove, path, filename, audio };
}

it("protects MP3 previews and deletion, supports seeking and keeps unreferenced files off the feed", async () => {
    const { request, headers, url, filename } = await audioFixture();
    for (const method of ["GET", "HEAD", "DELETE"]) {
        expect((await request(url, { method })).status).toBe(401);
        config.admin!.allowed_cidrs = ["192.0.2.0/24"];
        expect((await request(url, { headers, method })).status).toBe(403);
        config.admin!.allowed_cidrs = [];
    }
    expect((await request("/private-token-is-secret/audio/" + encodeURIComponent(filename))).status).toBe(404);
    const head = await request(url, { method: "HEAD", headers });
    expect(head.status).toBe(200);
    expect(head.headers.get("content-type")).toContain("audio/mpeg");
    expect(head.headers.get("cache-control")).toBe("private, no-store");
    expect(head.headers.get("accept-ranges")).toBe("bytes");
    expect(head.headers.get("content-length")).toBe("9");
    const partial = await request(url, { headers: { ...headers, range: "bytes=1-3" } });
    expect(partial.status).toBe(206);
    expect(partial.headers.get("content-range")).toBe("bytes 1-3/9");
    expect(await partial.text()).toBe("eco");
    expect((await request(url, { headers: { ...headers, range: "bytes=100-" } })).status).toBe(416);
    expect(await (await request(url, { headers })).text()).toBe("recording");
    expect(scan).toHaveBeenCalledTimes(1);
});

it("requires confirmation and only deletes the selected recording, refreshing counts without clearing Spotify errors", async () => {
    const { request, headers, url, details, remove, audio } = await audioFixture();
    const index = join(dir, "state.json");
    const before = readFileSync(index, "utf8");
    writeFileSync(join(audio, "another.mp3"), "unrelated");
    await monitor.refresh();
    expect((await details()).disk.unreferenced).toBe(2);
    expect((await request(url, { method: "DELETE", headers, body: '{"confirm":"true"}' })).status).toBe(400);
    for (const name of ["../state.json", episode.filename, "another.mp3"]) {
        expect((await remove("/api/unreferenced-audio/" + encodeURIComponent(name))).status).toBe(409);
    }
    expect((await remove()).status).toBe(204);
    const result = await details();
    expect(result.disk.unreferenced).toBe(1);
    expect(result.disk.unreferencedFiles).toMatchObject([{ filename: "another.mp3" }]);
    expect(result.providers).toContainEqual(expect.objectContaining({ name: "spotify", status: "error" }));
    expect((await remove()).status).toBe(409);
    expect(readFileSync(index, "utf8")).toBe(before);
    expect(readdirSync(audio).sort()).toEqual(["another.mp3", episode.filename]);
    expect(readFileSync(join(audio, episode.filename), "utf8")).toBe("episode");
    expect(readFileSync(join(audio, "another.mp3"), "utf8")).toBe("unrelated");
});

it("can explicitly remove an empty orphan and refreshes the last warning without removing the audio folder", async () => {
    const { request, headers, remove, path, details, audio } = await audioFixture();
    writeFileSync(path, "");
    await monitor.refresh();
    const [file] = (await details()).disk.unreferencedFiles;
    const url = "/api/unreferenced-audio/" + file.reviewId;
    expect((await request(url, { headers })).status).toBe(409);
    expect((await remove(url)).status).toBe(204);
    expect((await details()).disk).toMatchObject({ unreferenced: 0, unreferencedFiles: [], empty: 0 });
    expect(readdirSync(audio)).toEqual([episode.filename]);
});

it.each(["replaced", "modified", "linked", "symlink", "linked directory", "referenced", "missing index", "corrupt index", "restore"])(
    "refuses stale previews and deletions after a change since the scan (%s)", async change => {
        const { request, headers, url, remove, path, filename, audio } = await audioFixture();
        const saved = join(dir, "saved.mp3");
        const index = join(dir, "state.json");
        if (change === "replaced") {
            const { mtime } = statSync(path);
            renameSync(path, saved);
            writeFileSync(path, "different");
            utimesSync(path, mtime, mtime);
        } else if (change === "modified") {
            writeFileSync(path, "new contents");
        } else if (change === "linked") {
            linkSync(path, saved);
            await monitor.refresh();
        } else if (change === "symlink") {
            rmSync(path);
            symlinkSync(join(audio, episode.filename), path);
        } else if (change === "linked directory") {
            renameSync(audio, join(dir, "original"));
            symlinkSync(join(dir, "original"), audio);
        } else if (change === "restore") {
            writeFileSync(state.journalPath, '{"phase":"review"}');
        } else if (change === "referenced") {
            state.addProcessed({ ...episode, filename, bookmarkId: "new" });
        } else if (change === "missing index") {
            rmSync(index);
        } else {
            writeFileSync(index, "{");
        }
        const before = readFileSync(path, "utf8");
        for (const res of [await request(url, { headers }), await remove()]) {
            expect(res.status).toBe(409);
            expect(await res.text()).not.toContain(dir);
        }
        expect(readFileSync(path, "utf8")).toBe(before);
    },
);

it("blocks deletion during queued work, partial scans and storage problems", async () => {
    const { remove, path } = await audioFixture();
    let release!: () => void;
    const busy = enqueueWork(() => new Promise<void>(resolve => { release = resolve; }));
    try {
        expect((await remove()).status).toBe(409);
    } finally {
        release();
        await busy;
    }
    for (const flags of [{ truncated: true, missing: null }, { writable: false }]) {
        scan.mockImplementationOnce(async (dir, refs) => ({ ...await inspectStorage(dir, refs), ...flags }));
        await monitor.refresh();
        expect((await remove()).status).toBe(409);
    }
    expect(readFileSync(path, "utf8")).toBe("recording");
});

it("counts files without changing them, following symlinks or reporting false missing files on truncation", async () => {
    const audio = join(dir, "audio");
    mkdirSync(audio);
    writeFileSync(join(audio, "saved.mp3"), "audio");
    writeFileSync(join(audio, "empty.mp3"), "");
    writeFileSync(join(audio, "extra.mp3"), "other");
    writeFileSync(join(audio, "skip.txt"), "skip");
    symlinkSync(join(audio, "saved.mp3"), join(audio, "link.mp3"));
    const files = readdirSync(audio);
    const names = new Set(["saved.mp3", "empty.mp3", "missing.mp3", "link.mp3"]);
    expect(await inspectStorage(dir, names)).toMatchObject({
        missing: 2, empty: 1, unreferenced: 1, libraryBytes: 5, truncated: false, freeBytes: expect.any(Number),
    });
    expect(await inspectStorage(dir, names, 2)).toMatchObject({ truncated: true, missing: null });
    const partial = await inspectStorage(dir, new Set(), 4);
    expect(partial).toMatchObject({ truncated: true, missing: null });
    expect(partial.unreferencedFiles.length).toBeGreaterThan(0);
    expect(partial.unreferencedFiles).toHaveLength(partial.unreferenced!);
    expect(readdirSync(audio)).toEqual(files);
    expect(readFileSync(join(audio, "saved.mp3"), "utf8")).toBe("audio");
});

it("counts queued and running work and shares an in-flight storage check", async () => {
    let finish!: () => void;
    const first = enqueueWork(() => new Promise<void>(resolve => { finish = resolve; }));
    const second = enqueueWork(async () => {});
    await Promise.resolve();
    try {
        await Promise.all([monitor.refresh(), monitor.refresh()]);
        expect(scan).toHaveBeenCalledOnce();
        expect(monitor.snapshot().diagnostics.jobs).toEqual({ queued: 1, running: 1 });
    } finally {
        finish();
        await Promise.all([first, second]);
    }
    expect(monitor.snapshot().diagnostics.jobs).toEqual({ queued: 0, running: 0 });
});

it("rechecks the library after a concurrent import and reports storage transitions after any refresh", async () => {
    const blocked: boolean[] = [];
    monitor.onStorageChange = () => blocked.push(monitor.storageBlocked);
    const completed = monitor.refresh();
    state.addProcessed(episode);
    scan.mockResolvedValueOnce({ ...okDisk, freeBytes: 0, writable: false });
    monitor.libraryChanged();
    await completed;
    await monitor.refresh();
    expect(monitor.snapshot().summary).toMatchObject({ episodeCount: 1, status: "unhealthy" });
    expect(blocked).toEqual([true]);
    await monitor.refresh();
    expect(monitor.snapshot().summary.status).toBe("ok");
    expect(blocked).toEqual([true, false]);
});

it("keeps admin and liveness available with a damaged library, and blocks writes until recovery", async () => {
    const path = join(dir, "state.json");
    writeFileSync(path, "broken state");
    await monitor.refresh();
    const request = await start();
    const login = await request("/api/admin/login", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test-password" }),
    });
    const headers = { cookie: login.headers.get("set-cookie")!.split(";")[0] };
    expect((await request("/healthz")).status).toBe(200);
    expect(await (await request("/api/health", { headers })).json()).toMatchObject({
        status: "unhealthy", diagnostics: { recoveryMode: true },
    });
    expect(await (await request("/api/onboarding/status", { headers })).json()).toMatchObject({ runnable: false });
    expect((await request("/api/trigger", { headers, method: "POST" })).status).toBe(409);
    expect(launch).not.toHaveBeenCalled();
    expect(readFileSync(path, "utf8")).toBe("broken state");
    writeFileSync(path, JSON.stringify({ processedBookmarks: {}, lastRun: null }));
    await monitor.refresh();
    expect(await (await request("/api/health", { headers })).json()).toMatchObject({
        status: "ok", diagnostics: { recoveryMode: false },
    });
    expect(await (await request("/api/onboarding/status", { headers })).json()).toMatchObject({ runnable: true });
});

it("reports an interrupted child once, without double counting a worker that saved its own report", async () => {
    const crashed = new ImportRunner(async () => { throw Error("worker stopped"); }, state);
    await crashed.start({ kind: "scheduled" });
    await monitor.refresh();
    expect(monitor.snapshot().summary.imports).toMatchObject({ status: "unhealthy", consecutiveFailures: 1 });
    const failed = new ImportRunner(async () => {
        state.recordImport({ ...run, status: "failed", problem: "List unavailable" });
        throw Error("failed");
    }, state);
    await failed.start({ kind: "scheduled" });
    await monitor.refresh();
    expect(monitor.snapshot().summary.imports.consecutiveFailures).toBe(2);
    expect(state.getImportHistory()).toHaveLength(2);
});
