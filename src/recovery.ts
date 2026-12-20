import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { copyFile, mkdir, rm, statfs } from "node:fs/promises";
import { join } from "node:path";
import { backupPath, fingerprint, parseIndex, requireValid, verifyBackup, verifyFiles, type BackupFile } from "./backup.js";
import { readableRecords, type StateManager } from "./state.js";
import { withStateLock } from "./state-lock.js";
import type { AppState, DeletedBookmark } from "./types.js";

interface Journal {
    phase: "swapping" | "review";
    id: string;
    backup: string;
    hadAudio: boolean;
    hadState: boolean;
    files: BackupFile[];
    held: string[];
}

function writeJournal(state: StateManager, journal: Journal) {
    const tmp = state.journalPath + "." + randomUUID();
    writeFileSync(tmp, JSON.stringify(journal), { flag: "wx", mode: 0o600 });
    renameSync(tmp, state.journalPath);
}

function readJournal(state: StateManager): Journal {
    const journal = JSON.parse(readFileSync(state.journalPath, "utf8"));
    requireValid(journal && /^[0-9a-f-]{36}$/.test(journal.id) && ["swapping", "review"].includes(journal.phase)
        && typeof journal.hadState === "boolean" && typeof journal.hadAudio === "boolean"
        && Array.isArray(journal.files) && journal.files.every((file: BackupFile) =>
            file.path === "state.json" || /^audio\/[A-Za-z0-9_-]+\.mp3$/.test(file.path)),
        "Invalid recovery journal. Check the rollback directory before proceeding.");
    return journal;
}

const transaction = (state: StateManager, id: string) => join(state.dataDir, ".restore-" + id);

export function pendingReview(state: StateManager) {
    if (!existsSync(state.journalPath)) return;
    const journal = readJournal(state);
    if (journal.phase === "review") {
        return { backup: journal.backup, rollback: ".restore-" + journal.id + "/previous", held: journal.held, id: journal.id };
    }
}

// This operation is idempotent even if the process stops during rollback.
// Both old and new directories are on the same filesystem as the live library.
function rollback(state: StateManager, journal: Journal) {
    const tx = transaction(state, journal.id);
    for (const name of ["audio", "state.json"]) {
        const live = join(state.dataDir, name);
        const old = join(tx, "previous", name);
        const next = join(tx, "incoming", name);
        if (!existsSync(next) && existsSync(live)) renameSync(live, next);
        if (existsSync(old)) renameSync(old, live);
        const expected = name === "audio" ? journal.hadAudio : journal.hadState;
        requireValid(existsSync(live) === expected, "Incomplete rollback. Check the recovery directory.");
    }
    unlinkSync(state.journalPath);
}

export function rollbackInterruptedRestore(state: StateManager) {
    if (!existsSync(state.journalPath)) return;
    try {
        withStateLock(join(state.dataDir, "state.json"), () => {
            const journal = readJournal(state);
            if (journal.phase === "swapping") rollback(state, journal);
        });
    } catch {
        console.error("[recovery] Automatic rollback could not finish. Library writes remain blocked.");
    }
}

function inventory(data: string) {
    const path = join(data, "state.json");
    const audio = join(data, "audio");
    const files = existsSync(audio) ? readdirSync(audio).filter(name => /\.mp3$/i.test(name)).sort() : [];
    const sizes = files.map(name => statSync(join(audio, name), { throwIfNoEntry: false })?.size ?? 0);
    let current: Pick<AppState, "processedBookmarks" | "deletedBookmarks"> | undefined;
    let signature = "missing";
    if (existsSync(path)) {
        signature = "unreadable";
        try {
            const bytes = readFileSync(path);
            signature = fingerprint(bytes);
            try { current = parseIndex(bytes); }
            catch { current = readableRecords(bytes); }
        } catch { /* Keep the original intact for rollback. */ }
    }
    return { files, sizes, current, stamp: fingerprint(JSON.stringify([signature, files, sizes])) };
}

