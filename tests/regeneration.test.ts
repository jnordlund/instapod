import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isAudioFilename } from "../src/audio.js";
import { loadConfig } from "../src/config.js";
import { InstapaperClient } from "../src/instapaper.js";
import { RegenerationError, RegenerationManager } from "../src/regeneration.js";
import { uploadWithSpotifyCapacity } from "../src/spotify-capacity.js";
import { StateManager } from "../src/state.js";
import { translateText, translateTitle } from "../src/translator.js";
import { synthesize } from "../src/tts.js";
import { DEFAULT_OPENAI_TTS } from "../src/tts-config.js";
import { enqueueWork } from "../src/work-queue.js";

vi.mock("../src/tts.js", () => ({ synthesize: vi.fn() }));
vi.mock("../src/translator.js", () => ({ translateText: vi.fn(), translateTitle: vi.fn() }));
vi.mock("../src/spotify-capacity.js", () => ({ uploadWithSpotifyCapacity: vi.fn() }));

const drain = () => enqueueWork(async () => {});
const dirs: string[] = [];
afterEach(async () => {
    await drain();
    vi.restoreAllMocks();
    vi.resetAllMocks();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup() {
    const dir = mkdtempSync(join(tmpdir(), "instapod-regeneration-"));
    dirs.push(dir);
    const path = join(dir, "config.yaml");
    writeFileSync(path, "{}");
    const config = loadConfig(path, { mode: "draft" });
    config.data_dir = dir;
    config.instapaper = { consumer_key: "test", consumer_secret: "test", username: "test", password: "test" };
    config.feed.language = "en-GB";
    config.translation.api_key = "";
    config.tts = { provider: "edge-tts", voice: "sv-SE-SofieNeural", rate: "+5%", pitch: "+1Hz",
        openai: { ...DEFAULT_OPENAI_TTS, api_base: "https://tts.example.test/v1", api_key: "private" } };
    config.spotify_upload!.enabled = true;
    const audio = join(dir, "audio");
    mkdirSync(audio);
    writeFileSync(join(audio, "old.mp3"), "original audio");
    const state = new StateManager(dir);
    const episode = {
        bookmarkId: "123", filename: "old.mp3", title: "My edited title", source: "Publisher",
        duration: 10, pubDate: "2026-01-01T00:00:00Z", originalUrl: "https://example.test/article",
        spotify: { episodeId: "published", uploadedAt: "2026-01-01T00:01:00Z" },
    };
    state.addProcessed(episode);
    const fetchText = vi.spyOn(InstapaperClient.prototype, "getBookmarkText").mockResolvedValue("<p>Fresh <b>text</b></p>");
    vi.mocked(synthesize).mockImplementation(async (_text, file) => {
        writeFileSync(file, "new audio");
        return 42;
    });
    return { audio, state, config, episode, fetchText, manager: new RegenerationManager(() => config, state) };
}

describe("episode narration", () => {
    it("fetches fresh text and replaces only the local audio using the current title, source and Edge voice override", async () => {
        const { manager, state, config, audio, episode, fetchText } = setup();
        const before = structuredClone(config);
        const voice = "en-GB-SoniaNeural";
        expect(manager.request("123", ` ${voice} `)).toEqual({ status: "queued", voice });
        expect(manager.isBusy("123")).toBe(true);
        expect(() => manager.request("123", voice)).toThrow(expect.objectContaining({ statusCode: 409 }));
        await drain();

        expect(fetchText).toHaveBeenCalledExactlyOnceWith("123");
        expect(translateText).not.toHaveBeenCalled();
        expect(manager.getJob("123")).toEqual({ status: "completed", voice });
        expect(manager.isBusy("123")).toBe(false);
        const [saved] = state.getProcessedBookmarks();
        expect(isAudioFilename(saved.filename)).toBe(true);
        expect(saved.filename).not.toBe(episode.filename);
        expect(saved.filename).toMatch(/^123-narration-/);
        expect(synthesize).toHaveBeenCalledExactlyOnceWith(
            "An article from Publisher. My edited title.\n\nFresh text", join(audio, saved.filename), { ...before.tts, voice });
        expect(saved).toEqual({ ...episode, legacyFilename: episode.filename, filename: saved.filename, duration: 42, voice });
        expect(readdirSync(audio)).toEqual([saved.filename]);
        expect(readFileSync(join(audio, saved.filename), "utf8")).toBe("new audio");
        expect(config).toEqual(before);

        manager.request("123", voice);
        await drain();
        expect(fetchText).toHaveBeenCalledTimes(2);
        const [next] = state.getProcessedBookmarks();
        expect(next.filename).not.toBe(saved.filename);
        expect(readdirSync(audio)).toEqual([next.filename]);
        expect(uploadWithSpotifyCapacity).not.toHaveBeenCalled();
    });

    it("uses the current configuration after waiting, translating only the body and preserving the explicit TTS API mode", async () => {
        const { manager, state, config, fetchText } = setup();
        vi.mocked(translateText).mockResolvedValue("Översatt text");
        const voice = "custom voice";
        const pipeline = enqueueWork(async () => {
            expect(fetchText).not.toHaveBeenCalled();
            state.updateProcessedTitle("123", "Min egen titel");
            config.translation.api_key = "translate";
            config.translation.target_language = "svenska";
            config.tts.provider = "openai";
            config.tts.openai!.api_mode = "realtime";
        });
        manager.request("123", voice);
        await pipeline;
        await drain();
        expect(translateTitle).not.toHaveBeenCalled();
        expect(translateText).toHaveBeenCalledExactlyOnceWith("Fresh text", config.translation, expect.anything());
        expect(synthesize).toHaveBeenCalledExactlyOnceWith("En artikel från Publisher. Min egen titel.\n\nÖversatt text",
            expect.any(String), { ...config.tts, openai: { ...config.tts.openai, voice } });
        expect(config.tts.openai!.voice).toBe("alloy");
        expect(state.getProcessedBookmarks()[0]).toMatchObject({ title: "Min egen titel", voice });
    });

    it("rejects unknown episodes, unsafe filenames, invalid voices and invalid TTS configuration synchronously", () => {
        const { manager, state, config, episode, fetchText } = setup();
        expect(() => manager.request("unknown", "voice")).toThrow(expect.objectContaining({ statusCode: 404 }));
        for (const voice of [null, 123, ["voice"], { api_base: "https://example.test" }, "", "  ",
            "a".repeat(129), "voice\nname", '"><voice', "https://example.test"]) {
            expect(() => manager.request("123", voice)).toThrow(expect.objectContaining({ statusCode: 400 }));
        }
        config.tts.provider = "openai";
        config.tts.openai!.api_base = "file:///tmp";
        expect(() => manager.request("123", "voice")).toThrow(RegenerationError);
        config.tts.openai!.api_base = "https://example.test";
        state.addProcessed({ ...episode, filename: "../other.mp3" });
        expect(() => manager.request("123", "voice")).toThrow("Invalid audio filename");
        state.addProcessed({ ...episode, bookmarkId: "../other" });
        expect(() => manager.request("../other", "voice")).toThrow("Invalid bookmark ID");
        expect(manager.getJob("123")).toBeUndefined();
        expect(fetchText).not.toHaveBeenCalled();
    });

    it.each(["removed", "replaced", "invalid config"])("does no remote work if %s while queued", async reason => {
        const { manager, state, config, fetchText, episode } = setup();
        manager.request("123", "voice");
        if (reason === "removed") state.removeProcessed("123");
        if (reason === "replaced") state.addProcessed({ ...episode, filename: "replacement.mp3" });
        if (reason === "invalid config") config.tts.rate = "";
        await drain();
        expect(manager.getJob("123")?.status).toBe("failed");
        expect(fetchText).not.toHaveBeenCalled();
        expect(synthesize).not.toHaveBeenCalled();
    });

    it.each(["fetch", "empty article", "translation", "empty translation", "TTS", "empty file", "missing file", "invalid duration", "state write"])(
        "keeps the previous episode and allows retry after a failed %s", async reason => {
            const { manager, state, config, audio, episode, fetchText } = setup();
            const failure = new Error("sensitive provider details");
            if (reason === "fetch") fetchText.mockRejectedValueOnce(failure);
            if (reason === "empty article") fetchText.mockResolvedValueOnce("<img src='x'>");
            if (reason.includes("translation")) {
                config.translation.api_key = "key";
                if (reason === "translation") vi.mocked(translateText).mockRejectedValueOnce(failure);
                else vi.mocked(translateText).mockResolvedValueOnce("  ");
            }
            if (reason === "missing file") vi.mocked(synthesize).mockResolvedValueOnce(10);
            if (reason === "TTS" || reason === "empty file" || reason === "invalid duration") {
                vi.mocked(synthesize).mockImplementationOnce(async (_text, file) => {
                    writeFileSync(file, reason === "empty file" ? "" : "partial");
                    if (reason === "TTS") throw failure;
                    return reason === "invalid duration" ? NaN : 10;
                });
            }
            if (reason === "state write") vi.spyOn(state, "replaceAudio").mockImplementationOnce(() => { throw failure; });
            manager.request("123", "voice");
            await drain();
            expect(manager.getJob("123")).toMatchObject({ status: "failed", error: expect.any(String) });
            expect(manager.getJob("123")!.error).not.toContain(failure.message);
            if (reason === "empty article") expect(manager.getJob("123")!.error).toContain("readable text");
            expect(manager.isBusy("123")).toBe(false);
            expect(state.getProcessedBookmarks()).toEqual([episode]);
            expect(readdirSync(audio)).toEqual(["old.mp3"]);
            expect(readFileSync(join(audio, "old.mp3"), "utf8")).toBe("original audio");
            config.translation.api_key = "";
            manager.request("123", "retry");
            await drain();
            expect(manager.getJob("123")).toEqual({ status: "completed", voice: "retry" });
        });

    it.each(["delete", "edit", "replace"])("discards new audio after a concurrent %s during synthesis", async change => {
        const { manager, state, audio, episode } = setup();
        let resume!: () => void;
        const pause = new Promise<void>(resolve => { resume = resolve; });
        vi.mocked(synthesize).mockImplementationOnce(async (_text, file) => {
            writeFileSync(file, "new");
            await pause;
            return 25;
        });
        manager.request("123", "voice");
        try {
            await vi.waitFor(() => expect(synthesize).toHaveBeenCalledOnce(), { interval: 1 });
            expect(manager.getJob("123")?.status).toBe("running");
            expect(() => manager.request("123", "duplicate")).toThrow(expect.objectContaining({ statusCode: 409 }));
            expect(readFileSync(join(audio, "old.mp3"), "utf8")).toBe("original audio");
            expect(state.getProcessedBookmarks()).toEqual([episode]);
            if (change === "delete") state.removeProcessed("123");
            if (change === "edit") state.updateProcessedTitle("123", "Changed");
            if (change === "replace") state.addProcessed({ ...episode, filename: "other.mp3" });
        } finally { resume(); }
        await drain();
        expect(manager.getJob("123")?.status).toBe("failed");
        expect(readdirSync(audio)).toEqual(["old.mp3"]);
        const [latest] = state.getProcessedBookmarks();
        if (change === "delete") expect(latest).toBeUndefined();
        if (change === "edit") expect(latest).toEqual({ ...episode, title: "Changed" });
        if (change === "replace") expect(latest).toEqual({ ...episode, filename: "other.mp3" });
    });

    it("does not remove an old file that another episode still uses", async () => {
        const { manager, state, audio, episode } = setup();
        state.addProcessed({ ...episode, bookmarkId: "456" });
        manager.request("123", "voice");
        await drain();
        expect(manager.getJob("123")?.status).toBe("completed");
        expect(readFileSync(join(audio, "old.mp3"), "utf8")).toBe("original audio");
    });
});

it.each([false, true])("keeps old and current RSS links usable across voice changes and restarts (protected %s)", async enabled => {
    const { config, state, manager, episode, audio } = setup();
    const { createServer } = await import("../src/server.js");
    const { ImportRunner } = await import("../src/scheduler.js");
    const token = "private_test_token_123";
    config.feed_access = { enabled, token };
    const prefix = enabled ? "/" + token : "";
    async function start() {
        const app = createServer(config, new StateManager(config.data_dir), new ImportRunner());
        const server = app.listen(0, "127.0.0.1");
        await once(server, "listening");
        config.server.base_url = "http://127.0.0.1:" + (server.address() as import("node:net").AddressInfo).port;
        return server;
    }
    const get = (path: string, init?: RequestInit) => fetch(config.server.base_url + path, init);
    const feed = async () => (await get(prefix + "/feed")).text();
    let server = await start();
    try {
        const initial = await feed();
        const link = new URL(initial.match(/enclosure url="([^"]+)"/)![1]).pathname;
        const legacy = prefix + "/audio/old.mp3";
        const tag = (await get(link, { method: "HEAD" })).headers.get("etag")!;
        expect(link).toBe(prefix + "/audio/episodes/123.mp3");
        expect(await (await get(legacy)).text()).toBe("original audio");
        vi.mocked(synthesize).mockRejectedValueOnce(Error("offline"));
        manager.request("123", "voice");
        await drain();
        expect(await (await get(link)).text()).toBe("original audio");
        for (const voice of ["new", "another"]) {
            manager.request("123", voice);
            await drain();
        }
        await new Promise<void>(resolve => server.close(() => resolve()));
        server = await start();
        const updated = await feed();
        expect(updated).toContain(link + '" length="9"');
        expect(updated).toContain('<guid isPermaLink="false">123</guid>');
        expect(updated).toContain(new Date(episode.pubDate).toUTCString());
        for (const path of [legacy, link]) {
            const head = await get(path, { method: "HEAD" });
            expect(head.headers.get("content-length")).toBe("9");
            expect(head.headers.get("content-type")).toContain("audio/mpeg");
            const current = head.headers.get("etag")!;
            expect(current).not.toBe(tag);
            const range = await get(path, { headers: { Range: "bytes=0-2", "If-Range": current } });
            expect(range.status).toBe(206);
            expect(await range.text()).toBe("new");
            expect((await get(path, { headers: { Range: "bytes=0-2", "If-Range": tag } })).status).toBe(200);
            expect((await get(path, {headers: {"If-None-Match":current},cache:"force-cache"})).status).toBe(304);
            if (enabled) expect((await get(path.slice(prefix.length))).status).toBe(404);
            expect((await get("/wrong-token-123456" + path.slice(prefix.length))).status).toBe(404);
        }
        state.removeProcessed("123");
        writeFileSync(join(audio, "old.mp3"), "orphan");
        expect((await get(legacy)).status).toBe(404);
        expect((await get(link)).status).toBe(404);
    } finally {
        await new Promise<void>(resolve => server.close(() => resolve()));
    }
});
