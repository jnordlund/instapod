import { afterEach, describe, expect, it, vi } from "vitest";
import { mergeConfigUpdate } from "../src/admin.js";
import { secureAdminCredentials } from "../src/admin-credentials.js";
import { ConfigValidationError } from "../src/config.js";
import { createServer } from "../src/server.js";
import { StateManager } from "../src/state.js";
import { ImportRunner } from "../src/scheduler.js";
import type { AppConfig } from "../src/types.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { Server } from "node:http";

let tempDirs: string[] = [];
let servers: Server[] = [];
const adminCredentials = secureAdminCredentials({ password: "secret" });

afterEach(async () => {
    await Promise.all(servers.map((server) => new Promise<void>((resolve) => {
        server.close(() => resolve());
    })));
    servers = [];
    for (const dir of tempDirs) {
        rmSync(dir, { recursive: true, force: true });
    }
    tempDirs = [];
});

function makeConfig(): AppConfig {
    return {
        instapaper: {
            consumer_key: "ck",
            consumer_secret: "cs",
            username: "user",
            password: "pass",
        },
        filters: { tags: ["pod"] },
        translation: {
            api_base: "https://api.openai.com/v1",
            api_key: "sk-test",
            model: "gpt-4o-mini",
            target_language: "svenska",
            skip_if_same: true,
            title_prompt: "",
            text_prompt: "",
        },
        tts: {
            voice: "sv-SE-SofieNeural",
            rate: "+0%",
            pitch: "+0Hz",
        },
        spotify_upload: {
            enabled: false,
            cli_path: "save-to-spotify",
            language: "sv",
            wait_for_ready: false,
        },
        schedule: { cron: "*/30 * * * *" },
        server: {
            port: 8080,
            base_url: "https://pod.example.com",
        },
        feed: {
            title: "Test Feed",
            description: "A test feed",
            language: "sv",
            author: "Tester",
        },
        feed_access: {
            enabled: false,
            token: "",
        },
        admin: {
            ...adminCredentials,
            allowed_cidrs: [],
        },
        data_dir: "/tmp/instapod-test",
    };
}

describe("mergeConfigUpdate", () => {
    it("keeps the Spotify policy used by pipeline children when overridden by the environment", () => {
        const current = makeConfig();
        Object.assign(current.spotify_upload!, { episode_limit: 60, auto_delete_oldest: false });
        const change = { spotify_upload: { episode_limit: 30, auto_delete_oldest: true } };
        expect(mergeConfigUpdate(current, change)).toMatchObject(change);
        vi.stubEnv("SPOTIFY_UPLOAD_AUTO_DELETE_OLDEST", "false");
        vi.stubEnv("SPOTIFY_UPLOAD_EPISODE_LIMIT", "60");
        try {
            expect(mergeConfigUpdate(current, change).spotify_upload).toEqual(current.spotify_upload);
        } finally {
            vi.unstubAllEnvs();
        }
    });

    it("rejects invalid admin-save updates", () => {
        const current = makeConfig();

        expect(() => mergeConfigUpdate(current, null)).toThrow(ConfigValidationError);

        expect(() =>
            mergeConfigUpdate(current, {
                server: { port: 70000 } as AppConfig["server"],
                unsupported: true,
            })
        ).toThrow(ConfigValidationError);

        try {
            mergeConfigUpdate(current, {
                server: { port: 70000 } as AppConfig["server"],
                unsupported: true,
            });
        } catch (err) {
            expect(err).toBeInstanceOf(ConfigValidationError);
            expect((err as ConfigValidationError).issues).toContain(
                "unsupported is not a supported config key"
            );
            expect((err as ConfigValidationError).issues).toContain(
                "server.port must be an integer between 1 and 65535"
            );
        }

        expect(current.server.port).toBe(8080);
    });

    it("preserves masked secrets while accepting valid updates", () => {
        const current = makeConfig();

        const merged = mergeConfigUpdate(current, {
            instapaper: {
                ...current.instapaper,
                consumer_secret: "••••••••",
                password: "••••••••",
            },
            translation: {
                ...current.translation,
                api_key: "••••••••",
            },
            admin: {
                password: "••••••••",
                allowed_cidrs: ["127.0.0.0/8"],
            },
            server: {
                port: 9090,
                base_url: "https://new.example.com",
            },
            feed_access: {
                enabled: true,
                token: "abc1234567890_xyz",
            },
        });

        expect(merged.instapaper.consumer_secret).toBe("cs");
        expect(merged.instapaper.password).toBe("pass");
        expect(merged.translation.api_key).toBe("sk-test");
        expect(merged.admin?.password).toBeUndefined();
        expect(merged.admin?.password_hash).toBe(adminCredentials.password_hash);
        expect(merged.admin?.session_secret).toBe(adminCredentials.session_secret);
        expect(merged.admin?.allowed_cidrs).toEqual(["127.0.0.0/8"]);
        expect(merged.server).toEqual({
            port: 9090,
            base_url: "https://new.example.com",
        });
        expect(merged.feed_access).toEqual({
            enabled: true,
            token: "abc1234567890_xyz",
        });
    });
});

