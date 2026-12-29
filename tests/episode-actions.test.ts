import { readFileSync } from "node:fs";
import { Script } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";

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
        expect(template).toMatch(/class="episode-delete" aria-haspopup="dialog"[\s\S]+confirmEpisodeDelete/);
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

describe("local episode deletion", () => {
    afterEach(() => vi.useRealTimers());

    function deletion() {
        vi.useFakeTimers();
        const episode = { title: "Rain over Åland", bookmarkId: "a/b", filename: "old.mp3" };
        const episodesById = new Map([[episode.bookmarkId, episode]]);
        const pendingDeletes = new Map();
        const undo = { focus: vi.fn() };
        const more = { focus: vi.fn() };
        const episodeSearch = { focus: vi.fn() };
        const fields = new Map<string, { textContent: string }>();
        const get = (id: string) => {
            if (!fields.has(id)) fields.set(id, { textContent: "" });
            return fields.get(id)!;
        };
        let close: () => void;
        const dialog = Object.assign(get("audioDeleteDialog"), {
            returnValue: "", showModal: vi.fn(), addEventListener: (_: string, handler: () => void) => { close = handler; },
        });
        Object.assign(get("tab-episodes"), { classList: { contains: () => true } });
        const row = Object.assign(get("episode-a%2Fb"), {
            hidden: false, querySelector: (selector: string) => selector === ".episode-more" ? more : null,
        });
        Object.assign(get("pending-a%2Fb"), { id: "pending-a%2Fb", querySelector: () => undo });
        const deleteEpisode = vi.fn();
        const showToast = vi.fn();
        const body = {};
        const script = js.slice(js.indexOf("const audioDeleteDialog"), js.indexOf("async function deleteEpisode"));
        const ui = new Script(script + "({ confirmEpisodeDelete, undoEpisodeDelete, cancelEpisodeDeletes })")
            .runInNewContext({
                document: { getElementById: get, body, activeElement: body }, episodeSearch, episodesById, pendingDeletes, setInterval, clearInterval,
                closeEpisodePanel: vi.fn(), episodeBusy: () => false, renderEpisode: () => "",
                applyEpisodeFilters: vi.fn(), captureEpisodeFocus: () => null, showToast, deleteEpisode,
            });
        async function confirm(value = "delete", replace = false) {
            const waiting = ui.confirmEpisodeDelete("a%2Fb");
            expect(get("audioDeleteName").textContent).toBe(episode.title);
            expect(get("audioDeleteWarning").textContent).toContain("Spotify stays unchanged");
            expect(get("audioDeleteConfirm").textContent).toBe("Delete episode");
            if (replace) episodesById.set(episode.bookmarkId, { ...episode, filename: "new.mp3" });
            dialog.returnValue = value;
            close();
            await waiting;
        }
        return { ui, confirm, undo, get, pendingDeletes, deleteEpisode, showToast, row, more, episodeSearch };
    }

    it("restores focus to the refreshed row or search when a dialog loses its opener", async () => {
        const { confirm, row, more, episodeSearch } = deletion();
        await confirm("cancel");
        expect(more.focus).toHaveBeenCalledOnce();
        row.hidden = true;
        await confirm("");
        expect(episodeSearch.focus).toHaveBeenCalledOnce();
    });

    it("focuses Undo and delays the request for the entire ten-second countdown", async () => {
        const { confirm, undo, get, deleteEpisode } = deletion();
        await confirm();
        expect(undo.focus).toHaveBeenCalledOnce();
        vi.advanceTimersByTime(9999);
        expect(get("pending-time-a%2Fb").textContent).toBe("Deleting in 1 s");
        expect(deleteEpisode).not.toHaveBeenCalled();
        vi.advanceTimersByTime(11000);
        expect(deleteEpisode).toHaveBeenCalledExactlyOnceWith("a%2Fb");
    });

    it.each(["cancel", "undo", "leave", "replace"])("keeps the original audio on %s", async change => {
        const { ui, confirm, pendingDeletes, deleteEpisode } = deletion();
        await confirm(change === "cancel" ? "cancel" : "delete", change === "replace");
        vi.advanceTimersByTime(9000);
        if (change === "undo") ui.undoEpisodeDelete("a%2Fb");
        if (change === "leave") ui.cancelEpisodeDeletes();
        vi.advanceTimersByTime(11000);
        expect(pendingDeletes.size).toBe(0);
        expect(deleteEpisode).not.toHaveBeenCalled();
    });
});
