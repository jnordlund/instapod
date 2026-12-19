/**
 * pipeline-runner.ts — Standalone script that runs the full pipeline once.
 * Spawned as a child process by the main server to avoid blocking Express.
 *
 * Reads config from CONFIG_PATH env, runs the pipeline, then exits.
 */
import { loadConfig } from "./config.js";
import { StateManager } from "./state.js";
import { PartialImportError, runPipeline } from "./worker.js";
import type { ImportRequest } from "./types.js";

async function main() {
    const config = loadConfig();
    const state = new StateManager(config.data_dir);

    const request: ImportRequest = process.argv[2] ? JSON.parse(process.argv[2]) : { kind: "manual" };
    return runPipeline(config, state, request);
}

main()
    .then(run => {
        process.exit(run.status === "partial" ? 2 : 0);
    })
    .catch((err) => {
        console.error("[pipeline-runner] Import error:", err);
        process.exit(err instanceof PartialImportError ? 2 : 1);
    });
