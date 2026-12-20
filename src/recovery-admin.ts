import type { Router } from "express";
import { listBackups, RecoveryError, requireValid } from "./backup.js";
import { finishRestore, pendingReview, previewRestore, restoreLibrary } from "./recovery.js";
import type { StateManager } from "./state.js";
import { enqueueWork, isWorkPending } from "./work-queue.js";

// Register after login and IP checks. Staging shares the queue with imports,
// regeneration and Spotify retries. The journal outlives a process restart.
export function registerRecovery(router: Router, state: StateManager, changed: () => Promise<void>) {
    let restoring = false;
    let writes = 0;
    router.get("/api/recovery", async (_req, res) => {
        const reason = state.recoveryReason();
        res.set("Cache-Control", "private, no-store");
        try {
            const review = reason === "review" ? pendingReview(state) : undefined;
            res.json({ reason, review, backups: review ? [] : await listBackups(state.dataDir) });
        } catch {
            res.status(503).json({ error: "Cannot read the recovery directory. Check the mounted storage and permissions." });
        }
    });
    router.post("/api/recovery/:action", async (req, res) => {
        const { action } = req.params;
        const { id, receipt, confirm } = req.body ?? {};
        if (restoring || writes || isWorkPending()) {
            return res.status(409).json({ error: "Wait for the active job to finish." });
        }
        res.set("Cache-Control", "private, no-store");
        try {
            if (action === "preview") return res.json(await previewRestore(state, id));
            requireValid(confirm === true && typeof id === "string", "Confirm this recovery action.");
            requireValid(["restore", "resume", "rollback"].includes(action), "Unknown recovery action.");
            restoring = true;
            await enqueueWork(async () => {
                if (action === "restore") {
                    await restoreLibrary(state, id, receipt);
                } else {
                    await finishRestore(state, id, action === "rollback");
                    if (!state.recoveryReason()) state.recoverInterruptedUploads();
                }
                await changed();
            });
            res.json({ ok: true });
        } catch (error) {
            res.status(409).json({ error: error instanceof RecoveryError ? error.message :
                "Recovery could not complete. Check files, permissions, free space and the current recovery status." });
        } finally {
            if (action !== "preview") restoring = false;
        }
    });

    router.use("/api", (req, res, next) => {
        if (["GET", "HEAD"].includes(req.method) && !req.path.startsWith("/spotify/")) return next();
        if (restoring || state.recoveryReason()) {
            return res.status(409).json({ error: "Library writes are paused. Review Library recovery in admin." });
        }
        writes++;
        res.once("close", () => { writes--; });
        next();
    });
}
