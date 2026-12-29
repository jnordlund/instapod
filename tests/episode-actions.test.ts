import { readFileSync } from "node:fs";
import { Script } from "node:vm";
import { describe, expect, it, vi } from "vitest";

const js = readFileSync(new URL("../src/admin-ui/admin.js", import.meta.url), "utf8");

function controls() {
    const play = { focus: vi.fn() };
    const more = { focus: vi.fn() };
    const action = { focus: vi.fn(), closest: () => null, disabled: false };
    const row = {
        id: "episode-a%2Fb", hidden: false,
        querySelector: (selector: string) => {
            if (selector === "BUTTON.episode-status") return action;
            if (selector === ".episode-more") return more;
            return null;
        },
    };
    const visible = [row, { id: "episode-b", hidden: false, querySelector: () => play }];
    const episodeList = { querySelectorAll: () => visible };
    const episodeSearch = { focus: vi.fn() };
    const document = {
        activeElement: {
            closest: (selector: string) => selector === ".episode-panel" ? null : row,
            tagName: "BUTTON", classList: ["episode-status", "episode-review"],
        },
        getElementById: (id: string) => visible.find(item => item.id === id),
    };
    const code = js.slice(js.indexOf("function captureEpisodeFocus"), js.indexOf("function setEpisodePending"));
    const ui = new Script(code + "({ captureEpisodeFocus, restoreEpisodeFocus })")
        .runInNewContext({ document, episodeList, episodeSearch });
    return { ui, visible, play, more, action, episodeSearch };
}

describe("episode actions", () => {
    it("keeps playback and Spotify outside the disclosure and deletion behind confirmation", () => {
        const template = js.slice(js.indexOf("function renderEpisode(ep)"), js.indexOf("function closeEpisodePanel"));
        expect(template).toMatch(/episode-play[\s\S]+renderSpotifyStatus[\s\S]+episode-more/);
        expect(template).toContain('aria-controls="actions-${id}"');
        expect(template).toMatch(/id="actions-\$\{id\}"[^>]+hidden>[\s\S]+Edit title[\s\S]+Change narration voice[\s\S]+Delete episode/);
        expect(template).toMatch(/id="delete-\$\{id\}" hidden>[\s\S]+scheduleEpisodeDelete/);
    });

    it("restores the same Spotify action after a reordered refresh, with a fallback if it is unavailable", () => {
        const { ui, visible, action, more } = controls();
        const focus = ui.captureEpisodeFocus();
        visible.reverse();
        ui.restoreEpisodeFocus(focus);
        expect(action.focus).toHaveBeenCalledOnce();
        action.disabled = true;
        ui.restoreEpisodeFocus(focus);
        expect(more.focus).toHaveBeenCalledOnce();
    });

    it("uses the nearest visible episode after removal, then search if the list empties", () => {
        const { ui, visible, play, episodeSearch } = controls();
        const focus = ui.captureEpisodeFocus();
        visible.shift();
        ui.restoreEpisodeFocus(focus);
        expect(play.focus).toHaveBeenCalledOnce();
        visible.pop();
        ui.restoreEpisodeFocus(focus);
        expect(episodeSearch.focus).toHaveBeenCalledOnce();
    });
});
