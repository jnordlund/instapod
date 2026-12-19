import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../src/types.js";
import {
    cancelSpotifyHeadlessAuth,
    checkSpotifyEpisodeStatus,
    deleteSpotifyEpisode,
    listSpotifyEpisodes,
    resolveSpotifyShowId,
    getSpotifyStatus,
    installSaveToSpotify,
    startSpotifyHeadlessAuth,
    updateSaveToSpotify,
    uploadEpisodeToSpotify,
} from "../src/spotify.js";

const { spawnMock } = vi.hoisted(() => ({
    spawnMock: vi.fn(),
}));

vi.mock("node:child_process", () => ({
    spawn: spawnMock,
}));

class FakeChildProcess extends EventEmitter {
    stdout = new EventEmitter();
    stderr = new EventEmitter();
    stdin = {
        write: vi.fn(),
        end: vi.fn(),
    };
    kill = vi.fn();
}

const BASE_CONFIG: AppConfig = {
    instapaper: {
        consumer_key: "",
        consumer_secret: "",
        username: "",
        password: "",
    },
    filters: { tags: [] },
    translation: {
        api_base: "",
        api_key: "",
        model: "",
        target_language: "svenska",
        skip_if_same: true,
        title_prompt: "",
        text_prompt: "",
    },
    tts: { voice: "sv-SE-SofieNeural", rate: "+0%", pitch: "+0Hz" },
    spotify_upload: {
        enabled: true,
        cli_path: "save-to-spotify",
        language: "sv",
        wait_for_ready: false,
    },
    schedule: { cron: "*/30 * * * *" },
    server: { port: 8080, base_url: "https://pod.example.com" },
    feed: {
        title: "Test Feed",
        description: "A test feed",
        language: "sv",
        author: "Tester",
    },
    feed_access: { enabled: false, token: "" },
    data_dir: "/tmp/instapod-test",
};

afterEach(() => {
    cancelSpotifyHeadlessAuth();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    spawnMock.mockReset();
});

