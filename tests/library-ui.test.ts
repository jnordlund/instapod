import { readFileSync } from "node:fs";
import { Script } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { TTS_VOICE_SUGGESTIONS } from "../src/tts-catalog.js";
import { DEFAULT_OPENAI_TTS } from "../src/tts-config.js";

const js = readFileSync(new URL("../src/admin-ui/admin.js", import.meta.url), "utf8");
const html = readFileSync(new URL("../src/admin-ui/index.html", import.meta.url), "utf8");
const episode = {
    bookmarkId: "a", title: "Åland by sea", source: "Daily News", voice: "alloy",
    duration: 50, pubDate: "2026-03-10T00:00:00Z", filename: "a.mp3",
};

// Run the actual admin handlers without starting the page's network requests and timers.
function library() {
    const fetch = vi.fn();
    const writeText = vi.fn();
    const field = () => ({
        value: "", innerHTML: "", textContent: "", disabled: false, hidden: false, dataset: {},
        open: false, checked: false, select: vi.fn(), setAttribute: vi.fn(),
        selectedOptions: [{ textContent: "" }], listeners: new Map<string, () => void>(),
        addEventListener(type: string, handler: () => void) { this.listeners.set(type, handler); },
        querySelector: () => null, querySelectorAll: () => [] as unknown[],
        focus: vi.fn(), showModal: vi.fn(), close: vi.fn(), replaceChildren: vi.fn(),
        contains: () => false, after: vi.fn(), removeAttribute: vi.fn(), load: vi.fn(),
    });
    const fields = new Map<string, ReturnType<typeof field>>();
    function getElementById(id: string) {
        if (!fields.has(id)) fields.set(id, field());
        return fields.get(id)!;
    }
    const document = {
        getElementById, addEventListener() {},
        createElement: () => ({
            textContent: "",
            get innerHTML() { return this.textContent.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;"); },
        }),
    };
    const ui = new Script(js.split("// ── Init ──")[0] + `
        episodesById.set(episode.bookmarkId, episode);
        ({
            emptyLibraryMessage, matchesEpisode, sortedEpisodes, episodeSource, renderEpisode, loadEpisodes,
            copyFeedUrl, openSubscription, updateFeedAccessPreview, clearEpisodeFilters, showEpisodeOptions, resetEpisodeOptions,
            snapshot(config, feedUrl) {
                currentConfig = config;
                onboardingStatus = { feedUrl };
                syncFeedActions();
                syncSpotifyFilter();
            },
            markPlaying() { playingEpisodeId = episode.bookmarkId; },
            open(tts) {
                currentConfig = { tts };
                openRegeneration({ dataset: { episodeId: episode.bookmarkId } });
            },
            submit: () => regenerateEpisode({ preventDefault() {} })
        })
    `).runInNewContext({
        navigator: { clipboard: { writeText } }, setTimeout: vi.fn(),
        document, fetch, URL, episode: { ...episode }, ADMIN_DEFAULTS: { DEFAULT_OPENAI_TTS, TTS_VOICE_SUGGESTIONS },
    });
    getElementById("regenerateDialog").querySelectorAll = () => [getElementById("regenerateVoice"), getElementById("regenerateSubmit")];
    const dialog = getElementById("subscribeDialog");
    dialog.showModal.mockImplementation(() => { dialog.open = true; });
    dialog.close.mockImplementation(() => { dialog.open = false; dialog.listeners.get("close")!(); });
    return { ui, fetch, writeText, get: getElementById };
}

describe("feed subscription", () => {
    const base = "https://pod.example.org/listen";
    const token = "demo-only-feed-token";
    const url = base + "/" + token + "/feed";
    const config = { server: { base_url: base + "/" }, feed_access: { enabled: true, token } };

    it("explains where to paste the feed and resets app guidance when dismissed", () => {
        const { ui, get, writeText } = library();
        const dialog = get("subscribeDialog");
        const guide = { open: true };
        dialog.querySelectorAll = () => [guide];
        ui.snapshot(config, url);
        ui.openSubscription();
        const help = html.split('id="subscribeDialog"')[1].split('</dialog>')[0];
        expect(help).toContain("Follow a Show by URL");
        expect(help).toContain("Search</strong> in Podcasts or Discover");
        expect(help).toContain("Pocket Casts sends the link to its servers");
        expect(help).not.toContain("href=");
        dialog.close();
        expect(guide.open).toBe(false);
        expect(writeText).not.toHaveBeenCalled();
    });

    it("copies the saved feed from Episodes while Configuration has a different draft", async () => {
        const { ui, get, writeText } = library();
        ui.snapshot(config, url);
        get("cfg-server-base_url").value = base;
        get("cfg-feed-access-enabled").checked = true;
        get("cfg-feed-access-token").value = "unsaved-token-1234";
        ui.updateFeedAccessPreview();
        expect(get("copyPreviewFeed").disabled).toBe(true);
        await ui.copyFeedUrl();
        expect(writeText).not.toHaveBeenCalled();

        ui.openSubscription();
        expect(get("feedAccessNotice").textContent).toContain("Keep this link private");
        await ui.copyFeedUrl();
        expect(writeText).toHaveBeenCalledWith(url);
        expect(get("feedCopyStatus").textContent).toContain("copied");
        expect(get("manualFeedUrl").value).toBe("");
        get("subscribeDialog").close();
        get("cfg-feed-access-token").value = token;
        ui.updateFeedAccessPreview();
        expect(get("copyPreviewFeed").disabled).toBe(false);
        await ui.copyFeedUrl();
        expect(writeText).toHaveBeenCalledTimes(2);
    });

    it("selects the URL for manual copying on clipboard failure and clears it on close", async () => {
        const { ui, get, writeText } = library();
        ui.snapshot(config, url);
        ui.openSubscription();
        writeText.mockRejectedValueOnce(new Error("Permission denied"));
        await ui.copyFeedUrl();
        expect(get("manualFeedUrl").value).toBe(url);
        expect(get("manualFeedUrl").select).toHaveBeenCalledOnce();
        expect(get("feedCopyStatus").textContent).toContain("manually");
        get("subscribeDialog").close();
        expect(get("manualFeedUrl").value).toBe("");
        expect(get("manualFeed").hidden).toBe(true);
    });

    it("identifies feeds without token protection", async () => {
        const { ui, get, writeText } = library();
        ui.snapshot({ server: { base_url: base } }, base + "/feed");
        ui.openSubscription();
        expect(get("feedAccessNotice").textContent).toContain("protection is off");
        await ui.copyFeedUrl();
        expect(writeText).toHaveBeenCalledWith(base + "/feed");
    });

    it("rejects incomplete, stale or invalid feed URLs", async () => {
        const { ui, get, writeText } = library();
        for (const [settings, feedUrl] of [
            [config, null], [config, base + "/feed"],
            [{ ...config, feed_access: { enabled: true, token: "short" } }, base + "/short/feed"],
            ...["javascript:alert(1)", "https://me:password@host", "https://host?q=1", "https://"].map(
                base_url => [{ server: { base_url } }, base_url + "/feed"]
            ),
        ]) {
            ui.snapshot(settings, feedUrl);
            expect(get("subscribeFeed").hidden).toBe(true);
            ui.openSubscription();
            await ui.copyFeedUrl();
        }
        expect(get("subscribeDialog").showModal).not.toHaveBeenCalled();
        expect(writeText).not.toHaveBeenCalled();
    });
});

describe("episode library", () => {
    it("shows Spotify filtering only for enabled uploads, historical statuses or an active filter", async () => {
        const { ui, fetch, get } = library();
        fetch.mockResolvedValueOnce(Response.json([episode]));
        await ui.loadEpisodes();
        expect(get("episodeSpotifyControl").hidden).toBe(true);
        ui.snapshot({ spotify_upload: { enabled: true } });
        expect(get("episodeSpotifyControl").hidden).toBe(false);
        ui.snapshot({ spotify_upload: { enabled: false } });
        fetch.mockResolvedValueOnce(Response.json([{ ...episode, spotify: { removedAt: "today" } }]));
        await ui.loadEpisodes();
        expect(get("episodeSpotifyControl").hidden).toBe(false);
        get("episodeSpotifyFilter").value = "removed";
        fetch.mockResolvedValueOnce(Response.json([episode]));
        await ui.loadEpisodes();
        expect(get("episodeSpotifyControl").hidden).toBe(false);
        ui.clearEpisodeFilters();
        expect(get("episodeSpotifyControl").hidden).toBe(true);
    });

    it("keeps a collapsed Spotify filter and sort visible and resets both without losing the search", async () => {
        const { ui, get, fetch } = library();
        const button = get("episodeOptionsBtn");
        ui.showEpisodeOptions(true);
        expect(button.setAttribute).toHaveBeenCalledWith("aria-expanded", "true");
        get("episodeSearch").value = "Daily";
        get("episodeSpotifyFilter").value = "failed";
        get("episodeSpotifyFilter").selectedOptions[0].textContent = "Failed";
        get("episodeSort").value = "longest";
        get("episodeSort").selectedOptions[0].textContent = "Longest first";
        fetch.mockResolvedValueOnce(Response.json([episode]));
        await ui.loadEpisodes();
        ui.showEpisodeOptions();
        expect(button.setAttribute).toHaveBeenLastCalledWith("aria-expanded", "false");
        expect(get("episodeOptions").hidden).toBe(true);
        expect(get("episodeSelection").hidden).toBe(false);
        expect(get("episodeCriteria").textContent).toBe("Spotify · Failed · Longest first");
        expect(get("episode-a").hidden).toBe(true);
        ui.resetEpisodeOptions();
        expect(get("episodeSelection").hidden).toBe(true);
        expect(get("episodeSearch").value).toBe("Daily");
        expect(get("episodeSort").value).toBe("newest");
        expect(get("episode-a").hidden).toBe(false);
        expect(button.focus).toHaveBeenCalledOnce();
    });

    it("keeps the query and Spotify filter through polling, searching both titles and sources", async () => {
        const { ui, fetch, get } = library();
        get("episodeSearch").value = "  åLAND  ";
        get("episodeSpotifyFilter").value = "uploaded";
        const uploaded = { ...episode, spotify: { episodeUri: "spotify:episode:1" } };
        fetch.mockResolvedValueOnce(Response.json([uploaded, { ...episode, bookmarkId: "b" }]));
        await ui.loadEpisodes();
        expect(get("episode-a").hidden).toBe(false);
        expect(get("episode-b").hidden).toBe(true);
        expect(get("episodeMatches").textContent).toBe("1 of 2");
        get("episodeSearch").value = "NeWs";
        fetch.mockResolvedValueOnce(Response.json([{ ...uploaded, title: "Changed" }]));
        await ui.loadEpisodes();
        expect(get("episode-a").hidden).toBe(false);
        fetch.mockResolvedValueOnce(Response.json([episode]));
        await ui.loadEpisodes();
        expect(get("episodeNoMatches").hidden).toBe(false);
    });

    it("uses the displayed Spotify status, including pending jobs and unverified uploads", () => {
        const { ui } = library();
        const states = {
            none: {}, uploaded: { spotify: { episodeId: "ok" } },
            active: { spotifyRetry: { status: "running" }, spotify: { error: "retrying" } },
            review: { spotify: { awaitingApproval: true, error: "capacity" } },
            failed: { spotify: { error: "error" } },
            unverified: { spotify: { error: "error", episodeId: "id" } },
            removed: { spotify: { removedAt: "today", episodeUri: "previous" } },
        };
        for (const [status, state] of Object.entries(states)) {
            expect(html).toContain(`value="${status}"`);
            expect(Object.keys(states).filter(filter => ui.matchesEpisode(state, "", filter))).toEqual([status]);
        }
    });

    it("filters only open Spotify errors and keeps reviewed errors available with the correct retry action", () => {
        const { ui } = library();
        const failed = { ...episode, spotify: { error: "<private>" }, spotifyReviewId: "attempt" };
        const known = { ...failed, spotify: { ...failed.spotify, episodeUri: "spotify:episode:test" } };
        const handled = { ...known, spotifyReviewId: undefined, spotify: { ...known.spotify, errorHandledAt: episode.pubDate } };
        expect([episode, failed, known, handled].filter(ep => ui.matchesEpisode(ep, "", "errors"))).toEqual([failed, known]);
        expect(ui.matchesEpisode(handled, "", "handled")).toBe(true);
        expect(ui.renderEpisode(failed)).toContain("Spotify · Failed");
        expect(ui.renderEpisode(failed)).toContain("No Spotify ID saved");
        expect(ui.renderEpisode(failed)).toContain("Retry upload");
        expect(ui.renderEpisode(known)).toContain("Mark as handled");
        expect(ui.renderEpisode(known)).toContain("Spotify ID saved");
        expect(ui.renderEpisode(known)).not.toContain("Retry upload");
        expect(ui.renderEpisode(handled)).toContain("Retry status check");
        expect(ui.renderEpisode(handled)).toContain("&lt;private&gt;");
        expect(ui.renderEpisode(handled)).not.toContain("Mark as handled");
    });

    it("sorts dates and numeric durations in both directions without mutating the input", () => {
        const { ui } = library();
        const recent = { ...episode, duration: 9, pubDate: "2026-03-12T00:00:00Z" };
        const middle = { ...episode, duration: 120, pubDate: "2026-03-11T00:00:00Z" };
        const items = Object.freeze([episode, recent, middle]);
        expect(ui.sortedEpisodes(items, "newest")).toEqual([recent, middle, episode]);
        expect(ui.sortedEpisodes(items, "oldest")).toEqual([episode, middle, recent]);
        expect(ui.sortedEpisodes(items, "longest")).toEqual([middle, episode, recent]);
        expect(ui.sortedEpisodes(items, "shortest")).toEqual([recent, episode, middle]);
    });

    it("only links safe HTTP(S) originals, keeping source text and URL data separate from markup", () => {
        const { ui } = library();
        for (const originalUrl of [undefined, "/relative", "bad", "javascript:alert(1)", "data:text/html,test", "https://a:b@host/"]) {
            const result = ui.episodeSource({ source: "<news>", originalUrl });
            expect(result).toContain("&lt;news&gt;");
            expect(result).not.toContain("<a ");
        }
        for (const scheme of ["http", "https"]) {
            const result = ui.episodeSource({ originalUrl: `${scheme}://example.org/?q="&v=1` });
            expect(result).toContain(`href="${scheme}://example.org/?q=%22&amp;v=1"`);
            expect(result).toContain('rel="noopener noreferrer"');
            expect(result).toContain("Original article");
        }
    });

    it("suggests voices for the saved provider and API mode, and requires a different voice", async () => {
        const { ui, fetch, get } = library();
        ui.open({ provider: "edge-tts", voice: "en-US-TestNeural" });
        const options = get("episodeVoiceSuggestions").replaceChildren;
        expect(options).toHaveBeenCalledWith(
            expect.objectContaining({ value: "en-US-TestNeural" }),
            expect.objectContaining({ value: "sv-SE-SofieNeural" }),
            expect.objectContaining({ value: "sv-SE-MattiasNeural" }),
        );
        ui.open({ provider: "openai", openai: { api_mode: "speech", model: "tts-1-hd" } });
        expect(options.mock.lastCall?.map(option => option.value)).toEqual(TTS_VOICE_SUGGESTIONS["tts-1"].filter(v => v !== episode.voice));
        expect(html).toMatch(/may charge[\s\S]*Spotify stays unchanged/);
        for (const voice of ["   ", " alloy "]) {
            get("regenerateVoice").value = voice;
            await ui.submit();
            expect(get("regenerateError").textContent).toMatch(/different/);
        }
        expect(fetch).not.toHaveBeenCalled();
    });

    it("submits only the voice, preserves errors for retry and blocks duplicate requests", async () => {
        const { ui, fetch, get } = library();
        ui.open({ provider: "openai" });
        get("regenerateVoice").value = "  custom-voice  ";
        fetch.mockResolvedValueOnce(Response.json({ error: "Unavailable" }, { status: 409 }));
        await ui.submit();
        expect(get("regenerateError").textContent).toBe("Unavailable");
        expect(get("regenerateSubmit").disabled).toBe(false);
        expect(get("regenerateDialog").close).not.toHaveBeenCalled();
        fetch.mockResolvedValueOnce(new Response(null, { status: 202 }))
            .mockResolvedValueOnce(Response.json([{ ...episode, regeneration: { status: "queued", voice: "custom-voice" } }]));
        const request = ui.submit();
        expect(get("regenerateSubmit").disabled).toBe(true);
        await ui.submit();
        await request;
        expect(fetch).toHaveBeenCalledTimes(3);
        expect(fetch).toHaveBeenNthCalledWith(2, "/api/episodes/a/regenerate", {
            credentials: "include", method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ voice: "custom-voice" }),
        });
        expect(get("regenerateDialog").close).toHaveBeenCalledOnce();
        expect(get("episodeList").innerHTML).toContain("Regeneration queued");
    });

    it("prevents conflicting actions during Spotify and narration jobs, allowing retries after failure", () => {
        const { ui } = library();
        for (const state of [{ spotifyRetry: { status: "queued" } }, { regeneration: { status: "running", voice: "ash" } }]) {
            const row = ui.renderEpisode({ ...episode, spotify: { error: "retry" }, ...state });
            for (const button of ["episode-voice", "episode-edit-btn", "episode-delete"]) {
                expect(row).toMatch(new RegExp(`class="${button}"[^>]*disabled`));
            }
            if (state.spotifyRetry) expect(row).not.toContain('class="episode-retry"');
            else expect(row).toMatch(/class="episode-retry"[^>]*disabled/);
        }
        const failed = ui.renderEpisode({ ...episode, regeneration: { status: "failed", voice: "ash", error: "<error>" } });
        expect(failed).toContain("&lt;error&gt;");
        expect(failed).not.toMatch(/class="episode-voice"[^>]*disabled/);
    });

    it("discards a stale audio source after polling discovers a new narration file", async () => {
        const { ui, fetch, get } = library();
        ui.markPlaying();
        fetch.mockResolvedValueOnce(Response.json([{
            ...episode, filename: "new.mp3", voice: "ash", regeneration: { status: "completed", voice: "ash" },
        }]));
        await ui.loadEpisodes();
        expect(get("episodeAudio").removeAttribute).toHaveBeenCalledWith("src");
        expect(get("episodeAudio").load).toHaveBeenCalledOnce();
        expect(get("episodePlayer").hidden).toBe(true);
        expect(get("episodeList").innerHTML).toContain("Audio updated · ash");
    });
});

