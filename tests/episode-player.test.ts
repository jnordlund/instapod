import { readFileSync } from "node:fs";
import { Script } from "node:vm";
import { describe, expect, it, vi } from "vitest";

const asset = (file: string) => readFileSync(new URL("../src/admin-ui/" + file, import.meta.url), "utf8");
const js = asset("admin.js");

function player() {
    const listeners = new Map<string, () => void>();
    const events = {
        addEventListener(type: string, handler: () => void) { listeners.set(type, handler); },
    };
    const audio = {
        ...events, paused: true, duration: 300, currentTime: 0, src: "",
        play: vi.fn(async () => { audio.paused = false; listeners.get("play")!(); }),
        pause() { this.paused = true; listeners.get("pause")!(); },
        load: vi.fn(() => { audio.paused = true; }),
        removeAttribute: vi.fn(),
    };
    const title = { textContent: "" };
    const button = () => ({
        firstElementChild: { innerHTML: "" }, setAttribute: vi.fn(), dataset: { episodeId: "a" },
        querySelector: () => null, title: "",
    });
    const rowButton = button();
    const rowTitle = { textContent: "The night train" };
    const row = {
        hidden: false,
        querySelector: (selector: string) => selector === ".episode-play" ? rowButton : rowTitle,
    };
    const filteredPlayback = { ...button(), querySelector: () => title };
    const episodeSeek = { ...events, setAttribute: vi.fn(), value: 0 };
    const episodePlayer = { hidden: true, querySelector: () => ({ textContent: "" }) };
    const tab = { focus: vi.fn() };
    const document = { getElementById: () => row, querySelector: () => tab, activeElement: { closest: () => episodePlayer, matches: () => true } };
    const code = js.slice(js.indexOf("function syncPlayButton"), js.indexOf("async function reviewSpotifyDeletion"));
    const ui = new Script("let playingEpisodeId = null; " + code + "({ playEpisode, syncEpisodePlayer, stopEpisodePlayback })")
        .runInNewContext({
            document, filteredPlayback, episodeAudio: audio, episodePlayer, episodeSeek, episodeAudioError: {},
            formatDuration: String, episodeIcon: String,
        });
    return { ui, audio, row, rowButton, episodePlayer, filteredPlayback, rowTitle, episodeSeek, listeners, tab };
}

describe("persistent episode playback", () => {
    it("keeps a single player outside every tab panel", () => {
        const html = asset("index.html");
        expect(html.match(/id="episodeAudio"/g)).toHaveLength(1);
        expect(html.match(/id="episodePlayer"/g)).toHaveLength(1);
        expect(html.indexOf('id="episodePlayer"')).toBeLessThan(html.indexOf('id="adminTabs"'));
    });

    it("keeps the filtered episode playable and updates its title without restarting the audio", () => {
        const { ui, audio, row, rowButton, episodePlayer, filteredPlayback, rowTitle, episodeSeek, listeners } = player();
        ui.playEpisode(rowButton);
        row.hidden = true;
        rowTitle.textContent = "The morning train";
        audio.currentTime = 75;
        ui.syncEpisodePlayer();
        expect(audio.src).toBe("/api/episodes/a/audio");
        expect(episodePlayer.hidden).toBe(false);
        expect(filteredPlayback.title).toBe("Pause episode · The morning train");
        expect(episodeSeek.value).toBe(75);
        expect(audio.play).toHaveBeenCalledOnce();
        episodeSeek.value = 140;
        listeners.get("input")!();
        expect(audio.currentTime).toBe(140);
        ui.playEpisode(filteredPlayback);
        expect(audio.paused).toBe(true);
        expect(rowButton.title).toBe("Play episode");
        expect(filteredPlayback.title).toBe("Play episode · The morning train");
    });

    it("returns focus to the active tab and resets the row when stopped from the player", () => {
        const { ui, rowButton, audio, episodePlayer, tab } = player();
        ui.playEpisode(rowButton);
        ui.stopEpisodePlayback();
        expect(tab.focus).toHaveBeenCalledWith({ preventScroll: false });
        expect(episodePlayer.hidden).toBe(true);
        expect(rowButton.title).toBe("Play episode");
        expect(audio.removeAttribute).toHaveBeenCalledWith("src");
        expect(audio.load).toHaveBeenCalledOnce();
    });
});