describe("spotify integration helpers", () => {
    function respond(output: unknown, code = 0) {
        spawnMock.mockImplementationOnce(() => {
            const child = new FakeChildProcess();
            queueMicrotask(() => {
                child.stdout.emit("data", typeof output === "string" ? output : JSON.stringify(output));
                child.emit("close", code);
            });
            return child;
        });
    }

    it("pins the CLI's most recent show and verifies deletion of a specific episode", async () => {
        respond({ shows: [{ show_uri: "spotify:show:one" }, { show_uri: "spotify:show:two" }] });
        expect(await resolveSpotifyShowId(BASE_CONFIG)).toBe("two");
        respond({ episodes: [{ episode_uri: "spotify:episode:abc", title: "News", created_at: "2026-01-01" }] });
        expect(await listSpotifyEpisodes(BASE_CONFIG, "two")).toEqual([{ id: "abc", title: "News", createdAt: "2026-01-01" }]);
        respond({ status: "deleted", episode_id: "abc" });
        await deleteSpotifyEpisode(BASE_CONFIG, "abc");
        expect(spawnMock.mock.calls.map(call => call[1])).toEqual([
            ["--json", "shows"], ["--json", "episodes", "--show-id", "two"], ["--json", "episodes", "delete", "abc"],
        ]);
    });

    it("does not resolve the default show for a new show or an explicit URI", async () => {
        const spotify = { ...BASE_CONFIG.spotify_upload!, new_show: "Daily" };
        expect(await resolveSpotifyShowId({ ...BASE_CONFIG, spotify_upload: spotify })).toBeUndefined();
        expect(await resolveSpotifyShowId({ ...BASE_CONFIG, spotify_upload: { ...spotify, show_id: "spotify:show:one" } })).toBe("one");
        expect(spawnMock).not.toHaveBeenCalled();
    });

    it("rejects malformed episode lists and ambiguous delete results", async () => {
        for (const response of [{}, { episodes: [{}] }, { episodes: Array(2).fill({ episode_uri: "spotify:episode:one" }) }]) {
            respond(response);
            await expect(listSpotifyEpisodes(BASE_CONFIG, "two")).rejects.toThrow();
        }
        respond({ status: "deleted", episode_id: "other" });
        await expect(deleteSpotifyEpisode(BASE_CONFIG, "abc")).rejects.toThrow("did not confirm");
    });

    it("retains uploaded episode IDs when readiness checks fail", async () => {
        for (const [output, code] of [[JSON.stringify({ episode_id: "known-id", episode_uri: "spotify:episode:known-id" }), 0], ["", 1]] as const) {
            spawnMock.mockImplementationOnce(() => {
                const child = new FakeChildProcess();
                queueMicrotask(() => {
                    child.stdout.emit("data", output);
                    child.stderr.emit("data", code ? "Status timeout" : "");
                    child.emit("close", code);
                });
                return child as never;
            });
        }
        const state = await uploadEpisodeToSpotify({ ...BASE_CONFIG, spotify_upload: { ...BASE_CONFIG.spotify_upload!, wait_for_ready: true } }, {
            filePath: "/tmp/audio.mp3", title: "Example", source: "example.com",
        });
        expect(state.episodeId).toBe("known-id");
        expect(state.uploadedAt).toBeTruthy();
        expect(state.error).toContain("Status timeout");
        expect(state.readyStatus).toBe("unknown");
    });

    it("rechecks readiness without uploading and clears the previous error", async () => {
        spawnMock.mockImplementationOnce(() => {
            const child = new FakeChildProcess();
            queueMicrotask(() => {
                child.stdout.emit("data", '{"status":"ready"}');
                child.emit("close", 0);
            });
            return child as never;
        });
        const state = await checkSpotifyEpisodeStatus(BASE_CONFIG, { episodeUri: "spotify:episode:known", uploadedAt: "original-date", error: "Old error" });
        expect(spawnMock).toHaveBeenCalledTimes(1);
        expect(spawnMock).toHaveBeenCalledWith("save-to-spotify", ["--json", "episodes", "status", "spotify:episode:known", "--wait"], expect.any(Object));
        expect(state).toEqual({ episodeUri: "spotify:episode:known", uploadedAt: "original-date", readyStatus: "ready" });
    });

    it("parses JSON status output that is surrounded by extra text", async () => {
        respond("1.2.3\n");
        respond('prefix {"authenticated":true,"token_valid":true} suffix\n');
        respond({ latest_version: "1.2.3", update_available: false });

        const status = await getSpotifyStatus(BASE_CONFIG);
        expect(status.installed).toBe(true);
        expect(status.authenticated).toBe(true);
        expect(status.version).toBe("1.2.3");
        expect(status.latestVersion).toBe("1.2.3");
        expect(status.updateAvailable).toBe(false);
    });

    it("checks for updates through the CLI without installing, even when signed out", async () => {
        respond("save-to-spotify v0.2.9 (abc123)\n");
        respond({ authenticated: false });
        respond({ current_version: "v0.2.9", latest_version: "v0.2.10", update_available: true });

        expect(await getSpotifyStatus(BASE_CONFIG)).toMatchObject({
            authenticated: false, installedVersion: "0.2.9", latestVersion: "0.2.10", updateAvailable: true,
        });
        expect(spawnMock.mock.calls.map(call => call[1])).toEqual([
            ["version"], ["--json", "auth", "status"], ["--json", "update", "--check"],
        ]);
    });

    it("falls back to the latest GitHub release when the CLI cannot check for updates", async () => {
        respond("save-to-spotify v0.2.1-rc.1 (abc123)");
        respond({ authenticated: true });
        respond({ error: "Authentication required" }, 1);
        const fetchRelease = vi.fn().mockResolvedValue(Response.json({ tag_name: "v0.2.1" }));
        vi.stubGlobal("fetch", fetchRelease);

        expect(await getSpotifyStatus(BASE_CONFIG)).toMatchObject({
            installedVersion: "0.2.1-rc.1", latestVersion: "0.2.1", updateAvailable: true,
        });
        expect(fetchRelease).toHaveBeenCalledWith(
            "https://api.github.com/repos/spotify/save-to-spotify/releases/latest",
            expect.objectContaining({ signal: expect.any(AbortSignal) })
        );
    });

    it("only requests a GitHub release before installation on an explicit check", async () => {
        const fetchRelease = vi.fn().mockResolvedValue(Response.json({ tag_name: "v0.2.1" }));
        vi.stubGlobal("fetch", fetchRelease);
        for (let i = 0; i < 4; i++) respond("", 1); // Configured command and data_dir/bin, twice

        expect((await getSpotifyStatus(BASE_CONFIG)).installed).toBe(false);
        expect(fetchRelease).not.toHaveBeenCalled();
        const status = await getSpotifyStatus(BASE_CONFIG, "always");
        expect(status.installed).toBe(false);
        expect(status.latestVersion).toBe("0.2.1");
        expect(status.updateAvailable).toBeUndefined();
        expect(fetchRelease).toHaveBeenCalledTimes(1);
        expect(spawnMock.mock.calls.every(call => call[1].join(" ") === "version")).toBe(true);
    });

    it("skips release checks during authentication polling", async () => {
        respond("save-to-spotify v0.2.1");
        respond({ authenticated: true });

        const status = await getSpotifyStatus(BASE_CONFIG, "never");
        expect(status.authenticated).toBe(true);
        expect(status.latestVersion).toBeUndefined();
        expect(spawnMock.mock.calls.map(call => call[1])).toEqual([["version"], ["--json", "auth", "status"]]);
    });

    it("keeps authentication separate from a failed version check", async () => {
        respond("save-to-spotify v0.2.1 (abc123)");
        respond({ authenticated: true });
        respond({});
        vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("", { status: 403 })));

        const status = await getSpotifyStatus(BASE_CONFIG);
        expect(status.authenticated).toBe(true);
        expect(status.updateCheckError).toContain("403");
        expect(status.latestVersion).toBeUndefined();
        expect(status.updateAvailable).toBeUndefined();
    });

    it.each([
        { tag_name: "dev" },
        { tag_name: "v1.0.0", draft: true },
        { tag_name: "v1.0.0-rc.1", prerelease: true },
    ])("does not offer an update for an invalid or unpublished release %j", async release => {
        respond("save-to-spotify v0.2.1");
        respond({ authenticated: true });
        respond({});
        vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json(release)));

        const status = await getSpotifyStatus(BASE_CONFIG);
        expect(status.updateCheckError).toBeTruthy();
        expect(status.latestVersion).toBeUndefined();
        expect(status.updateAvailable).toBeUndefined();
    });

    it("does not claim a development build is up to date", async () => {
        respond("save-to-spotify dev (abc123)");
        respond({ authenticated: true });
        respond({ latest_version: "0.2.1" });

        const status = await getSpotifyStatus(BASE_CONFIG);
        expect(status.latestVersion).toBe("0.2.1");
        expect(status.updateAvailable).toBeUndefined();
    });

    it("extracts the Spotify auth URL from login command output", async () => {
        spawnMock.mockImplementationOnce(() => {
            const child = new FakeChildProcess();
            queueMicrotask(() => {
                child.stdout.emit(
                    "data",
                    "Open this URL: https://accounts.spotify.com/authorize?client_id=test\n"
                );
            });
            return child as never;
        });

        const result = await startSpotifyHeadlessAuth(BASE_CONFIG);
        expect(result.ok).toBe(true);
        expect(result.authUrl).toBe(
            "https://accounts.spotify.com/authorize?client_id=test"
        );
    });

    it("throws a normalized error when upload command fails", async () => {
        spawnMock.mockImplementationOnce(() => {
            const child = new FakeChildProcess();
            queueMicrotask(() => {
                child.stderr.emit("data", "boom");
                child.emit("close", 1);
            });
            return child as never;
        });

        await expect(
            uploadEpisodeToSpotify(BASE_CONFIG, {
                filePath: "/tmp/audio.mp3",
                title: "Example",
                source: "example.com",
            })
        ).rejects.toThrow("save-to-spotify upload failed: boom");
    });

    it.each([
        ["sv", "", "Artikel från example.com"],
        ["en-US", "", "Article from example.com"],
        ["de", "", "example.com"],
        ["sv", "{{title}} / {{source}}", "Example / example.com"],
    ])("uses the Spotify language %s unless a summary template is provided (%s)", async (language, summary, expected) => {
        respond({ episode_id: "ep_123" });
        await uploadEpisodeToSpotify({
            ...BASE_CONFIG, spotify_upload: { ...BASE_CONFIG.spotify_upload!, language, summary },
        }, { filePath: "/tmp/audio.mp3", title: "Example", source: "example.com" });
        const args = spawnMock.mock.calls[0][1] as string[];
        expect(args[args.indexOf("--summary") + 1]).toBe(expected);
    });

    it("returns upload metadata when upload command succeeds", async () => {
        spawnMock.mockImplementationOnce(() => {
            const child = new FakeChildProcess();
            queueMicrotask(() => {
                child.stdout.emit(
                    "data",
                    '{"episode_id":"ep_123","episode_uri":"spotify:episode:ep_123","show_id":"show_9"}'
                );
                child.emit("close", 0);
            });
            return child as never;
        });

        const state = await uploadEpisodeToSpotify(BASE_CONFIG, {
            filePath: "/tmp/audio.mp3",
            title: "Example",
            source: "example.com",
        });

        expect(state.episodeId).toBe("ep_123");
        expect(state.episodeUri).toBe("spotify:episode:ep_123");
        expect(state.showId).toBe("show_9");
        expect(state.uploadedAt).toBeTruthy();
    });

    it("runs the installer script from the admin install flow", async () => {
        const fetchMock = vi.fn().mockResolvedValue({
            ok: true,
            text: async () => "# installer",
        });
        vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);
        const child = new FakeChildProcess();
        spawnMock.mockImplementationOnce(() => {
            queueMicrotask(() => {
                child.stdout.emit("data", "installed\n");
                child.emit("close", 0);
            });
            return child as never;
        });

        const result = await installSaveToSpotify(BASE_CONFIG);

        expect(result.ok).toBe(false);
        expect(result.error).toContain(
            "Installer completed, but /tmp/instapod-test/bin/save-to-spotify was not created."
        );
        expect(fetchMock).toHaveBeenCalledWith(
            "https://saveto.spotify.com/install.sh",
            expect.any(Object)
        );
        expect(spawnMock).toHaveBeenCalledWith(
            "bash",
            ["-s", "--", "--dir", "/tmp/instapod-test/bin", "--no-skills"],
            expect.any(Object)
        );
        expect(child.stdin.write).toHaveBeenCalledWith("# installer");
    });

    it("updates the installed CLI with the native update command", async () => {
        spawnMock.mockImplementationOnce(() => {
            const child = new FakeChildProcess();
            queueMicrotask(() => {
                child.stdout.emit("data", "updated\n");
                child.emit("close", 0);
            });
            return child as never;
        });

        const result = await updateSaveToSpotify(BASE_CONFIG);

        expect(result.ok).toBe(true);
        expect(result.stdout).toBe("updated\n");
        expect(spawnMock).toHaveBeenCalledWith(
            "save-to-spotify",
            ["update"],
            expect.any(Object)
        );
    });
});
