import { readFileSync } from "node:fs";
import { Script } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { TTS_VOICE_SUGGESTIONS } from "../src/tts-catalog.js";
import { DEFAULT_OPENAI_TTS } from "../src/tts-config.js";

const asset = (name: string) => readFileSync(new URL("../src/admin-ui/" + name, import.meta.url), "utf8");
const limitId = "cfg-schedule-max_articles_per_run";
const paused = { bookmarkId: "a/b", title: "<img src=x onerror=alert(1)>", stage: "narrate", attempts: 3, nextRetryAt: null };
const run = {
    id: "run/1", kind: "scheduled", finishedAt: "2026-07-14T12:00:00Z", status: "failed",
    found: 2, imported: 0, failed: 2, retryable: 1, issues: [paused, { ...paused, bookmarkId: "2" }],
};

class Element {
    constructor(readonly id: string) {}
    value = "";
    textContent = "";
    hidden = false;
    disabled = false;
    style = {};
    dataset = {};
    children: Element[] = [];
    classList = { contains: () => false, add() {}, remove() {} };
    focus = vi.fn();
    getAttribute() { return null; }
    setAttribute() {}
    removeAttribute() {}
    pause() {}
    click?: () => void;
    addEventListener(type: string, handler: () => void) { if (type === "click") this.click = handler; }
    querySelectorAll() { return []; }
    replaceChildren(...nodes: Element[]) { this.children = nodes; }
    append(...nodes: Element[]) { this.children.push(...nodes); }
    appendChild(node: Element) { this.append(node); }
    get text(): string { return [this.textContent, ...this.children.map(node => node.text)].join(" "); }
    get buttons(): Element[] { return this.id === "button" ? [this] : this.children.flatMap(node => node.buttons); }
}

// Exercise the page's handlers with a local DOM and fetch stub, without startup requests or polling.
function controls() {
    const fetch = vi.fn();
    const confirm = vi.fn(() => false);
    const elements = new Map<string, Element>();
    function get(id: string) {
        if (!elements.has(id)) elements.set(id, new Element(id));
        return elements.get(id)!;
    }
    const document = {
        getElementById: get, createElement: (tag: string) => new Element(tag), addEventListener() {},
        querySelectorAll: (selector: string) => selector === "#tab-imports button"
            ? [...get("failureList").buttons, ...get("importHistory").buttons] : [],
    };
    const ui = new Script(asset("admin.js").split("// ── Init ──")[0] + `
        ${asset("imports.js")}
        onboardingStatus = { runnable: true };
        importStatus = "idle";
        ({ loadConfig, saveConfigForm, loadImports })
    `).runInNewContext({
        document, fetch, confirm, setTimeout: vi.fn(), ADMIN_DEFAULTS: { DEFAULT_OPENAI_TTS, TTS_VOICE_SUGGESTIONS },
    });
    return { ui, get, fetch, confirm };
}

