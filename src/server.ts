import express from "express";
import { join, resolve } from "node:path";
import { mkdirSync } from "node:fs";
import type { AppConfig } from "./types.js";
import { StateManager } from "./state.js";
import { generateFeed } from "./feed.js";
import { createAdminRouter } from "./admin.js";
import { renderLandingPage } from "./landing.js";
import { isFeedAccessAllowed, isFeedAccessEnabled } from "./feed-access.js";
import { sendAudio } from "./audio.js";
import { HealthMonitor } from "./health.js";
import type { ImportRunner } from "./scheduler.js";

export function createServer(
    config: AppConfig,
    state: StateManager,
    imports: ImportRunner,
    onConfigChanged?: (config: AppConfig) => void,
    monitor?: HealthMonitor,
) {
    const app = express();
    app.set("trust proxy", config.server.trusted_proxies ?? false);
    const audioDir = resolve(join(config.data_dir, "audio"));

    // Ensure audio directory exists
    try {
        mkdirSync(audioDir, { recursive: true });
    } catch {
        // The background check reports unavailable storage. Keep liveness and admin accessible.
        console.error("[server] Cannot prepare the audio directory. Check storage in admin.");
    }
    const health = monitor ?? new HealthMonitor(config, state, imports);
    if (!monitor) void health.refresh();

    // Liveness must work even when storage or external services are unavailable.
    app.get("/healthz", (_req, res) => {
        res.set("Cache-Control", "no-store").json({ status: "ok" });
    });
    app.get("/health", (_req, res) => {
        res.set("Cache-Control", "no-store").json(health.snapshot().summary);
    });

    // JSON body parsing for admin API (limit size to prevent abuse)
    app.use(express.json({ limit: "1mb" }));

    // Mutable config reference for admin updates
    let currentConfig = config;
    const getConfig = () => currentConfig;
    const setConfig = (c: AppConfig) => {
        currentConfig = c;
        health.configure(c);
    };
    imports.onFinished = () => health.libraryChanged();

    // ── Admin routes ──
    app.use(createAdminRouter(getConfig, setConfig, state, imports, onConfigChanged, health));

    app.get("/", (_req, res) => {
        res.set("Content-Type", "text/html; charset=utf-8");
        res.send(renderLandingPage());
    });

    app.get("/favicon.ico", (_req, res) => {
        res.status(204).end();
    });

    async function sendFeed(res: express.Response): Promise<void> {
        try {
            const episodes = state.readableEpisodes();
            if (!episodes.length && state.recoveryReason()) {
                res.status(503).end();
                return;
            }
            const feedXml = await generateFeed(currentConfig, episodes);

            res.set("Content-Type", "application/rss+xml; charset=utf-8");
            res.send(feedXml);
        } catch (err) {
            console.error("Error generating feed:", err);
            res.status(500).json({ error: "Failed to generate feed" });
        }
    }

    /**
     * GET /feed — serve the podcast RSS feed when token protection is disabled
     */
    app.get("/feed", (_req, res) => {
        if (isFeedAccessEnabled(currentConfig)) {
            res.status(404).end();
            return;
        }
        sendFeed(res);
    });

    /**
     * GET /:token/feed — serve the podcast RSS feed when token protection is enabled
     */
    app.get("/:token/feed", (req, res) => {
        if (!isFeedAccessAllowed(currentConfig, req.params.token)) {
            res.status(404).end();
            return;
        }
        sendFeed(res);
    });

    // Resolve legacy links through the library too. Orphan files must not be served.
    app.get(["/audio/episodes/:id.mp3", "/:token/audio/episodes/:id.mp3",
        "/audio/:filename", "/:token/audio/:filename"], (req, res, next) => {
        const { token, id, filename } = req.params;
        if (token === undefined ? isFeedAccessEnabled(currentConfig) : !isFeedAccessAllowed(currentConfig, token)) {
            res.status(404).end();
            return;
        }
        const current = state.resolveAudio(id, filename);
        if (!current) {
            res.status(404).end();
            return;
        }
        sendAudio(res, next, audioDir, current);
    });

    return app;
}
