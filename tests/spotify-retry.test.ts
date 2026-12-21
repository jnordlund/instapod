import { secureAdminCredentials } from "../src/admin-credentials.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import express from "express";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.js";
import { StateManager } from "../src/state.js";
import { SpotifyRetryManager } from "../src/spotify-retry.js";
import {
    checkSpotifyEpisodeStatus, deleteSpotifyEpisode, listSpotifyEpisodes, resolveSpotifyShowId, uploadEpisodeToSpotify,
} from "../src/spotify.js";
import { enqueueWork, isWorkPending } from "../src/work-queue.js";
import { createAdminRouter } from "../src/admin.js";
import { ImportRunner } from "../src/scheduler.js";

vi.mock("../src/spotify.js", async importOriginal => ({
    ...await importOriginal<typeof import("../src/spotify.js")>(),
    uploadEpisodeToSpotify: vi.fn(),
    checkSpotifyEpisodeStatus: vi.fn(),
    resolveSpotifyShowId: vi.fn(),
    listSpotifyEpisodes: vi.fn(),
    deleteSpotifyEpisode: vi.fn(),
}));

const testAdmin = secureAdminCredentials({ password: "test-password", allowed_cidrs: [] });

const dirs: string[] = [];
afterEach(async () => {
    await enqueueWork(async () => {});
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    vi.resetAllMocks();
});

// Exercise the real Express middleware and routes without requiring a listening port.
async function request(app: ReturnType<typeof express>, url: string, method = "GET", cookie = "", body = {}) {
    const req = new IncomingMessage(new Socket());
    req.url = url;
    req.method = method;
    req.headers = { host: "localhost", cookie };
    Object.assign(req, { body });
    const chunks: Buffer[] = [];
    const socket = new Socket();
    socket._write = (chunk, _encoding, done) => { chunks.push(Buffer.from(chunk)); done(); };
    socket._writev = (entries, done) => {
        for (const entry of entries) chunks.push(Buffer.from(entry.chunk));
        done();
    };
    const res = new ServerResponse(req);
    res.assignSocket(socket);
    await new Promise<void>((resolve, reject) => {
        res.once("finish", resolve);
        res.once("error", reject);
        app(req, res);
    });
    const text = Buffer.concat(chunks).toString().split("\r\n\r\n").slice(1).join("\r\n\r\n");
    return { status: res.statusCode, headers: res.getHeaders(), text,
        body: String(res.getHeader("content-type")).includes("application/json") && text ? JSON.parse(text) : undefined };
}

function setup() {
    const dir = mkdtempSync(join(tmpdir(), "instapod-spotify-retry-"));
    dirs.push(dir);
    writeFileSync(join(dir, "config.yaml"), "{}");
    const config = loadConfig(join(dir, "config.yaml"), { mode: "draft" });
    config.data_dir = dir;
    config.spotify_upload = { enabled: true, cli_path: "save-to-spotify", language: "sv", wait_for_ready: false };
    config.admin = structuredClone(testAdmin);
    mkdirSync(join(dir, "audio"));
    writeFileSync(join(dir, "audio", "123.mp3"), "existing audio");
    const state = new StateManager(dir);
    state.addProcessed({ bookmarkId: "123", filename: "123.mp3", title: "Saved title", source: "example.com", duration: 60, pubDate: "2026-01-01T00:00:00Z", spotify: { error: "Upload timed out" } });
    return { config, state, dir, retries: new SpotifyRetryManager(() => config, state) };
}

function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>(done => { resolve = done; });
    return { promise, resolve };
}

