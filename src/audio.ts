import { createHash } from "node:crypto";
import { lstat } from "node:fs";
import { join } from "node:path";
import type { NextFunction, Response } from "express";

export function isAudioFilename(filename: string): boolean {
    return /^[a-zA-Z0-9_-]+\.mp3$/.test(filename);
}

export function sendAudio(
    res: Response,
    next: NextFunction,
    audioDir: string,
    filename: string
): void {
    if (!isAudioFilename(filename)) {
        res.status(400).json({ error: "Invalid filename" });
        return;
    }

    lstat(join(audioDir, filename), (error, file) => {
        if (error || !file.isFile() || !file.size) {
            res.status(404).end();
            return;
        }
        // A replacement can have the same size and timestamp. Include its unique
        // name and avoid second-resolution Last-Modified for conditional ranges.
        const version = createHash("sha256").update(JSON.stringify([filename, file.size, file.mtimeMs, file.ino])).digest("hex");
        res.set("ETag", `"${version}"`);
        if (!res.hasHeader("Cache-Control")) res.set("Cache-Control", "private, no-cache");
        res.sendFile(filename, { root: audioDir, lastModified: false }, (err) => {
            if (!err || res.destroyed) return;
            if (res.headersSent) next(err);
            else if ("status" in err && err.status === 416) res.status(416).end();
            else res.status(404).json({ error: "Audio file not found" });
        });
    });
}
