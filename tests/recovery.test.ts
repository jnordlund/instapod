import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { statfs } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { secureAdminCredentials } from "../src/admin-credentials.js";
import { backupPath, createBackup } from "../src/backup.js";
import { loadConfig } from "../src/config.js";
import { InstapaperClient } from "../src/instapaper.js";
import { finishRestore, pendingReview, previewRestore, restoreLibrary, rollbackInterruptedRestore } from "../src/recovery.js";
import { ImportRunner } from "../src/scheduler.js";
import { createServer } from "../src/server.js";
import { StateManager } from "../src/state.js";
import { runPipeline } from "../src/worker.js";
import { enqueueWork } from "../src/work-queue.js";
import type { AppConfig } from "../src/types.js";

vi.mock("node:fs/promises", async original => {
    const fs = await original<typeof import("node:fs/promises")>();
    return { ...fs, statfs: vi.fn(fs.statfs) };
});

const episode = { bookmarkId: "123", title: "Edited title", source: "test", filename: "123-test.mp3",
    duration: 12, pubDate: "2026-01-01T00:00:00Z", spotify: { episodeId: "existing" } };
const admin = secureAdminCredentials({ password: "local-test" });
let dir: string;
let data: string;
let config: AppConfig;
let state: StateManager;
let backup: string;
const index = () => join(data, "state.json");
const audio = () => join(data, "audio");

beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "instapod-recovery-"));
    data = join(dir, "target");
    const source = join(dir, "source");
    vi.stubEnv("INSTAPOD_BACKUP_DIR", join(dir, "snapshots"));
    const settings = join(dir, "config.yaml");
    writeFileSync(settings, "translation:\n  api_key: PRIVATE_SETTING");
    config = loadConfig(settings, { mode: "draft" });
    config.data_dir = data;
    config.admin = admin;
    const old = new StateManager(source);
    old.addProcessed(episode);
    old.addProcessed({ ...episode, bookmarkId: "deleted" });
    old.removeProcessed("deleted");
    old.recordArticleFailure({ bookmarkId: "failed", stage: "parse", title: "waiting" });
    mkdirSync(join(source, "audio"));
    mkdirSync(join(source, "config"));
    writeFileSync(join(source, "audio", episode.filename), "audio");
    writeFileSync(join(source, "config", "settings"), "PRIVATE_CREDENTIAL");
    backup = await createBackup(source, settings);
    state = new StateManager(data);
    mkdirSync(audio());
});
afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
});

it("distinguishes an empty install, missing index and subsequently lost index without audio", async () => {
    vi.stubEnv("INSTAPOD_BACKUP_DIR", join(dir, "no-backups"));
    expect(state.recoveryReason()).toBeNull();
    writeFileSync(join(audio(), episode.filename), "original");
    const list = vi.spyOn(InstapaperClient.prototype, "getBookmarks").mockResolvedValue([]);
    for (const kind of ["startup", "scheduled", "manual"] as const) {
        await expect(runPipeline(config, state, { kind })).rejects.toThrow("recovery");
    }
    expect(list).not.toHaveBeenCalled();
    expect(existsSync(index())).toBe(false);
    expect(readFileSync(join(audio(), episode.filename), "utf8")).toBe("original");
    rmSync(join(audio(), episode.filename));
    await runPipeline(config, state);
    expect(list).toHaveBeenCalledOnce();
    rmSync(index());
    expect(new StateManager(data).recoveryReason()).toBe("missing");
});

it("restores an empty directory, verifies on resume and skips existing work across restarts", async () => {
    rmSync(audio(), { recursive: true });
    expect(state.recoveryReason()).toBe("missing");
    await expect(runPipeline(config, state, { kind: "startup" })).rejects.toThrow("recovery");
    expect(existsSync(index())).toBe(false);
    const plan = await previewRestore(state, backup);
    expect(plan).toMatchObject({ episodes: 1, fits: true, hasConfig: true, hasSpotify: true });
    expect(JSON.stringify(plan)).not.toContain("PRIVATE");
    await expect(restoreLibrary(state, backup, "unknown")).rejects.toThrow("changed");
    const review = (await restoreLibrary(state, backup, plan.receipt))!;
    expect(state.getProcessedBookmarks()).toEqual([episode]);
    expect(state.getImportSnapshot().failures.get("failed")?.attempts).toBe(1);
    expect(state.getDeletedBookmarks()[0].bookmarkId).toBe("deleted");
    expect(existsSync(join(data, "config"))).toBe(false);
    state = new StateManager(data);
    rollbackInterruptedRestore(state);
    expect(state.recoveryReason()).toBe("review");
    expect(new ImportRunner(undefined, state).start()).toBeNull();
    expect(() => state.removeProcessed("123")).toThrow("recovery");
    writeFileSync(join(audio(), episode.filename), "wrong");
    await expect(finishRestore(state, review.id, false)).rejects.toThrow("checksum");
    expect(state.recoveryReason()).toBe("review");
    writeFileSync(join(audio(), episode.filename), "audio");
    await finishRestore(state, review.id, false);
    const list = vi.spyOn(InstapaperClient.prototype, "getBookmarks").mockResolvedValue([
        { bookmark_id: 123, title: "Title", url: "", type: "bookmark", hash: "", description: "" },
    ]);
    const text = vi.spyOn(InstapaperClient.prototype, "getBookmarkText").mockRejectedValue(Error("unexpected"));
    const run = await runPipeline(config, new StateManager(data), { kind: "startup" });
    expect(list).toHaveBeenCalledOnce();
    expect(run.found).toBe(0);
    expect(text).not.toHaveBeenCalled();
});