describe("Spotify retries", () => {
    it("reopens the same error after a status retry and rejects stale or concurrent reviews", async () => {
        const { config, state } = setup();
        const error = "Still processing";
        state.updateSpotify("123", { episodeId: "remote", error });
        const app = express();
        app.use(createAdminRouter(() => config, () => {}, state, new ImportRunner()));
        const login = await request(app, "/api/admin/login", "POST", "", { password: "test-password" });
        const cookie = String(login.headers["set-cookie"]).split(";")[0];
        const read = async () => (await request(app, "/api/episodes", "GET", cookie)).body[0];
        const count = async () => (await request(app, "/api/health", "GET", cookie)).body.diagnostics.spotifyErrors;
        const path = "/api/episodes/123/spotify/";
        const handle = (reviewId: string) => request(app, path + "handle", "POST", cookie, { reviewId });
        const first = await read();
        expect((await handle(first.spotifyReviewId)).status).toBe(204);
        expect(await count()).toBe(0);
        expect((await read()).spotifyReviewId).toBeUndefined();
        expect(checkSpotifyEpisodeStatus).not.toHaveBeenCalled();
        vi.mocked(checkSpotifyEpisodeStatus).mockResolvedValueOnce((await read()).spotify);
        expect((await request(app, path + "retry", "POST", cookie)).status).toBe(202);
        await enqueueWork(async () => {});
        const second = await read();
        expect(second.spotify.error).toBe(error);
        expect(second.spotify.errorHandledAt).toBeUndefined();
        expect(second.spotifyReviewId).not.toBe(first.spotifyReviewId);
        expect(await count()).toBe(1);
        expect((await handle(first.spotifyReviewId)).status).toBe(409);
        const gate = deferred();
        void enqueueWork(() => gate.promise);
        vi.mocked(checkSpotifyEpisodeStatus).mockResolvedValueOnce({ episodeId: "remote" });
        try {
            expect((await request(app, path + "retry", "POST", cookie)).status).toBe(202);
            expect((await handle(second.spotifyReviewId)).status).toBe(409);
        } finally { gate.resolve(); }
        await enqueueWork(async () => {});
        expect(await count()).toBe(0);
        expect(uploadEpisodeToSpotify).not.toHaveBeenCalled();
        expect(deleteSpotifyEpisode).not.toHaveBeenCalled();
    });

    it("prevents a queued retry from uploading after the library index disappears", async () => {
        const { retries, dir } = setup();
        const gate = deferred();
        void enqueueWork(() => gate.promise);
        retries.request("123", true);
        unlinkSync(join(dir, "state.json"));
        gate.resolve();
        await enqueueWork(async () => {});
        expect(uploadEpisodeToSpotify).not.toHaveBeenCalled();
        expect(deleteSpotifyEpisode).not.toHaveBeenCalled();
        expect(retries.getJob("123")).toBeUndefined();
    });

    it("requires explicit duplicate-risk confirmation before retrying an upload with no remote ID", () => {
        const { retries } = setup();
        expect(() => retries.request("123", false)).toThrow("could create a duplicate");
        expect(uploadEpisodeToSpotify).not.toHaveBeenCalled();
        expect(retries.getJob("123")).toBeUndefined();
    });

    it("reuses saved audio and metadata, preserving episode identity and the last pipeline run", async () => {
        const { retries, config, state, dir } = setup();
        const before = state.getProcessedBookmarks()[0];
        const lastRun = state.getLastRun();
        vi.mocked(uploadEpisodeToSpotify).mockResolvedValue({ episodeId: "remote", uploadedAt: "2026-11-12T10:00:00Z" });
        retries.request("123", true);
        await enqueueWork(async () => {});
        expect(uploadEpisodeToSpotify).toHaveBeenCalledWith(config, { filePath: join(dir, "audio", "123.mp3"), title: before.title, source: before.source });
        expect(state.getProcessedBookmarks()).toEqual([{ ...before, spotify: { episodeId: "remote", uploadedAt: "2026-11-12T10:00:00Z" } }]);
        expect(state.getLastRun()).toBe(lastRun);
        expect(retries.getJob("123")).toBeUndefined();
    });

    it.each(["episodeId", "episodeUri"] as const)("checks status for a known %s without uploading or requiring audio", async field => {
        const { retries, config, state, dir } = setup();
        const spotify = { [field]: "known-episode", uploadedAt: "2026-11-01T00:00:00Z", error: "Status timeout" };
        state.updateSpotify("123", spotify);
        unlinkSync(join(dir, "audio", "123.mp3"));
        vi.mocked(checkSpotifyEpisodeStatus).mockResolvedValue({ [field]: "known-episode", uploadedAt: spotify.uploadedAt, readyStatus: "ready" });
        retries.request("123", false);
        await enqueueWork(async () => {});
        expect(checkSpotifyEpisodeStatus).toHaveBeenCalledWith(config, spotify);
        expect(uploadEpisodeToSpotify).not.toHaveBeenCalled();
        expect(state.getProcessedBookmarks()[0].spotify?.error).toBeUndefined();
    });

    it("queues behind pipeline work, prevents repeated clicks, and reads current config and state after the pipeline completes", async () => {
        const { retries, config, state, dir } = setup();
        const gate = deferred();
        const pipeline = enqueueWork(async () => { await gate.promise; });
        try {
            retries.request("123", true);
            expect(retries.getJob("123")?.status).toBe("queued");
            expect(() => retries.request("123", true)).toThrow("already queued or running");
            expect(uploadEpisodeToSpotify).not.toHaveBeenCalled();
            config.spotify_upload!.show_id = "current-show";
            const childState = new StateManager(dir);
            childState.addProcessed({ bookmarkId: "456", filename: "456.mp3", title: "New pipeline episode", source: "", duration: 20, pubDate: "2026-11-12T00:00:00Z" });
            vi.mocked(uploadEpisodeToSpotify).mockResolvedValue({ episodeId: "remote" });
        } finally { gate.resolve(); }
        await pipeline;
        await enqueueWork(async () => {});
        expect(vi.mocked(uploadEpisodeToSpotify).mock.calls[0][0].spotify_upload?.show_id).toBe("current-show");
        expect(state.getProcessedBookmarks()).toHaveLength(2);
        expect(isWorkPending()).toBe(false);
    });

    it("does not issue a queued upload after a remote ID has been saved", async () => {
        const { state, retries } = setup();
        const gate = deferred();
        void enqueueWork(() => gate.promise);
        retries.request("123", true);
        state.updateSpotify("123", { episodeId: "already-uploaded", error: "Still processing" });
        gate.resolve();
        await enqueueWork(async () => {});
        expect(uploadEpisodeToSpotify).not.toHaveBeenCalled();
        expect(state.getProcessedBookmarks()[0].spotify?.episodeId).toBe("already-uploaded");
    });

    it("revalidates configuration after waiting and saves failures for another attempt", async () => {
        const { retries, config, state } = setup();
        const gate = deferred();
        void enqueueWork(() => gate.promise);
        retries.request("123", true);
        config.spotify_upload!.enabled = false;
        gate.resolve();
        await enqueueWork(async () => {});
        expect(uploadEpisodeToSpotify).not.toHaveBeenCalled();
        expect(state.getProcessedBookmarks()[0].spotify?.error).toContain("Enable Spotify uploads");
        config.spotify_upload!.enabled = true;
        vi.mocked(uploadEpisodeToSpotify).mockRejectedValue(new Error("Authentication expired"));
        retries.request("123", true);
        await enqueueWork(async () => {});
        expect(state.getProcessedBookmarks()[0].spotify?.error).toBe("Authentication expired");
        expect(retries.getJob("123")).toBeUndefined();
    });

    it("rejects missing episodes/audio, disabled or missing CLI configuration, and successful episodes", () => {
        const { retries, config, state, dir } = setup();
        expect(() => retries.request("missing", true)).toThrow("Episode not found");
        config.spotify_upload!.enabled = false;
        expect(() => retries.request("123", true)).toThrow("Enable Spotify uploads");
        config.spotify_upload!.enabled = true;
        config.spotify_upload!.cli_path = join(dir, "missing-cli");
        expect(() => retries.request("123", true)).toThrow("Install the Spotify CLI");
        config.spotify_upload!.cli_path = "save-to-spotify";
        unlinkSync(join(dir, "audio", "123.mp3"));
        expect(() => retries.request("123", true)).toThrow("audio file is missing");
        state.updateSpotify("123", { episodeId: "uploaded" });
        expect(() => retries.request("123", true)).toThrow("Only failed Spotify attempts");
    });

    it("authenticates requests, returns background progress, and protects queued/running audio from deletion", async () => {
        const { config, state } = setup();
        const app = express();
        app.use(createAdminRouter(() => config, () => {}, state, new ImportRunner()));
        const url = "/api/episodes/123/spotify/retry";
        expect((await request(app, url, "POST")).status).toBe(401);
        const login = await request(app, "/api/admin/login", "POST", "", { password: "test-password" });
        expect(login.status).toBe(200);
        const setCookie = login.headers["set-cookie"];
        const cookie = String(Array.isArray(setCookie) ? setCookie[0] : setCookie).split(";")[0];
        const page = await request(app, "/admin", "GET", cookie);
        expect(page.status).toBe(200);
        const scripts = [...page.text.matchAll(/<script>([\s\S]*?)<\/script>/g)];
        expect(scripts.length).toBeGreaterThan(0);
        for (const script of scripts) expect(() => new Function(script[1])).not.toThrow();
        expect((await request(app, url, "POST", cookie)).status).toBe(409);
        const gate = deferred();
        vi.mocked(uploadEpisodeToSpotify).mockImplementation(async () => { await gate.promise; return { episodeId: "remote" }; });
        try {
            const response = await request(app, url, "POST", cookie, { confirmDuplicateRisk: true });
            expect(response.status).toBe(202);
            const episodes = (await request(app, "/api/episodes", "GET", cookie)).body;
            expect(episodes[0].spotifyRetry).toEqual({ status: "running", mode: "upload" });
            expect((await request(app, url, "POST", cookie, { confirmDuplicateRisk: true })).status).toBe(409);
            expect((await request(app, "/api/episodes/123", "DELETE", cookie)).status).toBe(409);
        } finally { gate.resolve(); }
        await enqueueWork(async () => {});
        const episodes = (await request(app, "/api/episodes", "GET", cookie)).body;
        expect(episodes[0].spotifyRetry).toBeUndefined();
        expect(episodes[0].spotify).toEqual({ episodeId: "remote" });
    });
});