describe("episode refresh feedback", () => {
    it("replaces initial loading with failure and clears the warning even on unchanged data", async () => {
        const { ui, get, fetch } = library();
        fetch.mockResolvedValueOnce(new Response("", { status: 503 }));
        await ui.loadEpisodes();
        expect(get("episodeList").replaceChildren).toHaveBeenCalledOnce();
        expect(get("refreshMessage").textContent).toContain("could not be loaded");
        fetch.mockResolvedValueOnce(Response.json([episode]));
        await ui.loadEpisodes();
        const rows = get("episodeList").innerHTML;
        expect(rows).toContain(episode.title);
        fetch.mockRejectedValueOnce(new Error("offline"));
        await ui.loadEpisodes();
        expect(get("refreshMessage").textContent).toContain("Last updated");
        expect(get("episodeList").innerHTML).toBe(rows);
        fetch.mockResolvedValueOnce(Response.json([episode]));
        await ui.loadEpisodes();
        expect(get("refreshWarning").hidden).toBe(true);
    });

    it("ignores an older failure after a successful retry", async () => {
        const { ui, fetch, get } = library();
        let fail!: (reason: Error) => void;
        const slow = new Promise<Response>((_, reject) => { fail = reject; });
        fetch.mockReturnValueOnce(slow).mockResolvedValueOnce(Response.json([]));
        const first = ui.loadEpisodes();
        await ui.loadEpisodes();
        fail(new Error("timeout"));
        await first;
        expect(get("refreshMessage").textContent).toBe("");
    });

    it("uses saved tags as text and explains when no tag is required", async () => {
        const { ui, get, fetch } = library();
        ui.snapshot({ filters: { tags: ["listen", "<weekend>"] } });
        fetch.mockResolvedValueOnce(Response.json([]));
        await ui.loadEpisodes();
        expect(get("episodeList").innerHTML).toContain("“listen” or “&lt;weekend&gt;”");
        ui.snapshot({ filters: { tags: [] } });
        expect(ui.emptyLibraryMessage()).toContain("regardless of tag");
    });
});
