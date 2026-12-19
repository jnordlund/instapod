import { afterEach, describe, expect, it, vi } from "vitest";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mergeConfigUpdate } from "../src/admin.js";
import { clearLoginRateLimit } from "../src/admin-auth.js";
import { ConfigValidationError, loadConfig, loadServerConfig } from "../src/config.js";
import { ImportRunner } from "../src/scheduler.js";
import { createServer } from "../src/server.js";
import { StateManager } from "../src/state.js";

const servers: Server[] = [];
const dirs: string[] = [];
const json = { "Content-Type": "application/json" };
const forwarding = { "X-Forwarded-Proto": "https", "X-Forwarded-For": "192.0.2.3" };

afterEach(async () => {
    for (const server of servers.splice(0)) {
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
    }
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    vi.unstubAllEnvs();
    clearLoginRateLimit("127.0.0.1");
});

function fixture(yaml = "") {
    const dir = mkdtempSync(join(tmpdir(), "instapod-auth-"));
    dirs.push(dir);
    const path = join(dir, "config.yaml");
    writeFileSync(path, `data_dir: ${JSON.stringify(dir)}\n${yaml}`);
    vi.stubEnv("CONFIG_PATH", path);
    return path;
}

async function start(path: string) {
    const config = loadServerConfig(path);
    const app = createServer(config, new StateManager(config.data_dir), new ImportRunner());
    const server = app.listen(0, "127.0.0.1");
    servers.push(server);
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing test address");
    return (route: string, init?: RequestInit) => fetch(`http://127.0.0.1:${address.port}${route}`, init);
}

function post(password: string, headers = {}) {
    return { method: "POST", headers: { ...json, ...headers }, body: JSON.stringify({ password }) };
}

function session(response: Response) {
    const cookie = response.headers.get("set-cookie");
    expect(cookie).toContain("instapod_session=");
    return cookie!.split(";")[0];
}

describe("admin access", () => {
    it("migrates a legacy password once, keeps login working and restores a missing signing secret", async () => {
        const path = fixture("admin:\n  password: legacy-password\n");
        const request = await start(path);
        const first = loadServerConfig(path);
        expect(readFileSync(path, "utf8")).not.toContain("legacy-password");
        expect(first.admin?.password).toBeUndefined();
        expect(first.admin?.password_hash).toMatch(/^scrypt-v1\$/);
        expect(first.admin?.session_secret).toMatch(/^[a-f0-9]{64}$/);
        expect(loadServerConfig(path).admin).toEqual(first.admin);
        expect((await request("/admin/?next=setup")).headers.get("content-type")).toContain("text/html");
        expect((await request("/api/admin/login", post(first.admin!.password_hash!))).status).toBe(401);
        const cookie = session(await request("/api/admin/login", post("legacy-password")));
        const restarted = await start(path);
        expect((await restarted("/api/config", { headers: { cookie } })).status).toBe(200);
        expect((await restarted("/api/config", { headers: { cookie: cookie + ".extra" } })).status).toBe(401);

        writeFileSync(path, `data_dir: ${JSON.stringify(first.data_dir)}\nadmin:\n  password_hash: ${first.admin!.password_hash}\n`);
        const rotated = await start(path);
        expect(loadServerConfig(path).admin?.session_secret).not.toBe(first.admin?.session_secret);
        expect((await rotated("/api/config", { headers: { cookie } })).status).toBe(401);
    });

    it("sets a salted password, masks it, and revokes older sessions on password change", async () => {
        const path = fixture();
        const request = await start(path);
        expect(await (await request("/admin/?first=1")).text()).toContain("Set an admin password");
        const setup = await request("/api/admin/setup", post("first-password", forwarding));
        const first = loadServerConfig(path).admin!;
        const cookie = session(setup);
        expect(setup.headers.get("set-cookie")).not.toContain("Secure");
        expect((await request("/api/admin/setup", post("replacement"))).status).toBe(400);
        const update = async (password: string) => request("/api/config", {
            method: "PUT", headers: { cookie, ...json }, body: JSON.stringify({ admin: { password } }),
        });
        expect((await update("••••••••")).status).toBe(200);
        expect(loadServerConfig(path).admin).toEqual(first);
        const newCookie = session(await update("second-password"));
        const saved = loadServerConfig(path).admin!;
        expect(saved.session_secret).not.toBe(first.session_secret);
        expect(saved.password_hash).not.toBe(first.password_hash);
        expect(readFileSync(path, "utf8")).not.toMatch(/first-password|second-password/);
        expect((await request("/api/config", { headers: { cookie } })).status).toBe(401);
        expect((await request("/api/config", { headers: { cookie: newCookie } })).status).toBe(200);
        expect((await request("/api/admin/login", post("first-password"))).status).toBe(401);
        expect((await request("/api/admin/login", post("second-password"))).status).toBe(200);
        const other = await start(fixture());
        await other("/api/admin/setup", post("second-password"));
        expect(loadServerConfig().admin!.password_hash).not.toBe(saved.password_hash);
    });

    it("uses the network peer unless the site explicitly trusts the proxy", async () => {
        const allowed = "admin:\n  allowed_cidrs: ['192.0.2.3']\n";
        const direct = await start(fixture(allowed));
        expect((await direct("/admin", { headers: forwarding })).status).toBe(403);
        const proxied = await start(fixture(allowed + "server:\n  trusted_proxies: ['127.0.0.1/32']\n"));
        expect((await proxied("/admin")).status).toBe(403);
        const setup = await proxied("/api/admin/setup", post("password", forwarding));
        expect(setup.headers.get("set-cookie")).toContain("Secure");
        expect(setup.headers.get("set-cookie")).toContain("HttpOnly");
        const login = await proxied("/api/admin/login", post("password", forwarding));
        expect(login.headers.get("set-cookie")).toContain("Secure");
    });

    it("keeps login attempts tied to the direct connection when forwarding is disabled", async () => {
        const request = await start(fixture("admin:\n  password: test-password\n"));
        for (let attempt = 1; attempt <= 6; attempt++) {
            const response = await request("/api/admin/login", post("", { "X-Forwarded-For": `192.0.2.${attempt}` }));
            expect(response.status).toBe(attempt <= 5 ? 401 : 429);
        }
    });
});

