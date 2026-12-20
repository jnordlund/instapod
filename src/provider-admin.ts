import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Router } from "express";
import { InstapaperClient } from "./instapaper.js";
import { ProviderChecks, providerRequest, type Service } from "./provider.js";
import type { StateManager } from "./state.js";
import { testTranslationConfig } from "./translator.js";
import { synthesize } from "./tts.js";
import type { AppConfig } from "./types.js";
import { enqueueWork, isWorkPending } from "./work-queue.js";

async function probe(config: AppConfig, service: Service) {
    if (service === "instapaper") {
        await new InstapaperClient(config.instapaper).getBookmarks();
    } else if (service === "translation") {
        await testTranslationConfig(config.translation);
    } else {
        const dir = await mkdtemp(join(tmpdir(), "instapod-check-"));
        try {
            await synthesize("Instapod.", join(dir, "sample.mp3"), config.tts, { timeoutMs: 120_000 });
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
    }
}

export function registerProviderChecks(router: Router, state: StateManager, getConfig: () => AppConfig, changed: () => void) {
    router.post("/api/providers/:service/check", async (req, res) => {
        try {
            const pause = state.getProviderPauses().find(item => item.service === req.params.service);
            if (!pause || isWorkPending()) return res.status(409).json({ error: "Refresh Imports after the current job finishes." });
            if (pause.retryAt && Date.parse(pause.retryAt) > Date.now()) {
                return res.status(429).json({ error: "Wait for the retry time before checking again." });
            }
            const config = getConfig();
            const service = pause.service;
            if (service !== "instapaper" && service !== "translation" && service !== (config.tts.provider ?? "edge-tts")) {
                return res.status(409).json({ error: "This narration service is inactive. Check the selected TTS provider." });
            }
            const checks = new ProviderChecks(state, service);
            await enqueueWork(() => checks.run(() => providerRequest(service, async () => {
                await probe(config, service);
                if (getConfig() !== config) throw new Error("Settings changed");
            })));
            const name = service === "translation" ? "openai" : service === "instapaper" ? service : "tts";
            state.recordProviderCalls({ [name]: { failed: false, lastSuccess: new Date().toISOString() } });
            changed();
            res.json({ ok: true });
        } catch {
            res.status(502).json({ error: "Check failed. Review your saved settings and service availability." });
        }
    });
}
