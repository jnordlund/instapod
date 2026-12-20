import { rollbackInterruptedRestore } from "./recovery.js";
import { loadServerConfig } from "./config.js";
import { StateManager } from "./state.js";
import { createServer } from "./server.js";
import { ImportRunner, startScheduler } from "./scheduler.js";
import { installConsoleLogCapture } from "./logs.js";
import { isRunnableConfig } from "./onboarding.js";
import { HealthMonitor } from "./health.js";
import type { AppConfig } from "./types.js";

installConsoleLogCapture();

async function main() {
    console.log("🎙️  Instapod starting...");

    // 1. Load config in draft mode so first-run admin can open before setup is complete.
    const config = loadServerConfig();
    console.log(`[config] Loaded config for feed: "${config.feed.title}"`);

    // 2. Initialize state (for the server to read — pipeline writes its own)
    const state = new StateManager(config.data_dir);
    rollbackInterruptedRestore(state);
    const imports = new ImportRunner(undefined, state);
    const health = new HealthMonitor(config, state, imports);
    console.log(`[state] Data dir: ${config.data_dir}`);

    let schedulerTask: ReturnType<typeof startScheduler> | null = null;
    let schedulerCron: string | null = null;

    let activeConfig = config;
    const syncScheduler = (nextConfig: AppConfig) => {
        activeConfig = nextConfig;
        if (health.storageBlocked || !isRunnableConfig(nextConfig)) {
            if (schedulerTask) {
                schedulerTask.destroy();
                schedulerTask = null;
                schedulerCron = null;
                console.log("[scheduler] Stopped until setup and storage are ready");
            }
            console.log("[setup] Pipeline disabled. Check configuration and library health in admin.");
            return false;
        }

        if (schedulerTask && schedulerCron === nextConfig.schedule.cron) {
            return true;
        }

        schedulerTask?.destroy();

        schedulerTask = startScheduler(nextConfig.schedule.cron, imports);
        schedulerCron = nextConfig.schedule.cron;
        return true;
    };

    // 3. Start HTTP server
    const app = createServer(config, state, imports, syncScheduler, health);
    await health.refresh();
    if (!health.storageBlocked) state.recoverInterruptedUploads();
    health.onStorageChange = () => syncScheduler(activeConfig);
    setInterval(() => { void health.refresh(); }, 60_000).unref();

    app.listen(config.server.port, () => {
        console.log(`[server] Listening on port ${config.server.port}`);
        console.log(`[server] Feed URL: ${config.server.base_url}/feed`);
    });

    // 4. Start scheduler and initial pipeline only when setup is complete.
    const runnableAtStartup = syncScheduler(config);
    if (runnableAtStartup) {
        console.log("[startup] Running initial pipeline...");
        await imports.start({ kind: "startup" });
    } else {
        console.log("[startup] Skipping initial pipeline until setup is complete");
    }

    console.log("🎙️  Instapod ready!");
}

main().catch((err) => {
    console.error("Fatal error:", err);
    process.exit(1);
});
