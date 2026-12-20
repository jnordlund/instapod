import { describe, it, expect, afterEach } from "vitest";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { StateManager } from "../src/state.js";

const episode = {
    bookmarkId: "1", title: "Original", source: "example.com",
    filename: "1.mp3", duration: 60, pubDate: "2026-01-01T00:00:00Z",
};

describe("StateManager", () => {
    let tempDir: string;

    afterEach(() => {
        if (tempDir) {
            rmSync(tempDir, { recursive: true, force: true });
        }
    });

    function createManager(): StateManager {
        tempDir = mkdtempSync(join(tmpdir(), "instapod-test-"));
        return new StateManager(tempDir);
    }

    it("starts with empty state", () => {
        const state = createManager();
        expect(state.getProcessedBookmarks()).toEqual([]);
        expect(state.getLastRun()).toBeNull();
    });

    it("tracks processed bookmarks", () => {
        const state = createManager();

        state.addProcessed({
            bookmarkId: "123",
            title: "Test",
            source: "example.com",
            filename: "123-test.mp3",
            duration: 60,
            pubDate: "2026-01-15T10:00:00Z",
        });

        expect(state.isProcessed("123")).toBe(true);
        expect(state.isProcessed("456")).toBe(false);
        expect(state.getProcessedBookmarks()).toHaveLength(1);
    });

    it("persists state across instances", () => {
        const state1 = createManager();
        const savedDir = tempDir; // Save before createManager creates new one

        state1.addProcessed({
            bookmarkId: "123",
            title: "Test",
            source: "example.com",
            filename: "123-test.mp3",
            duration: 60,
            pubDate: "2026-01-15T10:00:00Z",
        });

        // Create new instance pointing to same dir
        const state2 = new StateManager(savedDir);
        expect(state2.isProcessed("123")).toBe(true);
        expect(state2.getProcessedBookmarks()).toHaveLength(1);
    });

    it("sorts episodes by pubDate (newest first)", () => {
        const state = createManager();

        state.addProcessed({
            bookmarkId: "1",
            title: "Old",
            source: "a.com",
            filename: "1.mp3",
            duration: 30,
            pubDate: "2026-01-01T00:00:00Z",
        });

        state.addProcessed({
            bookmarkId: "2",
            title: "New",
            source: "b.com",
            filename: "2.mp3",
            duration: 60,
            pubDate: "2026-02-01T00:00:00Z",
        });

        const episodes = state.getProcessedBookmarks();
        expect(episodes[0].title).toBe("New");
        expect(episodes[1].title).toBe("Old");
    });

    it("updates a processed bookmark title", () => {
        const state = createManager();

        state.addProcessed({
            bookmarkId: "123",
            title: "Original",
            source: "example.com",
            filename: "123-original.mp3",
            duration: 60,
            pubDate: "2026-01-15T10:00:00Z",
        });

        const updated = state.updateProcessedTitle("123", "Edited title");
        expect(updated?.title).toBe("Edited title");

        const persisted = new StateManager(tempDir);
        expect(persisted.getProcessedBookmarks()[0].title).toBe("Edited title");
        expect(state.updateProcessedTitle("missing", "Nope")).toBeNull();
    });

    it("updates lastRun timestamp", () => {
        const state = createManager();
        expect(state.getLastRun()).toBeNull();

        state.updateLastRun();
        expect(state.getLastRun()).not.toBeNull();
    });

    it("reads current state for every change and preserves extra JSON fields", () => {
        const pipeline = createManager();
        const admin = new StateManager(tempDir);
        const path = join(tempDir, "state.json");
        const saved = { ...episode, extra: "retained" };
        const lastRun = "2024-01-01T12:00:00Z";
        writeFileSync(path, JSON.stringify({
            processedBookmarks: { "1": saved, "2": { ...episode, bookmarkId: "2" } },
            lastRun, version: 42,
        }));

        expect(pipeline.isProcessed("2")).toBe(true);
        admin.updateProcessedTitle("1", "Edited");
        admin.removeProcessed("2");
        pipeline.updateSpotify("1", { episodeId: "remote" });
        expect(admin.getLastRun()).toBe(lastRun);
        expect(pipeline.isProcessed("2")).toBe(false);
        expect(() => pipeline.updateSpotify("2", { error: "deleted" })).toThrow("Episode not found");
        pipeline.addProcessed({ ...episode, bookmarkId: "3" });
        admin.updateProcessedTitle("3", "New title");
        pipeline.updateLastRun();
        expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
            processedBookmarks: {
                "1": { ...saved, title: "Edited", spotify: { episodeId: "remote" } },
                "3": { ...episode, bookmarkId: "3", title: "New title" },
            },
            deletedBookmarks: [{ bookmarkId: "2", title: episode.title, source: episode.source, deletedAt: expect.any(String) }],
            health: {
                lastEpisodeCreated: episode.pubDate,
                providers: { spotify: { lastSuccess: expect.any(String), failed: false } },
            },
            lastRun: expect.any(String), version: 42,
        });
        expect(admin.getLastRun()).not.toBe(lastRun);
    });

    it("does not mistake inherited properties for episodes", () => {
        const state = createManager();
        state.addProcessed(episode);
        expect(state.isProcessed("toString")).toBe(false);
        expect(state.updateProcessedTitle("__proto__", "title")).toBeNull();
        expect(state.removeProcessed("constructor")).toBe(false);
    });

    it("keeps per-article retry state distinct from Spotify errors and clears it with the local save", () => {
        const worker = createManager();
        const reader = new StateManager(tempDir);
        const issue = { bookmarkId: "__proto__", title: "Test", stage: "save" } as const;
        worker.recordArticleFailure(issue);
        reader.recordArticleFailure({ ...issue, stage: "narrate" });
        worker.recordArticleFailure({ ...issue, stage: "spotify" });
        expect(reader.getImportSnapshot().failures.get(issue.bookmarkId)).toMatchObject({ attempts: 2, stage: "narrate" });
        worker.addProcessed({ ...episode, bookmarkId: issue.bookmarkId });
        reader.recordArticleFailure(issue);
        expect(worker.getImportSnapshot().failures.size).toBe(0);
        worker.removeProcessed(issue.bookmarkId);
        reader.recordArticleFailure(issue);
        expect(JSON.parse(readFileSync(join(tempDir, "state.json"), "utf8")).articleFailures).toEqual({});
    });

    it.each([
        "{",
        "null",
        "{}",
        '{"processedBookmarks":[],"lastRun":null}',
        '{"processedBookmarks":{},"lastRun":5}',
        '{"processedBookmarks":{"1":null},"lastRun":null}',
        '{"processedBookmarks":{},"articleFailures":[],"lastRun":null}',
        JSON.stringify({ processedBookmarks: {}, lastRun: null, articleFailures: {
            "1": { bookmarkId: "1", title: "Title", stage: "narrate", attempts: 1, nextRetryAt: "invalid" },
        } }),
        JSON.stringify({ processedBookmarks: { "2": episode }, lastRun: null }),
        JSON.stringify({ processedBookmarks: { "1": { ...episode, spotify: "broken" } }, lastRun: null }),
    ])("refuses to overwrite malformed state %#", invalid => {
        const state = createManager();
        state.addProcessed(episode);
        const path = join(tempDir, "state.json");
        writeFileSync(path, invalid);
        expect(() => state.getProcessedBookmarks()).toThrow(/state.json/);
        expect(() => state.updateLastRun()).toThrow(/state.json/);
        expect(() => state.addProcessed(episode)).toThrow(/state.json/);
        expect(readFileSync(path, "utf8")).toEqual(invalid);
        expect(readdirSync(tempDir)).toEqual(["state.json"]);
    });

    it("propagates read failures other than a missing file", () => {
        const state = createManager();
        mkdirSync(join(tempDir, "state.json"));
        expect(() => state.getLastRun()).toThrow(/EISDIR/);
        expect(() => state.addProcessed(episode)).toThrow(/EISDIR/);
    });

    it.each(["complete", "crash"])("serializes writes with a real pipeline process (%s)", async mode => {
        const admin = createManager();
        admin.addProcessed(episode);
        admin.addProcessed({ ...episode, bookmarkId: "2" });
        const before = readFileSync(join(tempDir, "state.json"));
        const child = fork(new URL("./state-writer.ts", import.meta.url), [tempDir, mode], {
            execArgv: ["--import", "tsx"],
        });
        const exit = once(child, "exit");
        try {
            const [message] = await Promise.race([once(child, "message"), exit]);
            expect(message).toBe("writing");
            expect(admin.isProcessed("child")).toBe(false);
            if (mode === "crash") {
                expect(() => admin.updateLastRun()).toThrow(/Timed out waiting/);
                child.kill("SIGKILL");
                expect(await exit).toEqual([null, "SIGKILL"]);
                expect(readFileSync(join(tempDir, "state.json"))).toEqual(before);
            }

            admin.updateProcessedTitle("1", "Edited");
            admin.updateSpotify("1", { episodeId: "remote" });
            expect(admin.removeProcessed("2")).toBe(true);
            if (mode === "complete") expect(await exit).toEqual([0, null]);
            const saved = admin.getProcessedBookmarks();
            expect(saved).toContainEqual({ ...episode, title: "Edited", spotify: { episodeId: "remote" } });
            expect(admin.isProcessed("2")).toBe(false);
            expect(admin.isProcessed("child")).toBe(mode === "complete");
            expect(saved).toHaveLength(mode === "complete" ? 12 : 1);
            expect(readdirSync(tempDir)).toEqual(["state.json"]);
        } finally {
            if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
            await exit;
        }
    });
});