function fullShow() {
    const fixture = setup();
    const { config, state, dir } = fixture;
    config.spotify_upload!.episode_limit = 30;
    config.spotify_upload!.show_id = "spotify:show:target";
    vi.mocked(resolveSpotifyShowId).mockResolvedValue("target");
    const episodes = Array.from({ length: 30 }, (_, i) => ({
        id: String(i), title: "Episode " + i, createdAt: new Date(Date.UTC(2026, 0, i + 1)).toISOString(),
    })).reverse();
    vi.mocked(listSpotifyEpisodes).mockResolvedValue(episodes);
    vi.mocked(uploadEpisodeToSpotify).mockResolvedValue({ episodeId: "replacement" });
    // 0 was uploaded outside Instapod. 1 belongs to another show. 2 predates saved show IDs.
    for (const id of ["1", "2", "3"]) {
        writeFileSync(join(dir, "audio", id + ".mp3"), "audio");
        state.addProcessed({
            bookmarkId: id, filename: id + ".mp3", title: "Local " + id, source: "test", duration: 1,
            pubDate: "2025-01-01T00:00:00Z",
            spotify: id === "2" ? { episodeUri: "spotify:episode:2" } :
                { episodeId: id, showId: id === "1" ? "other" : "spotify:show:target" },
        });
    }
    const spotify = (id: string) => state.getProcessedBookmarks().find(ep => ep.bookmarkId === id)?.spotify;
    return { ...fixture, episodes, spotify };
}