async function plan(state: StateManager, id: string) {
    const source = backupPath(state.dataDir, id);
    const backup = await verifyBackup(source);
    const live = inventory(state.dataDir);
    const active = Object.values(live.current?.processedBookmarks ?? {});
    const referenced = new Set(active.map(ep => ep.filename));
    const sizes = new Map(live.files.map((name, index) => [name, live.sizes[index]]));
    const restored = Object.values(backup.state.processedBookmarks);
    const known = new Set([...restored, ...backup.state.deletedBookmarks ?? []].map(ep => ep.bookmarkId));
    const held = new Map<string, DeletedBookmark>();
    // A snapshot can predate a local upload or deletion. Keep these IDs out of
    // automatic selection. The existing local-only re-import action remains available.
    const deletedAt = new Date().toISOString();
    for (const { bookmarkId, title, source, originalUrl, spotify } of [...active, ...live.current?.deletedBookmarks ?? []]) {
        if (!known.has(bookmarkId)) held.set(bookmarkId, { bookmarkId, title, source, originalUrl, spotify, deletedAt });
    }
    for (const file of live.files) {
        const bookmarkId = /^(\d+)(?:-|\.mp3$)/.exec(file)?.[1];
        if (bookmarkId && !known.has(bookmarkId) && !held.has(bookmarkId)) {
            held.set(bookmarkId, { bookmarkId, title: "Recovered bookmark " + bookmarkId, source: "", deletedAt });
        }
    }
    const required = backup.library.reduce((sum, file) => sum + file.bytes, 0) + 2 ** 20;
    const disk = await statfs(state.dataDir);
    const available = disk.bavail * disk.bsize;
    const preview = {
        backup: id, createdAt: backup.manifest.createdAt, episodes: restored.length,
        currentEpisodes: live.current && "lastRun" in live.current ? active.length : null,
        unreferenced: live.files.filter(name => !referenced.has(name)),
        missing: [...referenced].filter(filename => !sizes.get(filename)),
        held: [...held.keys()], required, available, fits: available >= required,
        hasConfig: backup.manifest.files.some(f => f.path === "config.yaml"),
        hasSpotify: backup.manifest.files.some(f => f.path.startsWith("config/")),
        receipt: fingerprint(JSON.stringify([id, backup.digest, live.stamp])),
    };
    return { preview, source, backup, held, stamp: live.stamp };
}

export async function previewRestore(state: StateManager, id: string) {
    return (await plan(state, id)).preview;
}

export async function restoreLibrary(state: StateManager, backupId: string, receipt: string) {
    const { preview, source, backup, held, stamp } = await plan(state, backupId);
    requireValid(receipt === preview.receipt, "The backup or library changed. Preview it again.");
    requireValid(preview.fits, "Insufficient free space to stage the library.");
    const id = randomUUID();
    const tx = transaction(state, id);
    const incoming = join(tx, "incoming");
    const previous = join(tx, "previous");
    const data = state.dataDir;
    const path = join(data, "state.json");
    await mkdir(tx, { mode: 0o700 });
    let started = false;
    try {
        await mkdir(join(incoming, "audio"), { recursive: true, mode: 0o700 });
        await mkdir(previous, { mode: 0o700 });
        for (const file of backup.library) await copyFile(join(source, file.path), join(incoming, file.path));
        await verifyFiles(incoming, backup.library);
        if (held.size) {
            const restored = backup.state;
            restored.deletedBookmarks = [...held.values(), ...restored.deletedBookmarks ?? []];
            const bytes = JSON.stringify(restored);
            writeFileSync(join(incoming, "state.json"), bytes);
            const index = backup.library.find(file => file.path === "state.json")!;
            index.bytes = Buffer.byteLength(bytes);
            index.sha256 = fingerprint(bytes);
        }
        parseIndex(readFileSync(join(incoming, "state.json")));
        withStateLock(path, () => {
            requireValid(!existsSync(state.journalPath) && inventory(data).stamp === stamp,
                "The library changed. Preview it again.");
            const journal: Journal = {
                phase: "swapping", id, backup: backupId, files: backup.library, held: preview.held,
                hadAudio: existsSync(join(data, "audio")), hadState: existsSync(path),
            };
            writeJournal(state, journal);
            started = true;
            try {
                if (journal.hadAudio) renameSync(join(data, "audio"), join(previous, "audio"));
                if (journal.hadState) renameSync(path, join(previous, "state.json"));
                renameSync(join(incoming, "audio"), join(data, "audio"));
                renameSync(join(incoming, "state.json"), path);
                writeJournal(state, { ...journal, phase: "review" });
            } catch (error) {
                rollback(state, journal);
                throw error;
            }
        });
        return pendingReview(state);
    } finally {
        if (!started) await rm(tx, { recursive: true, force: true });
    }
}

export async function finishRestore(state: StateManager, id: string, undo: boolean) {
    const journal = readJournal(state);
    requireValid(journal.id === id && journal.phase === "review", "Refresh the recovery screen.");
    if (!undo) {
        await verifyFiles(state.dataDir, journal.files);
        parseIndex(readFileSync(join(state.dataDir, "state.json")));
    }
    withStateLock(join(state.dataDir, "state.json"), () => {
        requireValid(pendingReview(state)?.id === id, "The recovery has changed.");
        if (undo) {
            writeJournal(state, { ...journal, phase: "swapping" });
            rollback(state, journal);
        } else {
            writeFileSync(join(state.dataDir, ".library-initialized"), "", { mode: 0o600 });
            unlinkSync(state.journalPath);
        }
    });
}