describe("configuration boundaries", () => {
    it("keeps environment overrides out of legacy migration and subsequent admin saves", async () => {
        const path = fixture("admin:\n  password: migrate-me\ntranslation:\n  api_key: yaml-key\n");
        vi.stubEnv("INSTAPAPER_PASSWORD", "private-password");
        vi.stubEnv("TRANSLATION_API_KEY", "private-translation-key");
        vi.stubEnv("TTS_OPENAI_API_KEY", "private-narration-key");
        vi.stubEnv("FEED_ACCESS_TOKEN", "private-feed-token");
        const request = await start(path);
        expect(readFileSync(path, "utf8")).not.toContain("private-");
        const cookie = session(await request("/api/admin/login", post("migrate-me")));
        const saved = await request("/api/config", {
            method: "PUT", headers: { ...json, cookie },
            body: JSON.stringify({ feed: { title: "New title" }, translation: { api_key: "ignored" } }),
        });
        expect(saved.status).toBe(200);
        expect(readFileSync(path, "utf8")).not.toMatch(/private-|ignored/);
        expect(loadServerConfig(path).translation.api_key).toBe("private-translation-key");
        vi.unstubAllEnvs();
        const disk = loadConfig(path, { mode: "draft" });
        expect(disk.feed.title).toBe("New title");
        expect(disk.translation.api_key).toBe("yaml-key");
        expect(disk.instapaper.password).toBe("");
        expect(disk.tts.openai!.api_key).toBe("");
        expect(disk.feed_access.token).toBe("");
    });

    it("rejects reserved keys in nested updates and server-owned fields", () => {
        const config = loadServerConfig(fixture());
        for (const key of ["__proto__", "constructor", "prototype"]) {
            expect(() => mergeConfigUpdate(config, { tts: { openai: { [key]: {} } } })).toThrow(ConfigValidationError);
        }
        for (const update of [
            { admin: { password_hash: "managed" } },
            { admin: { session_secret: "managed" } },
            { server: { trusted_proxies: ["192.0.2.1"] } },
        ]) expect(() => mergeConfigUpdate(config, update)).toThrow(ConfigValidationError);
    });

    it.each(["true", "['unknown']", "['0.0.0.0/0']", "['127.0.0.1/33']"])("rejects invalid proxy trust %s", value => {
        expect(() => loadServerConfig(fixture(`server:\n  trusted_proxies: ${value}\n`))).toThrow("server.trusted_proxies");
    });
});
