import { readFileSync } from "node:fs";
import { Script } from "node:vm";
import { describe, expect, it, vi } from "vitest";

const js = readFileSync(new URL("../src/admin-ui/admin.js", import.meta.url), "utf8");

function logs() {
    type Row = { offsetTop: number; offsetHeight: number; dataset: { id?: string }; textContent: string };
    const viewer = {
        scrollTop: 0, clientHeight: 40, children: [] as Row[], focus: vi.fn(),
        get scrollHeight() { return this.children.length * 20; },
        replaceChildren(...rows: Row[]) {
            this.children = rows;
            rows.forEach((row, i) => { row.offsetTop = 20 * i; });
        },
    };
    const fields = { logViewer: viewer, logLatest: { hidden: true }, logLevel: { value: "" }, logsMeta: {}, logError: { textContent: "" } };
    const document = {
        getElementById: (id: keyof typeof fields) => fields[id],
        createElement: () => ({ dataset: {}, offsetHeight: 20 }),
    };
    const apiFetch = vi.fn();
    const ui = new Script("let logEntries = [], latestLogId = 0, logRequestVersion = 0;" +
        js.slice(js.indexOf("function atLatestLog"), js.indexOf("function escapeHtml")) +
        "({ loadLogs, renderLogs, jumpToLatest, updateLogFollow })")
        .runInNewContext({ document, apiFetch, formatLogTimestamp: () => "" });
    const load = (ids: number[], full = false) => {
        apiFetch.mockResolvedValueOnce(Response.json({ logs: ids.map(id => ({ id, message: String(id), level: id % 2 ? "error" : "info" })) }));
        return ui.loadLogs(full);
    };
    return { ui, viewer, fields, load, apiFetch };
}

describe("log viewer", () => {
    it("keeps the first visible entry and offset when the buffer shifts", async () => {
        const { ui, viewer, fields, load } = logs();
        await load([1, 2, 3, 4, 5, 6]);
        expect(viewer.scrollTop).toBe(viewer.scrollHeight);
        viewer.scrollTop = 45;
        ui.updateLogFollow();
        expect(fields.logLatest.hidden).toBe(false);
        await load([7]);
        expect(viewer.scrollTop).toBe(45);
        await load([2, 3, 4, 5, 6, 7], true);
        expect(viewer.scrollTop).toBe(25);
        ui.jumpToLatest();
        expect(viewer.focus).toHaveBeenCalledOnce();
        expect(fields.logLatest.hidden).toBe(true);
        await load([8]);
        expect(viewer.scrollTop).toBe(viewer.scrollHeight);
    });

    it("retains filters and the last usable entries after an unsuccessful poll", async () => {
        const { ui, viewer, fields, load, apiFetch } = logs();
        await load([1, 2, 3]);
        fields.logLevel.value = "error";
        ui.renderLogs(true);
        await load([4, 5]);
        expect(viewer.children.map(row => row.dataset.id)).toEqual(["1", "3", "5"]);
        const previous = viewer.children;
        await load([]);
        expect(viewer.children).toBe(previous);
        apiFetch.mockResolvedValueOnce(new Response("", { status: 500 }));
        await ui.loadLogs();
        expect(fields.logError.textContent).toContain("Try Refresh");
        expect(viewer.children).toBe(previous);
    });
});
