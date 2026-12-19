import { describe, it, expect } from "vitest";
import { loadConfig, saveConfig, validateConfig } from "../src/config.js";
import { join } from "node:path";
import { writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

describe("loadConfig", () => {
    let tempDir: string;

    function writeConfig(content: string): string {
        tempDir = mkdtempSync(join(tmpdir(), "instapod-config-test-"));
        const path = join(tempDir, "config.yaml");
        writeFileSync(path, content, "utf-8");
        return path;
    }

    it("loads a valid config file", () => {
        const path = writeConfig(`
instapaper:
  consumer_key: "ck"
  consumer_secret: "cs"
  username: "user"
  password: "pass"
translation:
  api_key: "sk-test"
server:
  base_url: "https://pod.example.com"
`);

        const config = loadConfig(path);
        expect(config.instapaper.consumer_key).toBe("ck");
        expect(config.translation.api_key).toBe("sk-test");
        expect(config.server.base_url).toBe("https://pod.example.com");
    });

    it("accepts legacy spotify_upload.show_title config", () => {
        const path = writeConfig(`
instapaper:
  consumer_key: "ck"
  consumer_secret: "cs"
  username: "user"
  password: "pass"
translation:
  api_key: "sk-test"
server:
  base_url: "https://pod.example.com"
spotify_upload:
  enabled: true
  cli_path: "save-to-spotify"
  show_id: "spotify:show:abc"
  new_show: "Instapod"
  show_title: "Instapod"
  language: "sv"
  wait_for_ready: false
`);

        const config = loadConfig(path);
        expect(config.spotify_upload?.new_show).toBe("Instapod");
        expect(config.spotify_upload).toHaveProperty("show_title", "Instapod");
    });

    it("applies default values", () => {
        const path = writeConfig(`
instapaper:
  consumer_key: "ck"
  consumer_secret: "cs"
  username: "user"
  password: "pass"
translation:
  api_key: "sk-test"
server:
  base_url: "https://pod.example.com"
`);

        const config = loadConfig(path);
        expect(config.tts.voice).toBe("sv-SE-SofieNeural");
        expect(config.server.port).toBe(8080);
        expect(config.schedule.cron).toBe("*/30 * * * *");
        expect(config.schedule.max_articles_per_run).toBe(10);
        expect(config.translation.model).toBe("gpt-4o-mini");
        expect(config.translation.title_prompt).toContain("{{target_language}}");
        expect(config.translation.text_prompt).toContain("{{target_language}}");
        expect(config.spotify_upload).toMatchObject({
            enabled: false, cli_path: "save-to-spotify", language: "sv",
            wait_for_ready: false, auto_delete_oldest: false, episode_limit: 60,
        });
        expect(config.feed_access.enabled).toBe(false);
        expect(config.feed_access.token).toBe("");
    });

    it("round-trips the per-run limit and rejects invalid limits even in draft mode", () => {
        const path = writeConfig("schedule:\n  max_articles_per_run: 1");
        const options = { mode: "draft" } as const;
        const config = loadConfig(path, options);
        expect(config.schedule.max_articles_per_run).toBe(1);
        config.schedule.max_articles_per_run = 500;
        saveConfig(config, path, options);
        expect(loadConfig(path, options).schedule.max_articles_per_run).toBe(500);
        for (const invalid of ["0", "-1", "501", "1.5", "null", "'10'", "false"]) {
            writeFileSync(path, "schedule:\n  max_articles_per_run: " + invalid);
            expect(() => loadConfig(path, options)).toThrow("schedule.max_articles_per_run");
        }
    });

    it("accepts the Free limit and requires an explicit boolean for automatic deletion", () => {
        const path = writeConfig("spotify_upload:\n  episode_limit: 30\n  auto_delete_oldest: true");
        const config = loadConfig(path, { mode: "draft" });
        expect(config.spotify_upload).toMatchObject({ episode_limit: 30, auto_delete_oldest: true });
        for (const invalid of ["episode_limit: 0", "episode_limit: 31", "auto_delete_oldest: 'false'"]) {
            writeFileSync(path, "spotify_upload:\n  " + invalid);
            expect(() => loadConfig(path, { mode: "draft" })).toThrow("spotify_upload.");
        }
    });

    it("throws on missing required fields", () => {
        const path = writeConfig(`
instapaper:
  consumer_key: "ck"
`);

        expect(() => loadConfig(path)).toThrow("Missing required config fields");
    });

    it("treats an empty config file as env + defaults", () => {
        const path = writeConfig("");

        expect(() => loadConfig(path)).toThrow("Missing required config fields");
    });

    it("loads missing first-run config in draft mode", () => {
        const path = writeConfig("");

        const config = loadConfig(path, { mode: "draft" });
        expect(config.instapaper.consumer_key).toBe("");
        expect(config.translation.api_key).toBe("");
        expect(config.server.base_url).toBe("");
        expect(config.feed.title).toBe("Instapod");

        expect(() => validateConfig(config, { mode: "runnable" })).toThrow(
            "Missing required config fields"
        );
    });

    it("throws when the top-level YAML value is not an object", () => {
        const path = writeConfig(`
- not
- an
- object
`);

        expect(() => loadConfig(path)).toThrow("must contain a YAML object");
    });

    it("throws when typed config fields have invalid values", () => {
        const path = writeConfig(`
instapaper:
  consumer_key: "ck"
  consumer_secret: "cs"
  username: "user"
  password: "pass"
unexpected: true
filters:
  tags: "pod"
translation:
  api_base: "not-a-url"
  api_key: "sk-test"
  extra: "nope"
server:
  port: 70000
  base_url: "https://pod.example.com"
schedule:
  cron: "not a cron"
`);

        expect(() => loadConfig(path)).toThrow("unexpected is not a supported config key");
        expect(() => loadConfig(path)).toThrow("translation.extra is not a supported config key");
        expect(() => loadConfig(path)).toThrow("filters.tags must be an array of strings");
        expect(() => loadConfig(path)).toThrow("translation.api_base must be an http(s) URL");
        expect(() => loadConfig(path)).toThrow("server.port must be an integer between 1 and 65535");
        expect(() => loadConfig(path)).toThrow("schedule.cron must be a valid cron expression");
    });

    it("requires a valid token when feed access protection is enabled", () => {
        const missingTokenPath = writeConfig(`
instapaper:
  consumer_key: "ck"
  consumer_secret: "cs"
  username: "user"
  password: "pass"
translation:
  api_key: "sk-test"
server:
  base_url: "https://pod.example.com"
feed_access:
  enabled: true
  token: ""
`);

        expect(() => loadConfig(missingTokenPath)).toThrow(
            "feed_access.token is required when feed access protection is enabled"
        );

        const invalidTokenPath = writeConfig(`
instapaper:
  consumer_key: "ck"
  consumer_secret: "cs"
  username: "user"
  password: "pass"
translation:
  api_key: "sk-test"
server:
  base_url: "https://pod.example.com"
feed_access:
  enabled: true
  token: "not valid!"
`);

        expect(() => loadConfig(invalidTokenPath)).toThrow(
            "feed_access.token must be 16-128 URL-safe characters"
        );
    });

    it("loads feed access env overrides", () => {
        const oldEnabled = process.env.FEED_ACCESS_ENABLED;
        const oldToken = process.env.FEED_ACCESS_TOKEN;
        process.env.FEED_ACCESS_ENABLED = "true";
        process.env.FEED_ACCESS_TOKEN = "abc1234567890_xyz";

        try {
            const path = writeConfig(`
instapaper:
  consumer_key: "ck"
  consumer_secret: "cs"
  username: "user"
  password: "pass"
translation:
  api_key: "sk-test"
server:
  base_url: "https://pod.example.com"
`);

            const config = loadConfig(path);
            expect(config.feed_access).toEqual({
                enabled: true,
                token: "abc1234567890_xyz",
            });
        } finally {
            if (oldEnabled === undefined) delete process.env.FEED_ACCESS_ENABLED;
            else process.env.FEED_ACCESS_ENABLED = oldEnabled;
            if (oldToken === undefined) delete process.env.FEED_ACCESS_TOKEN;
            else process.env.FEED_ACCESS_TOKEN = oldToken;
        }
    });
});