describe("import controls", () => {
    it("displays a service pause separately and asks before running a paid check", async () => {
        const { ui, get, fetch, confirm } = controls();
        const entry = { service: "translation", reason: "credentials", retryAt: null, deferred: 10 };
        fetch.mockResolvedValueOnce(Response.json({ providers: [entry], deleted: [], runs: [] }));
        await ui.loadImports();
        expect(get("providerPanel").hidden).toBe(false);
        expect(get("providerList").text).toContain("Check credentials");
        expect(get("providerList").text).toContain("10 deferred");
        expect(get("failurePanel").hidden).toBe(true);
        const check = get("providerList").buttons[0];
        await check.click!();
        expect(fetch).toHaveBeenCalledOnce();
        expect(confirm).toHaveBeenCalledWith(expect.stringContaining("charge"));
        confirm.mockReturnValue(true);
        fetch.mockResolvedValueOnce(Response.json({ ok: true }))
            .mockResolvedValueOnce(Response.json({ providers: [], deleted: [], runs: [] }));
        await check.click!();
        expect(fetch.mock.calls[1][0]).toBe("/api/providers/translation/check");
        expect(get("providerPanel").hidden).toBe(true);
    });

    it("provides an editable, labelled number field with integer bounds", () => {
        const html = asset("index.html");
        const input = html.match(new RegExp(`<input[^>]*id="${limitId}"[^>]*>`))?.[0];
        expect(html).toContain(`<label for="${limitId}">`);
        for (const attr of ['type="number"', 'min="1"', 'max="500"', 'step="1"', "required"]) {
            expect(input).toContain(attr);
        }
        expect(input).not.toMatch(/disabled|readonly/);
    });

    it.each([1, 500])("defaults older schedules to 10 and saves a limit of %i alongside cron", async limit => {
        const { ui, get, fetch } = controls();
        const cron = "0 9 * * *";
        const config = { schedule: { cron, max_articles_per_run: 27 }, spotify_upload: { cli_path: "save-to-spotify" } };
        fetch.mockResolvedValueOnce(Response.json({ schedule: { cron } }))
            .mockResolvedValueOnce(Response.json(config));
        await ui.loadConfig();
        expect(String(get(limitId).value)).toBe("10");
        await ui.loadConfig();
        expect(String(get(limitId).value)).toBe("27");
        get(limitId).value = String(limit);
        config.schedule.max_articles_per_run = limit;
        fetch.mockClear().mockResolvedValueOnce(Response.json({ ok: true }))
            .mockResolvedValueOnce(Response.json(config)).mockResolvedValueOnce(Response.json({ runnable: true }));
        await ui.saveConfigForm();
        const [path, request] = fetch.mock.calls[0];
        expect([path, request.method]).toEqual(["/api/config", "PUT"]);
        expect(JSON.parse(request.body).schedule).toEqual({ cron, max_articles_per_run: limit });
    });

    it.each(["", "0", "1.5", "501"])("blocks saving an invalid limit of %j and focuses the field", async value => {
        const { get, ui, fetch } = controls();
        get(limitId).value = value;
        await ui.saveConfigForm();
        expect(fetch).not.toHaveBeenCalled();
        expect(get(limitId).focus).toHaveBeenCalled();
        expect(get(limitId + "-error").textContent).toMatch(/whole number.*1.*500/);
    });

    it("shows waiting and paused articles as text even with empty history and clears them for legacy snapshots", async () => {
        const { ui, get, fetch } = controls();
        const waiting = { bookmarkId: "42", title: "", stage: "fetch", attempts: 1, nextRetryAt: "2030-07-14T12:00:00Z" };
        fetch.mockResolvedValueOnce(Response.json({ runs: [], deleted: [], failures: [paused, waiting] }))
            .mockResolvedValueOnce(Response.json({ runs: [], deleted: [] }));
        await ui.loadImports();
        expect(get("failurePanel").hidden).toBe(false);
        const [first, second] = get("failureList").children;
        expect(first.text).toContain(paused.title);
        expect(first.text).toMatch(/Could not generate audio/);
        expect(first.text).toMatch(/3 attempts/);
        expect(first.text).toContain("Paused");
        expect(second.text).toContain("Bookmark 42");
        expect(second.text).toMatch(/1 attempt\b/);
        expect(second.text).toMatch(/Waiting.*import.*2030-07/);
        await ui.loadImports();
        expect(get("failurePanel").hidden).toBe(true);
        expect(get("failureList").children).toHaveLength(0);
    });

    it.each([
        {
            name: "one article after its run expires", list: "failureList", label: "Retry now",
            data: { runs: [], failures: [paused, { ...paused, bookmarkId: "2" }] }, path: "/api/imports/articles/a%2Fb/retry",
        },
        {
            name: "a capped batch from history", list: "importHistory", label: "Retry failed articles (1)",
            data: { runs: [run] }, path: "/api/imports/run%2F1/retry",
        },
    ])("confirms charges before retrying $name", async ({ list, label, data, path }) => {
        const { ui, get, fetch, confirm } = controls();
        fetch.mockResolvedValueOnce(Response.json({ ...data, deleted: [] }))
            .mockResolvedValueOnce(Response.json({ importStatus: "queued" }, { status: 202 }))
            .mockResolvedValueOnce(Response.json({ importStatus: "queued" }));
        await ui.loadImports();
        const [button] = get(list).buttons;
        expect(button.text).toBe(label);
        button.click!();
        expect(confirm).toHaveBeenCalledWith(expect.stringMatching(/may incur charges/i));
        expect(fetch).toHaveBeenCalledTimes(1);
        confirm.mockReturnValueOnce(true);
        button.click!();
        expect(fetch).toHaveBeenCalledWith(path, { credentials: "include", method: "POST" });
        expect(get(list).buttons.every(action => action.disabled)).toBe(true);
    });

    it("separates unattempted counts from this run's failures and omits zero or missing counts", async () => {
        const { ui, get, fetch } = controls();
        const completed = { ...run, id: "2", status: "completed", imported: 2, failed: 0, retryable: 0, issues: [] };
        const runs = [{ ...completed, deferred: 5, waiting: 2, paused: 1 }, { ...run, waiting: 0 }];
        fetch.mockResolvedValueOnce(Response.json({ runs, deleted: [] }));
        await ui.loadImports();
        const [current, previous] = get("importHistory").children;
        expect(current.text).toContain("Completed");
        expect(current.text).toContain("2 selected · 2 created · 0 failed");
        expect(current.text).toMatch(/Not attempted.*5 deferred.*limit.*2 waiting.*1 paused/);
        expect(current.buttons).toHaveLength(0);
        expect(previous.text).toContain("2 failed");
        expect(previous.text).not.toMatch(/Not attempted|deferred|waiting|paused/);
    });
});
