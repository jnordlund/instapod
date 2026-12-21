import { createHash } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { access, lstat, opendir, statfs } from "node:fs/promises";
import { join } from "node:path";
import { performance } from "node:perf_hooks";

export interface StorageReport {
    freeBytes: number | null;
    libraryBytes: number | null;
    missing: number | null;
    empty: number | null;
    unreferenced: number | null;
    unreferencedFiles: { filename: string; bytes: number; modifiedAt: string; reviewId: string }[];
    writable: boolean;
    truncated: boolean;
}

// Bind a selection to the file seen during the scan. Reading it does not change
// the ID, while replacing it or changing its content invalidates the selection.
export function audioReviewId(filename: string, file: Stats): string {
    return createHash("sha256").update(JSON.stringify([
        filename, file.dev, file.ino, file.size, file.mtimeMs, file.ctimeMs,
    ])).digest("hex");
}

// Stream a bounded number of entries. Never follow a filename supplied by the library.
export async function inspectStorage(dataDir: string, referenced: Set<string>, limit = 4096): Promise<StorageReport> {
    const audio = join(dataDir, "audio");
    const deadline = performance.now() + 5000;
    const directories = [dataDir, audio];
    const volumes = await Promise.all(directories.map(dir => statfs(dir)));
    // The state and audio directories may live on different volumes.
    const freeBytes = Math.max(0, Math.min(...volumes.map(disk => disk.bavail * disk.bsize)));
    const writable = freeBytes > 0 && await Promise.all(directories.map(dir =>
        access(dir, constants.W_OK | constants.X_OK))).then(() => true, () => false);
    const unreferencedFiles: StorageReport["unreferencedFiles"] = [];
    let libraryBytes = 0, empty = 0, found = 0, visited = 0, truncated = false;
    const directory = await opendir(audio);
    for await (const entry of directory) {
        if (++visited > limit || performance.now() > deadline) {
            // Missing files can't be counted until the entire directory has been examined.
            truncated = true;
            break;
        }
        if (!entry.isFile() || !/\.mp3$/i.test(entry.name)) continue;
        const file = await lstat(join(audio, entry.name)).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== "ENOENT") throw error;
        });
        if (!file?.isFile()) continue;
        if (file.size === 0) empty++;
        if (referenced.has(entry.name)) {
            found++;
            libraryBytes += file.size;
        } else {
            unreferencedFiles.push({
                filename: entry.name, bytes: file.size, modifiedAt: file.mtime.toISOString(),
                reviewId: audioReviewId(entry.name, file),
            });
        }
    }
    return {
        freeBytes, writable, truncated, libraryBytes, empty, missing: truncated ? null : referenced.size - found,
        unreferenced: unreferencedFiles.length, unreferencedFiles,
    };
}
