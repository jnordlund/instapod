import { randomUUID } from "node:crypto";
import cron, { type ScheduledTask } from "node-cron";
import { spawn } from "node:child_process";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { ENV_OVERRIDES } from "./config.js";
import { addLog } from "./logs.js";
import { resolveNodeScriptCommand } from "./node-script.js";
import { enqueueWork, isWorkPending } from "./work-queue.js";
import type { ImportRequest } from "./types.js";
import type { StateManager } from "./state.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

/**
 * Build a restricted set of environment variables for the child process.
 * Only forwards variables the pipeline actually needs, avoiding leakage
 * of sensitive vars like NODE_OPTIONS, AWS credentials, tokens, etc.
 */
function buildChildEnv(): Record<string, string | undefined> {
    const allowed = [
        // Node.js essentials
        "PATH", "HOME", "NODE_ENV", "TZ", "XDG_CONFIG_HOME",
        // App config
        "CONFIG_PATH", "PIPELINE_MAX_CONCURRENCY", "INSTAPOD_BACKUP_DIR",
        ...Object.keys(ENV_OVERRIDES),
        "SAVE_TO_SPOTIFY_AUTH_TOKEN", "SAVE_TO_SPOTIFY_BACKEND_URL",
        "SAVE_TO_SPOTIFY_TIMEOUT", "SAVE_TO_SPOTIFY_CLIENT_ID",
        "SAVE_TO_SPOTIFY_NO_UPDATE_CHECK",
    ];

    const env: Record<string, string | undefined> = {};
    for (const key of allowed) {
        if (process.env[key] !== undefined) {
            env[key] = process.env[key];
        }
    }
    return env;
}

/**
 * Spawn the pipeline as a separate Node process.
 * This keeps all heavy work (translation, TTS) out of the main Express process.
 */
function spawnPipeline(request: ImportRequest): Promise<void | "partial"> {
    return new Promise((resolve, reject) => {
        const { command, args } = resolveNodeScriptCommand(__dirname, "pipeline-runner.js");
        const child = spawn(command, [...args, JSON.stringify(request)], {
            stdio: ["ignore", "pipe", "pipe"],      // capture child logs for admin log view
            env: buildChildEnv(),
        });

        const attachStream = (
            stream: NodeJS.ReadableStream | null,
            write: (chunk: string) => void,
            source: string,
            level: "info" | "error"
        ) => {
            if (!stream) return;
            let buffer = "";

            stream.on("data", (chunk: Buffer | string) => {
                const text = typeof chunk === "string"
                    ? chunk
                    : chunk.toString("utf-8");

                write(text);
                buffer += text;

                let newlineIndex = buffer.indexOf("\n");
                while (newlineIndex >= 0) {
                    const line = buffer.slice(0, newlineIndex).replace(/\r$/, "");
                    if (line.trim().length > 0) {
                        addLog(level, line, source);
                    }
                    buffer = buffer.slice(newlineIndex + 1);
                    newlineIndex = buffer.indexOf("\n");
                }
            });

            stream.on("end", () => {
                const line = buffer.replace(/\r$/, "").trim();
                if (line.length > 0) {
                    addLog(level, line, source);
                }
            });
        };

        attachStream(
            child.stdout,
            (chunk) => process.stdout.write(chunk),
            "pipeline",
            "info"
        );
        attachStream(
            child.stderr,
            (chunk) => process.stderr.write(chunk),
            "pipeline",
            "error"
        );

        child.on("error", (err) => {
            reject(new Error(`Pipeline spawn error: ${err.message}`));
        });

        child.on("close", (code) => {
            if (code === 0) {
                resolve();
            } else if (code === 2) {
                resolve("partial");
            } else {
                reject(new Error(`Pipeline exited with code ${code}`));
            }
        });
    });
}

/**
 * Start a cron-scheduled task that spawns the pipeline process.
 * Guards against concurrent runs.
 */
export function startScheduler(
    cronExpression: string,
    imports: ImportRunner
): ScheduledTask {
    console.log(`[scheduler] Starting with cron: ${cronExpression}`);

    const task = cron.schedule(cronExpression, async () => {
        const busy = isWorkPending();
        imports.scheduleTick(task, busy);
        if (busy) {
            console.log("[scheduler] Previous run still in progress, skipping");
            return;
        }

        await imports.start({ kind: "scheduled" });
    });

    imports.scheduleTick(task, false);
    task.on("execution:missed", () => imports.scheduleTick(task, true));
    task.on("task:stopped", () => imports.scheduleTick(null, false));
    task.on("task:started", () => imports.scheduleTick(task, false));
    return task;
}

type ImportStatus = "idle" | "queued" | "running" | "completed" | "partial" | "failed";

export class ImportRunner {
    private currentStatus: ImportStatus = "idle";
    private nextRun: Date | null = null;
    private missed = false;
    onFinished?: () => void;

    scheduleTick(task: Pick<ScheduledTask, "getNextRun"> | null, missed: boolean) {
        this.nextRun = task?.getNextRun() ?? null;
        this.missed = missed;
    }

    get schedule() {
        return {
            enabled: this.nextRun !== null,
            nextRun: this.nextRun?.toISOString() ?? null,
            missed: this.missed || (this.nextRun !== null && Date.now() > this.nextRun.getTime() + 60_000),
        };
    }

    constructor(
        private readonly run: (request: ImportRequest) => Promise<void | "partial"> = spawnPipeline,
        private readonly state?: StateManager,
    ) {}

    get status(): ImportStatus {
        return this.currentStatus;
    }

    start(request: ImportRequest = { kind: "manual" }): Promise<void> | null {
        if (this.state?.recoveryReason()) return null;
        if (this.status === "queued" || this.status === "running") return null;

        this.currentStatus = "queued";
        return enqueueWork(async () => {
            if (this.state?.recoveryReason()) {
                this.currentStatus = "idle";
                this.onFinished?.();
                return;
            }
            this.currentStatus = "running";
            console.log("[import] Pipeline started");
            const startedAt = new Date().toISOString();
            let previous: string | undefined;
            try {
                previous = this.state?.getImportStatus().lastImportId;
                const outcome = await this.run(request);
                this.currentStatus = outcome === "partial" ? "partial" : "completed";
                console.log(`[import] Pipeline ${this.currentStatus}`);
            } catch (err) {
                this.currentStatus = "failed";
                console.error("[import] Pipeline failed:", err);
            } finally {
                try {
                    if (this.state && !this.state.recoveryReason()) {
                        this.state.recoverInterruptedUploads();
                        // A child can exit before the worker gets a chance to write its report.
                        if (this.currentStatus === "failed" && this.state.getImportStatus().lastImportId === previous) {
                            this.state.recordImport({
                                id: randomUUID(), kind: request.kind, startedAt, finishedAt: new Date().toISOString(),
                                status: "failed", found: 0, imported: 0, failed: 0, issues: [],
                                problem: "Import interrupted. Check Logs and local storage.",
                            });
                        }
                    }
                } catch (error) {
                    this.currentStatus = "failed";
                    console.error("[import] Cannot finalize import state:", error);
                }
                this.onFinished?.();
            }
        });
    }
}