describe("Spotify show capacity", () => {
    const approval = { showId: "target", episodeId: "2" };
    const pending = { awaitingApproval: true, showId: "target" };
    const drain = () => enqueueWork(async () => {});

    it("persists the in-progress replacement and consumes approval before remote deletion", async () => {
        const { state, retries, dir, episodes } = fullShow();
        state.updateSpotify("123", pending);
        const gate = deferred();
        const entered = deferred();
        vi.mocked(deleteSpotifyEpisode).mockImplementationOnce(async () => {
            entered.resolve();
            await gate.promise;
        });
        vi.mocked(listSpotifyEpisodes).mockResolvedValueOnce(episodes).mockResolvedValue(episodes.filter(ep => ep.id !== "2"));
        retries.request("123", false, approval);
        try {
            await entered.promise;
            const checkpoint = new StateManager(dir).getProcessedBookmarks().find(ep => ep.bookmarkId === "123");
            expect(checkpoint?.spotify).toEqual({ uploading: true });
        } finally {
            gate.resolve();
            await drain();
        }
        expect(deleteSpotifyEpisode).toHaveBeenCalledOnce();
        expect(uploadEpisodeToSpotify).toHaveBeenCalledOnce();
    });

    it("reports live capacity only to admins and waits for a separate approval even after retry confirmation", async () => {
        const { config, state, spotify } = fullShow();
        const app = express();
        app.use(createAdminRouter(() => config, () => {}, state, new ImportRunner()));
        expect((await request(app, "/api/spotify/capacity")).status).toBe(401);
        expect(listSpotifyEpisodes).not.toHaveBeenCalled();
        const login = await request(app, "/api/admin/login", "POST", "", { password: "test-password" });
        const cookie = String(login.headers["set-cookie"]).split(";")[0];
        const capacity = await request(app, "/api/spotify/capacity", "GET", cookie);
        expect(capacity.body).toMatchObject({ count: 30, limit: 30, oldest: { id: "2" }, autoDelete: false });
        const url = "/api/episodes/123/spotify/retry";
        expect((await request(app, url, "POST", cookie, { confirmDuplicateRisk: true })).status).toBe(202);
        await drain();
        expect(spotify("123")).toEqual(pending);
        expect((await request(app, url, "POST", cookie, { confirmDuplicateRisk: true })).status).toBe(409);
        expect((await request(app, url, "POST", cookie, { approval: { ...approval, showId: "other" } })).status).toBe(409);
        expect(deleteSpotifyEpisode).not.toHaveBeenCalled();
        expect(uploadEpisodeToSpotify).not.toHaveBeenCalled();
    });

    it.each(["manual", "automatic"])("removes exactly one owned Spotify copy in %s mode, preserving local episodes", async mode => {
        const { config, retries, episodes, state, spotify, dir } = fullShow();
        const lastRun = state.getLastRun();
        config.spotify_upload!.auto_delete_oldest = mode === "automatic";
        if (mode === "manual") state.updateSpotify("123", pending);
        vi.mocked(listSpotifyEpisodes).mockResolvedValueOnce(episodes).mockResolvedValue(episodes.filter(ep => ep.id !== "2"));
        retries.request("123", mode === "automatic", mode === "manual" ? approval : undefined);
        await drain();
        expect(deleteSpotifyEpisode).toHaveBeenCalledTimes(1);
        expect(deleteSpotifyEpisode).toHaveBeenCalledWith(config, "2");
        expect(listSpotifyEpisodes).toHaveBeenCalledTimes(2);
        expect(spotify("2")).toMatchObject({ removedAt: expect.any(String), episodeUri: "spotify:episode:2" });
        expect(spotify("3")?.removedAt).toBeUndefined();
        expect(spotify("123")).toEqual({ episodeId: "replacement" });
        expect(state.getProcessedBookmarks()).toHaveLength(4);
        expect(state.getLastRun()).toBe(lastRun);
        expect(readFileSync(join(dir, "audio", "2.mp3"), "utf8")).toBe("audio");
        expect(uploadEpisodeToSpotify).toHaveBeenCalledTimes(1);
        expect(vi.mocked(uploadEpisodeToSpotify).mock.calls[0][0].spotify_upload?.show_id).toBe("target");
    });

    it("never transfers consent to another oldest episode, even if auto-delete was switched on", async () => {
        const { config, state, retries, spotify } = fullShow();
        state.updateSpotify("123", pending);
        config.spotify_upload!.auto_delete_oldest = true;
        retries.request("123", false, { ...approval, episodeId: "3" });
        await drain();
        expect(spotify("123")).toEqual(pending);
        expect(deleteSpotifyEpisode).not.toHaveBeenCalled();
        expect(uploadEpisodeToSpotify).not.toHaveBeenCalled();
    });

    it("uploads without deleting when a slot has opened while waiting", async () => {
        const { state, retries, episodes } = fullShow();
        state.updateSpotify("123", pending);
        vi.mocked(listSpotifyEpisodes).mockResolvedValue(episodes.slice(1));
        retries.request("123", false, approval);
        await drain();
        expect(deleteSpotifyEpisode).not.toHaveBeenCalled();
        expect(uploadEpisodeToSpotify).toHaveBeenCalledTimes(1);
    });

    it.each(["unowned", "undated", "over-limit", "empty-audio", "propagating"])("does not delete on %s input", async condition => {
        const { config, state, retries, episodes, spotify, dir } = fullShow();
        config.spotify_upload!.auto_delete_oldest = true;
        if (condition === "undated") episodes.find(ep => ep.id === "2")!.createdAt = "";
        if (condition === "unowned") episodes.forEach(ep => { ep.id = "foreign" + ep.id; });
        if (condition === "over-limit") episodes.push({ ...episodes[0], id: "extra" });
        if (condition === "empty-audio") writeFileSync(join(dir, "audio", "123.mp3"), "");
        if (condition === "propagating") state.updateSpotify("2", { episodeId: "2", removedAt: "2026-01-01" });
        retries.request("123", true);
        await drain();
        expect(spotify("123")?.error).toBeTruthy();
        expect(deleteSpotifyEpisode).not.toHaveBeenCalled();
        expect(uploadEpisodeToSpotify).not.toHaveBeenCalled();
    });

    it("does not upload after a failed deletion or delete another episode on upload failure", async () => {
        const { retries, state, episodes, config, spotify } = fullShow();
        config.spotify_upload!.auto_delete_oldest = true;
        vi.mocked(deleteSpotifyEpisode).mockRejectedValueOnce(new Error("Deletion failed"));
        retries.request("123", true);
        await drain();
        expect(uploadEpisodeToSpotify).not.toHaveBeenCalled();
        expect(spotify("2")?.removedAt).toBeUndefined();
        expect(spotify("123")?.error).toBe("Deletion failed");
        vi.mocked(listSpotifyEpisodes).mockResolvedValueOnce(episodes).mockResolvedValue(episodes.filter(ep => ep.id !== "2"));
        vi.mocked(uploadEpisodeToSpotify).mockRejectedValueOnce(new Error("Upload failed"));
        retries.request("123", true);
        await drain();
        expect(spotify("123")?.error).toBe("Upload failed");
        expect(spotify("2")?.removedAt).toBeTruthy();
        expect(state.getProcessedBookmarks()).toHaveLength(4);
        expect(deleteSpotifyEpisode).toHaveBeenCalledTimes(2);
    });
});
