import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { chmod, copyFile, lstat, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { isAudioFilename } from "./audio.js";
import { isAppState } from "./state.js";
import type { AppState } from "./types.js";

export class RecoveryError extends Error {}
export function requireValid(ok: unknown, message: string): asserts ok {
    if (!ok) throw new RecoveryError(message);
}

export interface BackupFile { path: string; bytes: number; sha256: string }
interface Manifest { version: 1; createdAt: string; files: BackupFile[] }

export const fingerprint = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

export function backupRoot(data: string) {
    const root = resolve(process.env.INSTAPOD_BACKUP_DIR || join(data, "backups"));
    const audio = resolve(data, "audio");
    requireValid(root !== resolve(data) && root !== audio && !root.startsWith(audio + sep),
        "Choose a backup directory separate from the live library and audio.");
    return root;
}

export function backupPath(data: string, id: string) {
    requireValid(typeof id === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,100}$/.test(id), "Invalid backup name.");
    return join(backupRoot(data), id);
}

export async function listBackups(data: string) {
    try {
        const entries = await readdir(backupRoot(data), { withFileTypes: true });
        return entries.filter(e => e.isDirectory() && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,100}$/.test(e.name))
            .map(e => e.name).sort().reverse();
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw err;
    }
}

export async function checksum(path: string) {
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(path)) hash.update(chunk);
    return hash.digest("hex");
}

export function parseIndex(data: Buffer): AppState {
    let state: unknown;
    try { state = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data)); } catch { /* invalid */ }
    requireValid(isAppState(state), "The backup contains an invalid library index.");
    return state;
}

async function regularFile(root: string, path: string) {
    const parts = path.split("/");
    requireValid(parts.every(name => name && name !== ".." && name !== "." && !name.includes("\\")), "Invalid backup path.");
    let directory = root;
    for (const part of parts.slice(0, -1)) {
        directory = join(directory, part);
        requireValid((await lstat(directory)).isDirectory(), "Unexpected link in backup.");
    }
    const entry = await lstat(join(root, path));
    requireValid(entry.isFile(), "A backup entry is not a regular file.");
    return entry;
}

export async function verifyFiles(root: string, files: BackupFile[]) {
    for (const file of files) {
        const stat = await regularFile(root, file.path);
        requireValid(stat.size === file.bytes && await checksum(join(root, file.path)) === file.sha256,
            "A backup file failed its size or checksum check.");
    }
}

export async function verifyBackup(root: string) {
    requireValid((await lstat(root)).isDirectory(), "Invalid backup directory.");
    await regularFile(root, "manifest.json");
    const bytes = await readFile(join(root, "manifest.json"));
    let manifest: Manifest;
    try { manifest = JSON.parse(bytes.toString("utf8")); }
    catch { throw new RecoveryError("Invalid backup manifest."); }
    requireValid(manifest?.version === 1 && Number.isFinite(Date.parse(manifest.createdAt))
        && Array.isArray(manifest.files), "Unsupported backup format.");
    const paths = new Set<string>();
    for (const file of manifest.files) {
        requireValid(file && typeof file.path === "string" && !paths.has(file.path)
            && (file.path === "state.json" || file.path === "config.yaml" || file.path.startsWith("config/")
                || (file.path.startsWith("audio/") && isAudioFilename(file.path.slice(6))))
            && Number.isSafeInteger(file.bytes) && file.bytes >= 0 && /^[0-9a-f]{64}$/.test(file.sha256),
            "Unexpected entry in backup manifest.");
        paths.add(file.path);
    }
    const index = manifest.files.find(f => f.path === "state.json");
    requireValid(index, "The backup has no library index.");
    await verifyFiles(root, manifest.files);
    const raw = await readFile(join(root, "state.json"));
    requireValid(fingerprint(raw) === index.sha256, "Library index changed while checking backup.");
    const state = parseIndex(raw);
    const expected = new Set(Object.values(state.processedBookmarks).map(ep => {
        requireValid(isAudioFilename(ep.filename), "Invalid episode filename.");
        return "audio/" + ep.filename;
    }));
    const library = manifest.files.filter(f => f.path === "state.json" || f.path.startsWith("audio/"));
    requireValid(library.length === expected.size + 1 && library.every(f => f.bytes > 0 &&
        (f.path === "state.json" || expected.has(f.path))), "Backup audio does not match the library index.");
    return { state, library, manifest, digest: fingerprint(bytes) };
}

async function configFiles(data: string, subdir = "config"): Promise<string[]> {
    const result: string[] = [];
    const folder = join(data, subdir);
    const exists = await lstat(folder).catch(err => {
        if (err.code !== "ENOENT") throw err;
    });
    if (!exists) return result;
    requireValid(exists.isDirectory(), "Unexpected link in managed Spotify settings.");
    for (const file of await readdir(folder, { withFileTypes: true })) {
        const relative = subdir + "/" + file.name;
        if (file.isDirectory()) result.push(...await configFiles(data, relative));
        else {
            requireValid(file.isFile(), "Unexpected file in managed Spotify settings.");
            result.push(relative);
        }
    }
    return result;
}

// The offline writer and admin restore share the same format and verifier.
// Run with Instapod stopped. Scheduling and retention belong to the backup service.
export async function createBackup(data: string, configPath?: string) {
    const id = Date.now() + "-" + randomUUID();
    const directory = backupPath(data, id);
    const temp = join(dirname(directory), "." + id);
    const index = await readFile(join(data, "state.json"));
    const state = parseIndex(index);
    const files = new Set(["state.json"]);
    for (const episode of Object.values(state.processedBookmarks)) {
        requireValid(isAudioFilename(episode.filename), "Invalid audio filename.");
        files.add("audio/" + episode.filename);
    }
    if (configPath) files.add("config.yaml");
    for (const file of await configFiles(data)) files.add(file);
    const manifest: Manifest = { version: 1, createdAt: new Date().toISOString(), files: [] };
    await mkdir(temp, { recursive: true, mode: 0o700 });
    try {
        for (const path of files) {
            const source = path === "config.yaml" ? resolve(configPath!) : join(data, path);
            if (path !== "config.yaml") await regularFile(data, path);
            const target = join(temp, path);
            await mkdir(dirname(target), { recursive: true, mode: 0o700 });
            const sha256 = await checksum(source);
            await copyFile(source, target);
            await chmod(target, 0o600);
            manifest.files.push({ path, sha256, bytes: (await lstat(target)).size });
        }
        await writeFile(join(temp, "manifest.json"), JSON.stringify(manifest), { mode: 0o600 });
        await verifyBackup(temp);
        requireValid(index.equals(await readFile(join(data, "state.json"))), "Library changed during backup.");
        await rename(temp, directory);
        return id;
    } finally { await rm(temp, { recursive: true, force: true }); }
}