it.each(["digest", "missing", "version", "symlink", "path", "incomplete"])("rejects a defective snapshot (%s) before touching live files", async problem => {
    const folder = backupPath(data, backup);
    const path = join(folder, "manifest.json");
    const manifest = JSON.parse(readFileSync(path, "utf8"));
    const file = join(folder, "audio", episode.filename);
    if (problem === "digest") writeFileSync(file, "other");
    if (problem === "missing") rmSync(file);
    if (problem === "version") manifest.version++;
    if (problem === "symlink") {
        rmSync(file);
        symlinkSync(join(dir, "source", "audio", episode.filename), file);
    }
    if (problem === "path") manifest.files[0].path = "../state.json";
    if (problem === "incomplete") manifest.files.splice(1, 1);
    writeFileSync(path, JSON.stringify(manifest));
    writeFileSync(index(), "broken");
    await expect(previewRestore(state, backup)).rejects.toThrow();
    await expect(previewRestore(state, "../")).rejects.toThrow();
    expect(readFileSync(index(), "utf8")).toBe("broken");
    expect(existsSync(state.journalPath)).toBe(false);
});

it("rechecks available space before staging and preserves the live library on a full disk", async () => {
    state.addProcessed(episode);
    const before = readFileSync(index());
    const full = await statfs(data);
    full.bavail = 0;
    const plan = await previewRestore(state, backup);
    expect(plan.fits).toBe(true);
    vi.mocked(statfs).mockResolvedValueOnce(full).mockResolvedValueOnce(full);
    await expect(restoreLibrary(state, backup, plan.receipt)).rejects.toThrow("Insufficient free space");
    expect(await previewRestore(state, backup)).toMatchObject({ fits: false, available: 0 });
    expect(readFileSync(index())).toEqual(before);
    expect(existsSync(state.journalPath)).toBe(false);
});

it("detects changes since preview, holds newer IDs and preserves original files for rollback", async () => {
    state.addProcessed({ ...episode, bookmarkId: "900", filename: "900-later.mp3" });
    const stale = await previewRestore(state, backup);
    writeFileSync(join(audio(), "901-later.mp3"), "orphan");
    await expect(restoreLibrary(state, backup, stale.receipt)).rejects.toThrow("changed");
    const plan = await previewRestore(state, backup);
    expect(plan).toMatchObject({ missing: ["900-later.mp3"], unreferenced: ["901-later.mp3"], held: ["900", "901"] });
    const before = readFileSync(index());
    await restoreLibrary(state, backup, plan.receipt);
    const review = pendingReview(state)!;
    expect(state.getImportSnapshot().excluded).toEqual(new Set(["900", "901", "123", "deleted"]));
    expect(readFileSync(join(data, review.rollback, "audio", "901-later.mp3"), "utf8")).toBe("orphan");
    await finishRestore(state, review.id, true);
    expect(readFileSync(index())).toEqual(before);
    expect(readFileSync(join(audio(), "901-later.mp3"), "utf8")).toBe("orphan");
});

it("holds newer uploads and deletions recoverable from a partially damaged index", async () => {
    const active = { ...episode, bookmarkId: "905", filename: "narration-old.mp3", spotify: { episodeId: "newer" } };
    state.addProcessed(active);
    state.addProcessed({ ...episode, bookmarkId: "906" });
    state.removeProcessed("906");
    const original = JSON.parse(readFileSync(index(), "utf8"));
    writeFileSync(index(), JSON.stringify({ ...original, importHistory: "bad" }));
    writeFileSync(join(audio(), active.filename), "newer");
    expect(state.recoveryReason()).toBe("unreadable");
    const plan = await previewRestore(state, backup);
    expect(plan).toMatchObject({ held: ["905", "906"], unreferenced: [] });
    const review = (await restoreLibrary(state, backup, plan.receipt))!;
    await finishRestore(state, review.id, false);
    expect(state.getImportSnapshot().excluded).toEqual(new Set(["123", "deleted", "905", "906"]));
    expect(state.getDeletedBookmarks().find(item => item.bookmarkId === "905")?.spotify).toEqual(active.spotify);
});

