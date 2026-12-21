import { closeSync, constants, createReadStream, fstatSync, lstatSync, openSync, unlinkSync } from "node:fs";
import { basename, join } from "node:path";
import { pipeline } from "node:stream/promises";
import type { Request, Response, Router } from "express";
import { audioReviewId } from "./health-storage.js";
import type { HealthMonitor } from "./health.js";
import { withStateLock } from "./state-lock.js";
import type { StateManager } from "./state.js";
import { isWorkPending } from "./work-queue.js";

const route = "/api/unreferenced-audio/:reviewId";
const stale = "This MP3 changed or is no longer unreferenced. Check the latest storage scan.";
class ReviewError extends Error {}

// Only use a name from the private scan, never a request path or body field.
function selection(state: StateManager, health: HealthMonitor, id: string, deleting: boolean) {
    const { disk, recoveryMode } = health.snapshot(true).diagnostics;
    const library = state.readLibrary();
    if (!library || recoveryMode || state.recoveryReason(library)) {
        throw new ReviewError("Finish library recovery before reviewing audio.");
    }
    if (!disk || disk.truncated) throw new ReviewError("Wait for a complete storage scan.");
    if (deleting && !disk.writable) throw new ReviewError("Check storage permissions and available space.");
    const file = disk.unreferencedFiles?.find(item => item.reviewId === id);
    if (!file || basename(file.filename) !== file.filename || !/\.mp3$/i.test(file.filename)) {
        throw new ReviewError(stale);
    }
    // A case-insensitive volume may resolve two spellings to the same file.
    const normalized = file.filename.normalize().toLowerCase();
    if (Object.values(library.processedBookmarks).some(ep => ep.filename.normalize().toLowerCase() === normalized)) {
        throw new ReviewError(stale);
    }
    const dir = join(state.dataDir, "audio");
    if (!lstatSync(dir).isDirectory()) throw new ReviewError(stale);
    const path = join(dir, file.filename);
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.nlink !== 1 || audioReviewId(file.filename, stat) !== id) {
        throw new ReviewError(stale);
    }
    return { path, file };
}

function failed(res: Response, error: unknown) {
    if (res.destroyed || res.headersSent) return;
    res.status(409).json({ error: error instanceof ReviewError ? error.message :
        "Cannot access this MP3. Check the latest storage scan and file permissions." });
}

// Stream the verified descriptor, including for names with spaces and Unicode.
// Reopening a pathname in sendFile could serve a different file after a swap.
async function preview(req: Request, res: Response, state: StateManager, health: HealthMonitor) {
    let fd: number | undefined;
    try {
        const { path, file } = selection(state, health, req.params.reviewId, false);
        if (!file.bytes) throw new ReviewError("This MP3 is empty.");
        fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        const stat = fstatSync(fd);
        if (!stat.isFile() || audioReviewId(file.filename, stat) !== file.reviewId) throw new ReviewError(stale);
        const ranges = req.range(stat.size);
        if (ranges === -1) {
            res.status(416).set("Content-Range", `bytes */${stat.size}`).end();
            return;
        }
        const range = Array.isArray(ranges) && ranges.type === "bytes" && ranges.length === 1 ? ranges[0] : undefined;
        const { start, end } = range ?? { start: 0, end: stat.size - 1 };
        res.type("audio/mpeg").set("Accept-Ranges", "bytes").set("Content-Length", String(end - start + 1));
        if (range) res.status(206).set("Content-Range", `bytes ${start}-${end}/${stat.size}`);
        if (req.method === "HEAD") {
            res.end();
            return;
        }
        const stream = createReadStream(path, { fd, start, end });
        fd = undefined; // The stream now owns the descriptor, including on disconnect.
        await pipeline(stream, res);
    } catch (error) {
        failed(res, error);
    } finally {
        if (fd !== undefined) closeSync(fd);
    }
}

export function registerUnreferencedAudio(router: Router, state: StateManager, health: HealthMonitor) {
    router.use(route, (_req, res, next) => {
        res.set("Cache-Control", "private, no-store").set("X-Content-Type-Options", "nosniff");
        next();
    });
    router.get(route, (req, res) => preview(req, res, state, health));
    router.delete(route, async (req, res) => {
        if (req.body?.confirm !== true) return res.status(400).json({ error: "Confirm MP3 deletion." });
        try {
            // No await between the queue check, locked index read and unlink.
            if (isWorkPending()) throw new ReviewError("Wait for active jobs to finish and try again.");
            withStateLock(join(state.dataDir, "state.json"), () => {
                const { path } = selection(state, health, req.params.reviewId, true);
                unlinkSync(path);
            });
            await health.libraryChanged();
            res.status(204).end();
        } catch (error) {
            failed(res, error);
        }
    });
}