describe("admin trigger", () => {
    it("serves the private landing page at the root", async () => {
        const dataDir = mkdtempSync(join(tmpdir(), "instapod-landing-test-"));
        tempDirs.push(dataDir);
        const config = makeConfig();
        config.data_dir = dataDir;

        const app = createServer(
            config,
            new StateManager(dataDir),
            new ImportRunner()
        );
        const server = app.listen(0);
        servers.push(server);
        await new Promise<void>((resolve) => server.once("listening", resolve));
        const address = server.address();
        if (!address || typeof address === "string") {
            throw new Error("Expected TCP test server address");
        }
        const baseUrl = `http://127.0.0.1:${address.port}`;

        const response = await fetch(`${baseUrl}/`, { redirect: "manual" });
        const body = await response.text();

        expect(response.status).toBe(200);
        expect(response.headers.get("content-type")).toContain("text/html");
        expect(response.headers.get("location")).toBeNull();
        expect(body).toContain("Open admin");
        expect(body).toContain('href="/admin"');
        expect(body).toContain("https://github.com/jnordlund/instapod");
        expect(body).toContain('aria-label="GitHub repository"');

        const favicon = await fetch(`${baseUrl}/favicon.ico`);
        expect(favicon.status).toBe(204);
    });

    it("blocks manual pipeline runs until config is runnable", async () => {
        const dataDir = mkdtempSync(join(tmpdir(), "instapod-admin-test-"));
        tempDirs.push(dataDir);
        const config = makeConfig();
        config.data_dir = dataDir;
        config.instapaper.consumer_key = "";
        config.instapaper.consumer_secret = "";
        config.instapaper.password = "";
        config.translation.api_key = "";
        config.server.base_url = "";

        let triggered = false;
        const app = createServer(
            config,
            new StateManager(dataDir),
            new ImportRunner(async () => {
                triggered = true;
            })
        );
        const server = app.listen(0);
        servers.push(server);
        await new Promise<void>((resolve) => server.once("listening", resolve));
        const address = server.address();
        if (!address || typeof address === "string") {
            throw new Error("Expected TCP test server address");
        }
        const baseUrl = `http://127.0.0.1:${address.port}`;

        const login = await fetch(`${baseUrl}/api/admin/login`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ password: "secret" }),
        });
        expect(login.status).toBe(200);
        const cookie = login.headers.get("set-cookie")?.split(";")[0];
        expect(cookie).toBeTruthy();

        const maskedConfigResponse = await fetch(`${baseUrl}/api/config`, {
            headers: { Cookie: cookie ?? "" },
        });
        const maskedConfig = await maskedConfigResponse.json();
        expect(maskedConfig.instapaper.password).toBe("");
        expect(maskedConfig.translation.api_key).toBe("");
        expect(maskedConfig.admin.password).toBe("••••••••");
        expect(maskedConfig.admin).not.toHaveProperty("password_hash");
        expect(maskedConfig.admin).not.toHaveProperty("session_secret");
        expect(maskedConfig.feed_access).toEqual({
            enabled: false,
            token: "",
        });

        const invalid = await fetch(`${baseUrl}/api/config`, {
            method: "PUT",
            headers: { Cookie: cookie ?? "", "Content-Type": "application/json" },
            body: JSON.stringify({ server: { base_url: "invalid" }, feed: { title: "" } }),
        });
        expect(invalid.status).toBe(400);
        expect((await invalid.json()).fieldErrors).toEqual({
            "server.base_url": "This field must be an http(s) URL.",
            "feed.title": "This field is required.",
        });

        const trigger = await fetch(`${baseUrl}/api/trigger`, {
            method: "POST",
            headers: { Cookie: cookie ?? "" },
        });
        const body = await trigger.json();

        expect(trigger.status).toBe(409);
        expect(body.status).toBe("blocked");
        expect(body.onboarding.runnable).toBe(false);
        expect(triggered).toBe(false);
    });

    it("updates episode titles from the admin API", async () => {
        const dataDir = mkdtempSync(join(tmpdir(), "instapod-admin-episodes-test-"));
        tempDirs.push(dataDir);
        const config = makeConfig();
        config.data_dir = dataDir;
        const state = new StateManager(dataDir);
        state.addProcessed({
            bookmarkId: "123",
            title: "Original title",
            source: "example.com",
            filename: "123-original.mp3",
            duration: 60,
            pubDate: "2026-01-15T10:00:00Z",
        });

        const app = createServer(
            config,
            state,
            new ImportRunner()
        );
        const server = app.listen(0);
        servers.push(server);
        await new Promise<void>((resolve) => server.once("listening", resolve));
        const address = server.address();
        if (!address || typeof address === "string") {
            throw new Error("Expected TCP test server address");
        }
        const baseUrl = `http://127.0.0.1:${address.port}`;

        const login = await fetch(`${baseUrl}/api/admin/login`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ password: "secret" }),
        });
        const cookie = login.headers.get("set-cookie")?.split(";")[0] ?? "";

        const adminPage = await fetch(`${baseUrl}/admin`, {
            headers: { Cookie: cookie },
        });
        const adminHtml = await adminPage.text();
        const renderedScript = adminHtml.match(/<script>([\s\S]*?)<\/script>/)?.[1];
        expect(adminPage.status).toBe(200);
        expect(renderedScript).toBeTruthy();
        expect(() => new Function(renderedScript ?? "")).not.toThrow();
        expect(adminHtml).toContain('role="tablist"');
        expect(adminHtml).toContain("saveEpisodeTitle");
        expect(adminHtml).not.toContain('value="${escapeHtml(ep.title)}"');

        const update = await fetch(`${baseUrl}/api/episodes/123`, {
            method: "PUT",
            headers: {
                "Content-Type": "application/json",
                Cookie: cookie,
            },
            body: JSON.stringify({ title: ' "Quoted" title ' }),
        });
        const body = await update.json();

        expect(update.status).toBe(200);
        expect(body.episode.title).toBe('"Quoted" title');
        expect(state.getProcessedBookmarks()[0].title).toBe('"Quoted" title');

        const invalid = await fetch(`${baseUrl}/api/episodes/123`, {
            method: "PUT",
            headers: {
                "Content-Type": "application/json",
                Cookie: cookie,
            },
            body: JSON.stringify({ title: " " }),
        });
        expect(invalid.status).toBe(400);

        const missing = await fetch(`${baseUrl}/api/episodes/missing`, {
            method: "PUT",
            headers: {
                "Content-Type": "application/json",
                Cookie: cookie,
            },
            body: JSON.stringify({ title: "Other" }),
        });
        expect(missing.status).toBe(404);
    });
});