it.each(["audio", "both"])("rolls back an interrupted swap at startup (%s)", async stage => {
    writeFileSync(index(), "{corrupt");
    writeFileSync(join(audio(), "old.mp3"), "old");
    const plan = await previewRestore(state, backup);
    const review = (await restoreLibrary(state, backup, plan.receipt))!;
    const journal = JSON.parse(readFileSync(state.journalPath, "utf8"));
    journal.phase = "swapping";
    writeFileSync(state.journalPath, JSON.stringify(journal));
    if (stage === "audio") renameSync(index(), join(data, review.rollback, "..", "incoming", "state.json"));
    rollbackInterruptedRestore(new StateManager(data));
    expect(state.recoveryReason()).toBe("unreadable");
    expect(readFileSync(index(), "utf8")).toBe("{corrupt");
    expect(readFileSync(join(audio(), "old.mp3"), "utf8")).toBe("old");
});

it("protects the admin drill, disables writes and serves readable episodes during recovery", async () => {
    state.addProcessed(episode);
    writeFileSync(join(audio(), episode.filename), "still playable");
    const raw = JSON.parse(readFileSync(index(), "utf8"));
    writeFileSync(index(), JSON.stringify({ ...raw, importHistory: "broken" }));
    const run = vi.fn(async () => {});
    const server = createServer(config, state, new ImportRunner(run, state)).listen(0, "127.0.0.1");
    await once(server, "listening");
    const base = "http://127.0.0.1:" + (server.address() as import("node:net").AddressInfo).port;
    let cookie = "";
    const call = (route: string, body?: object) => fetch(base + route, { headers: { cookie, "Content-Type": "application/json" },
        method: body ? "POST" : "GET", body: body ? JSON.stringify(body) : undefined });
    let release!: () => void;
    try {
        expect((await call("/api/recovery")).status).toBe(401);
        const login = await call("/api/admin/login", { password: "local-test" });
        cookie = login.headers.get("set-cookie")!.split(";")[0];
        expect(await (await call("/api/recovery")).json()).toMatchObject({ reason: "unreadable", backups: [backup] });
        expect(await (await call("/audio/episodes/123.mp3")).text()).toBe("still playable");
        expect(await (await call("/api/episodes")).json()).toMatchObject([{ bookmarkId: "123" }]);
        expect(await (await call("/api/episodes/123/audio")).text()).toBe("still playable");
        expect(await (await call("/api/onboarding/status")).json()).toMatchObject({ recovery: true, runnable: false });
        for (const url of ["/api/trigger", "/api/episodes/123/regenerate", "/api/imports/articles/1/retry",
            "/api/episodes/123/spotify/retry", "/api/deleted/123/reimport", "/api/spotify/update"]) {
            expect((await call(url, {})).status).toBe(409);
        }
        const plan = await (await call("/api/recovery/preview", { id: backup })).json();
        const params = { id: backup, receipt: plan.receipt };
        expect((await call("/api/recovery/restore", params)).status).toBe(409);
        const busy = enqueueWork(() => new Promise<void>(resolve => { release = resolve; }));
        expect((await call("/api/recovery/restore", { ...params, confirm: true })).status).toBe(409);
        release();
        await busy;
        expect((await call("/api/recovery/restore", { ...params, confirm: true })).status).toBe(200);
        const { review } = await (await call("/api/recovery")).json();
        expect(await (await call("/healthz")).json()).toEqual({ status: "ok" });
        expect(await (await call("/health")).json()).toMatchObject({ status: "unhealthy", storage: { status: "unhealthy" } });
        expect(await (await call("/api/health")).json()).toMatchObject({ diagnostics: { recoveryMode: true } });
        expect((await call("/api/trigger", {})).status).toBe(409);
        expect((await call("/api/recovery/resume", { id: review.id, confirm: true })).status).toBe(200);
        expect(run).not.toHaveBeenCalled();
        expect(state.recoveryReason()).toBeNull();
        expect(await (await call("/api/health")).json()).toMatchObject({
            diagnostics: { recoveryMode: false }, storage: { status: "ok" }, episodeCount: 1,
        });
    } finally {
        release?.();
        server.close();
    }
});
