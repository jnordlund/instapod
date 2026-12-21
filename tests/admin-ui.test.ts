import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Script } from "node:vm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { loadServerConfig } from "../src/config.js";
import { ImportRunner } from "../src/scheduler.js";
import { createServer } from "../src/server.js";
import { StateManager } from "../src/state.js";
import { DEFAULT_TEXT_PROMPT_TEMPLATE, DEFAULT_TITLE_PROMPT_TEMPLATE } from "../src/translation-prompts.js";
import { TTS_VOICE_SUGGESTIONS } from "../src/tts-catalog.js";
import { DEFAULT_OPENAI_TTS } from "../src/tts-config.js";

describe("admin UI", () => {
    let dir: string;
    let server: Server;
    let base: string;
    let cookie: string;

    beforeAll(async () => {
        dir = mkdtempSync(join(tmpdir(), "instapod-admin-ui-"));
        const path = join(dir, "config.yaml");
        vi.stubEnv("CONFIG_PATH", path);
        writeFileSync(path, "{}");
        const config = loadServerConfig(path);
        config.data_dir = dir;
        const app = createServer(config, new StateManager(dir), new ImportRunner());
        server = app.listen(0, "127.0.0.1");
        await once(server, "listening");
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("No test address");
        base = `http://127.0.0.1:${address.port}`;
        const setup = await fetch(`${base}/api/admin/setup`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ password: "ui-test-password" }),
        });
        expect(setup.status).toBe(200);
        cookie = setup.headers.get("set-cookie")?.split(";")[0] ?? "";
        expect(cookie).not.toBe("");
    });

    afterAll(async () => {
        vi.unstubAllEnvs();
        if (server) await new Promise<void>(resolve => server.close(() => resolve()));
        if (dir) rmSync(dir, { recursive: true, force: true });
    });

    async function get(path: string, type: RegExp) {
        const response = await fetch(base + path, { headers: { Cookie: cookie } });
        expect(response.status).toBe(200);
        expect(response.headers.get("content-type")).toMatch(type);
        expect(response.headers.get("cache-control")).toBe("private, no-store");
        return response.text();
    }

    it("serves only the linked assets to authenticated admins", async () => {
        const html = await get("/admin", /^text\/html/);
        expect(html).toContain('role="tablist"');
        expect(html).toContain('id="tab-setup"');
        expect(html).not.toContain("<style>");
        expect(html).not.toContain("ui-test-password");
        const cssPath = html.match(/<link rel="stylesheet" href="(\/admin\/[^"]+)">/)?.[1];
        const scriptPath = html.match(/<script src="(\/admin\/[^"]+)"><\/script>/)?.[1];
        if (!cssPath || !scriptPath) throw new Error("Missing admin stylesheet or browser script");
        expect(html).toContain('id="tab-imports"');
        expect(html).toContain('/admin/assets/imports.js');
        expect(html).toContain('/admin/assets/imports.css');
        expect(html).toContain('id="providerPanel"');
        expect(html).toContain('id="healthPanel"');
        expect(html).toContain('/admin/assets/health.js');
        for (const path of [cssPath, scriptPath, "/admin/assets/imports.js", "/admin/assets/imports.css", "/admin/assets/health.js", "/admin/assets/audio-review.js", "/admin/assets/recovery.js"]) {
            expect((await fetch(base + path)).status).toBe(401);
        }
        const template = await fetch(base + "/admin/assets/index.html", { headers: { Cookie: cookie } });
        expect(template.status).toBe(404);

        const css = await get(cssPath, /^text\/css/);
        expect(css).toContain("prefers-color-scheme: dark");
        const js = await get(scriptPath, /^(application|text)\/javascript/);
        const bootstrap = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
        expect(bootstrap).toBeTruthy();
        expect(html.indexOf("const ADMIN_DEFAULTS")).toBeLessThan(html.indexOf(scriptPath));
        expect(new Script(bootstrap + "\nADMIN_DEFAULTS").runInNewContext()).toEqual({
            DEFAULT_OPENAI_TTS,
            TTS_VOICE_SUGGESTIONS,
            DEFAULT_TITLE_PROMPT: DEFAULT_TITLE_PROMPT_TEMPLATE,
            DEFAULT_TEXT_PROMPT: DEFAULT_TEXT_PROMPT_TEMPLATE,
        });
        const history = await get("/admin/assets/imports.js", /javascript/);
        await get("/admin/assets/imports.css", /^text\/css/);
        const audioReview = await get("/admin/assets/audio-review.js", /javascript/);
        expect(html).toContain('id="audioDeleteDialog"');
        expect(html.indexOf("/admin/assets/audio-review.js")).toBeGreaterThan(0);
        expect(html.indexOf("/admin/assets/audio-review.js")).toBeLessThan(html.indexOf("/admin/assets/health.js"));
        const health = await get("/admin/assets/health.js", /javascript/);
        const recovery = await get("/admin/assets/recovery.js", /javascript/);
        expect(html).toContain('id="recoveryPanel"');
        expect(() => new Script([bootstrap, js, history, audioReview, health, recovery].join("\n"))).not.toThrow();
        expect(js).toContain("saveEpisodeTitle");
        expect(js).not.toContain('value="${escapeHtml(ep.title)}"');
    });

    it("locks only Spotify controls overridden by the environment", async () => {
        vi.stubEnv("SPOTIFY_UPLOAD_EPISODE_LIMIT", "60");
        vi.stubEnv("SPOTIFY_UPLOAD_AUTO_DELETE_OLDEST", undefined);
        const limit = await get("/admin", /^text\/html/);
        expect(limit).toMatch(/id="cfg-spotify-episode_limit"[^>]*disabled/);
        expect(limit).toContain("Set by SPOTIFY_UPLOAD_EPISODE_LIMIT.");
        expect(limit).not.toMatch(/id="cfg-spotify-auto_delete_oldest"[^>]*disabled/);

        vi.stubEnv("SPOTIFY_UPLOAD_EPISODE_LIMIT", undefined);
        vi.stubEnv("SPOTIFY_UPLOAD_AUTO_DELETE_OLDEST", "false");
        const policy = await get("/admin", /^text\/html/);
        expect(policy).not.toMatch(/id="cfg-spotify-episode_limit"[^>]*disabled/);
        expect(policy).toContain("Choose your plan.");
        expect(policy).toMatch(/id="cfg-spotify-auto_delete_oldest"[^>]*disabled/);
    });
});