describe("feed access routes", () => {
    async function startTestServer(config: AppConfig) {
        const dataDir = mkdtempSync(join(tmpdir(), "instapod-feed-access-test-"));
        tempDirs.push(dataDir);
        config.data_dir = dataDir;
        mkdirSync(join(dataDir, "audio"), { recursive: true });
        writeFileSync(join(dataDir, "audio", "test.mp3"), "audio");

        const state = new StateManager(dataDir);
        state.addProcessed({
            bookmarkId: "test-episode",
            title: "Test Episode",
            source: "example.com",
            filename: "test.mp3",
            duration: 1,
            pubDate: "2026-01-01T00:00:00Z",
        });
        const app = createServer(config, state, new ImportRunner());
        const server = app.listen(0);
        servers.push(server);
        await new Promise<void>((resolve) => server.once("listening", resolve));
        const address = server.address();
        if (!address || typeof address === "string") {
            throw new Error("Expected TCP test server address");
        }
        return `http://127.0.0.1:${address.port}`;
    }

    it("serves legacy feed and audio routes when token protection is disabled", async () => {
        const config = makeConfig();
        const baseUrl = await startTestServer(config);

        expect((await fetch(`${baseUrl}/feed`)).status).toBe(200);
        expect((await fetch(`${baseUrl}/abc1234567890_xyz/feed`)).status).toBe(404);
        expect((await fetch(`${baseUrl}/audio/test.mp3`)).status).toBe(200);
        expect((await fetch(`${baseUrl}/abc1234567890_xyz/audio/test.mp3`)).status).toBe(404);
    });

    it("requires the configured token for feed and audio routes when enabled", async () => {
        const config = makeConfig();
        config.feed_access = {
            enabled: true,
            token: "abc1234567890_xyz",
        };
        const baseUrl = await startTestServer(config);

        expect((await fetch(`${baseUrl}/feed`)).status).toBe(404);
        expect((await fetch(`${baseUrl}/wrongtoken123456/feed`)).status).toBe(404);
        expect((await fetch(`${baseUrl}/abc1234567890_xyz/feed`)).status).toBe(200);
        expect((await fetch(`${baseUrl}/audio/test.mp3`)).status).toBe(404);
        expect((await fetch(`${baseUrl}/wrongtoken123456/audio/test.mp3`)).status).toBe(404);
        expect((await fetch(`${baseUrl}/abc1234567890_xyz/audio/test.mp3`)).status).toBe(200);
    });

    it("streams a known episode to authenticated admins with range support", async () => {
        const config = makeConfig();
        config.feed_access = { enabled: true, token: "abc1234567890_xyz" };
        const baseUrl = await startTestServer(config);
        const audioUrl = `${baseUrl}/api/episodes/test-episode/audio`;
        expect((await fetch(audioUrl)).status).toBe(401);

        const login = await fetch(`${baseUrl}/api/admin/login`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ password: "secret" }),
        });
        const cookie = login.headers.get("set-cookie")?.split(";")[0] ?? "";
        const range = await fetch(audioUrl, { headers: { Cookie: cookie, Range: "bytes=1-2" } });
        expect(range.status).toBe(206);
        expect(range.headers.get("content-type")).toContain("audio/mpeg");
        expect(range.headers.get("cache-control")).toBe("private, no-store");
        expect(await range.text()).toBe("ud");
        expect((await fetch(`${baseUrl}/api/episodes/unknown/audio`, { headers: { Cookie: cookie } })).status).toBe(404);
        expect((await fetch(`${baseUrl}/audio/test.mp3`)).status).toBe(404);
    });

    it("deletes audio only after removing the episode from state", async () => {
        const baseUrl = await startTestServer(makeConfig());
        const login = await fetch(`${baseUrl}/api/admin/login`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ password: "secret" }),
        });
        const cookie = login.headers.get("set-cookie")!.split(";")[0];
        const remove = () => fetch(`${baseUrl}/api/episodes/test-episode`, { method: "DELETE", headers: { cookie } });
        const failed = vi.spyOn(StateManager.prototype, "removeProcessed").mockReturnValueOnce(false);
        try {
            expect((await remove()).status).toBe(404);
            expect((await fetch(`${baseUrl}/audio/test.mp3`)).status).toBe(200);
        } finally {
            failed.mockRestore();
        }
        expect((await remove()).status).toBe(200);
        expect((await fetch(`${baseUrl}/audio/test.mp3`)).status).toBe(404);
    });
});
