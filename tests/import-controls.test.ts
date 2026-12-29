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
    scrollIntoView = vi.fn();
    inert = false;
    getAttribute() { return null; }
    setAttribute() {}
    removeAttribute() {}
    pause() {}
    click?: () => void;
    addEventListener(type: string, handler: () => void) { if (type === "click") this.click = handler; }
    querySelector(_selector: string): Element | null { return null; }
    querySelectorAll(selector: string): Element[] {
        if (selector !== "summary, button") return [];
        return this.children.flatMap(child => ["summary", "button"].includes(child.id) ? [child] : child.querySelectorAll(selector));
    }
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
        activeElement: undefined as { closest: () => Element } | undefined,
        getElementById: get, createElement: (tag: string) => new Element(tag), addEventListener() {},
        querySelectorAll: (selector: string) => selector === "#tab-imports button"
            ? [...get("providerList").buttons, ...get("failureList").buttons,
                ...get("latestImport").buttons, ...get("importHistory").buttons] : [],
    };
    const ui = new Script(asset("admin.js").split("// ── Init ──")[0] + `
        ${asset("imports.js")}
        onboardingStatus = { runnable: true };
        importStatus = "idle";
        ({ loadConfig, saveConfigForm, loadImports, saveSetupForm, discardConfig, updateConfigActions,
           cfgFieldId, jumpToConfig, installSpotify, updateRunControls, updateSpotifyDestination, buildConfigFormUpdate })
    `).runInNewContext({
        document, fetch, confirm, Date, setTimeout: vi.fn(), ADMIN_DEFAULTS: { DEFAULT_OPENAI_TTS, TTS_VOICE_SUGGESTIONS },
    });
    return { ui, get, fetch, confirm, document };
}

describe("configuration controls", () => {
    it("gives every setting a label and maps every jump to a focusable heading", () => {
        const panel = asset("index.html").split('id="tab-config"')[1].split('</div>\n</div>\n\n<dialog')[0];
        const ids = [...panel.matchAll(/<(?:input|select|textarea) [^>]*id="([^"]+)"/g)];
        expect(ids.length).toBeGreaterThan(40);
        for (const [, id] of ids) {
            expect(panel).toMatch(new RegExp('<label for="' + id + '"|<label[^>]*>[^<]*<input[^>]*id="' + id + '"'));
        }
        const jumps = [...panel.matchAll(/aria-controls="(\w+Heading)"/g)];
        expect(jumps).toHaveLength(8);
        const { ui, get } = controls();
        for (const [, id] of jumps) {
            expect(panel).toMatch(new RegExp('<h2 (?=[^>]*id="' + id + '")(?=[^>]*tabindex="-1")'));
            ui.jumpToConfig(id);
            expect(get(id).focus).toHaveBeenCalledOnce();
            expect(get(id).scrollIntoView).toHaveBeenCalledOnce();
        }
    });

    it("keeps a failed save editable, allows cancellation and locks both editors during discard", async () => {
        const { ui, get, fetch, confirm } = controls();
        const panel = get("tab-config");
        const card = get("schedule");
        panel.querySelectorAll = selector => selector.includes("cfg-") ? [get(limitId)] : selector.includes(".card") ? [card] : [];
        const settings = { schedule: { max_articles_per_run: 12 } };
        fetch.mockResolvedValueOnce(Response.json(settings));
        await ui.loadConfig();
        expect(get("saveBtn").disabled).toBe(true);
        get(limitId).value = "24";
        ui.updateConfigActions();
        expect(get("configFeedback").text).toContain("Unsaved");
        expect(get("saveBtn").disabled).toBe(false);
        fetch.mockResolvedValueOnce(Response.json({ error: "Cannot write" }, { status: 500 }));
        await ui.saveConfigForm();
        expect(get("configFeedback").text).toContain("Cannot write");
        expect(get("saveBtn").disabled).toBe(false);
        await ui.discardConfig();
        expect(confirm).toHaveBeenCalledOnce();
        expect(fetch).toHaveBeenCalledTimes(2);
        expect(get(limitId).value).toBe("24");
        confirm.mockReturnValueOnce(true);
        fetch.mockResolvedValueOnce(Response.json(settings));
        const discard = ui.discardConfig();
        expect(card.inert && get("tab-setup").inert).toBe(true);
        await discard;
        expect(card.inert || get("tab-setup").inert).toBe(false);
        expect(String(get(limitId).value)).toBe("12");
        expect(get("saveBtn").disabled).toBe(true);
    });

    it("guards both editors and preserves unrelated changes during CLI installation", async () => {
        const { ui, get, fetch, confirm } = controls();
        const path = get("cfg-spotify-cli_path");
        const username = get("setup-instapaper-username");
        get("tab-setup").querySelectorAll = selector => selector === "input" ? [username] : [];
        get("tab-config").querySelectorAll = selector => selector.includes("cfg-") ? [get(limitId), path] : [];
        fetch.mockResolvedValueOnce(Response.json({ schedule: {}, spotify_upload: { cli_path: "old" } }));
        await ui.loadConfig();
        username.value = "draft";
        get(limitId).value = "25";
        await ui.saveConfigForm();
        await ui.saveSetupForm();
        expect(confirm).toHaveBeenCalledTimes(2);
        expect(fetch).toHaveBeenCalledOnce();
        fetch.mockResolvedValueOnce(Response.json({ ok: true, cliPath: "new" }))
            .mockResolvedValueOnce(Response.json({ installed: true, cliPath: "new" }));
        await ui.installSpotify();
        expect(path.value).toBe("new");
        expect(get(limitId).value).toBe("25");
        expect(username.value).toBe("draft");
        expect(get("configFeedback").text).toContain("Unsaved");
    });

    it("locates server validation errors in the matching configuration fields", () => {
        const { ui } = controls();
        expect(ui.cfgFieldId("admin.allowed_cidrs")).toBe("cfg-admin-cidrs");
        expect(ui.cfgFieldId("spotify_upload.cli_path")).toBe("cfg-spotify-cli_path");
        expect(ui.cfgFieldId("feed_access.token")).toBe("cfg-feed-access-token");
        expect(ui.cfgFieldId("tts.openai.model")).toBe("cfg-tts-openai-model");
    });
});

describe("Spotify upload destination", () => {
    async function destination(spotify_upload = {}) {
        const { ui, get, fetch, confirm } = controls();
        const selector = get("cfg-spotify-destination");
        const id = get("cfg-spotify-show_id");
        const title = get("cfg-spotify-new_show");
        get("tab-config").querySelectorAll = selectorText => selectorText.includes("cfg-") ? [selector, id, title] : [];
        const settings = { spotify_upload, schedule: { max_articles_per_run: 10 } };
        fetch.mockResolvedValueOnce(Response.json(settings));
        await ui.loadConfig();
        fetch.mockClear();
        function choose(mode: string) {
            selector.value = mode;
            ui.updateSpotifyDestination();
            ui.updateConfigActions();
        }
        return { ui, get, fetch, confirm, selector, id, title, settings, choose };
    }

    it("keeps a legacy ID and title intact on unrelated saves, and only saves the chosen destination after edits", async () => {
        const { ui, get, selector, title, id, choose } = await destination({ show_id: "spotify:show:abc", new_show: "Archive" });
        const update = () => ui.buildConfigFormUpdate().spotify_upload;
        expect(selector.value).toBe("existing");
        expect(get("spotifyNewShow").hidden).toBe(true);
        expect(update()).not.toHaveProperty("show_id");
        expect(update()).not.toHaveProperty("new_show");
        choose("new");
        expect(get("spotifyDestinationHelp").text).toContain("separate show");
        expect(get("spotifyShowId").hidden).toBe(true);
        title.value = "Daily";
        expect(update()).toMatchObject({ show_id: "", new_show: "Daily" });
        choose("existing");
        expect(get("saveBtn").disabled).toBe(true);
        expect(id.value).toBe("spotify:show:abc");
        id.value = "target-2";
        expect(update()).toMatchObject({ show_id: "target-2", new_show: "" });
        choose("new");
        expect(title.value).toBe("Daily");
        choose("latest");
        expect(update()).toMatchObject({ show_id: "", new_show: "" });
    });

    it("checks a saved ID when uploads are switched on", async () => {
        const { ui, get, fetch, id } = await destination({ show_id: "spotify:show:", enabled: false });
        Object.assign(get("cfg-spotify-enabled"), { checked: true });
        await ui.saveConfigForm();
        expect(fetch).not.toHaveBeenCalled();
        expect(id.focus).toHaveBeenCalledOnce();
    });

    it("restores the saved destination and its field after discard", async () => {
        const { ui, get, fetch, confirm, selector, id, title, settings, choose } = await destination({ new_show: "Daily" });
        expect(selector.value).toBe("new");
        choose("existing");
        id.value = "other";
        expect(get("saveBtn").disabled).toBe(false);
        confirm.mockReturnValueOnce(true);
        fetch.mockResolvedValueOnce(Response.json(settings));
        await ui.discardConfig();
        expect(selector.value).toBe("new");
        expect(get("spotifyNewShow").hidden).toBe(false);
        expect(title.value).toBe("Daily");
        expect(id.value).toBe("");
        expect(get("saveBtn").disabled).toBe(true);
    });

    it.each([
        ["new", "  "], ["existing", ""], ["existing", "spotify:show:"], ["existing", "spotify:episode:abc"],
    ])("stops a %s destination with input %j before saving", async (mode, value) => {
        const { ui, get, fetch, selector, id, title, choose } = await destination();
        expect(selector.value).toBe("latest");
        choose(mode);
        const field = mode === "new" ? title : id;
        field.value = value;
        await ui.saveConfigForm();
        expect(fetch).not.toHaveBeenCalled();
        expect(field.focus).toHaveBeenCalledOnce();
        expect(get(field.id + "-error").text).toContain("Enter");
    });
});

describe("import controls", () => {
    it("puts the blockers first, with manual intervention followed by the earliest eligible retry", async () => {
        const html = asset("index.html");
        expect(html.indexOf('id="providerPanel"')).toBeLessThan(html.indexOf('id="healthPanel"'));
        expect(html.indexOf('id="failurePanel"')).toBeLessThan(html.indexOf('id="healthPanel"'));
        const { ui, get, fetch } = controls();
        const waiting = (hour: number) => ({
            ...paused, attempts: 1, title: "Waiting " + hour, nextRetryAt: "2030-07-14T1" + hour + ":00:00Z",
        });
        fetch.mockResolvedValueOnce(Response.json({ runs: [], deleted: [], failures: [waiting(5), paused, waiting(2)] }));
        await ui.loadImports();
        const [first, second, third] = get("failureList").children;
        expect(first.text).toContain("Retry manually");
        expect(second.text).toContain("Waiting 2");
        expect(third.text).toContain("Waiting 5");
    });

    it("explains a timed service pause and enables the check when the wait ends without probing", async () => {
        const { ui, get, fetch, confirm } = controls();
        const now = Date.now();
        const clock = vi.spyOn(Date, "now").mockReturnValue(now);
        try {
            const retryAt = new Date(now + 12 * 60_000).toISOString();
            const providers = [{ service: "translation", reason: "rate-limit", retryAt, deferred: 2 }];
            fetch.mockResolvedValueOnce(Response.json({ providers, deleted: [], runs: [] }));
            await ui.loadImports();
            const check = get("providerList").buttons[0];
            expect(get("providerList").text).toMatch(/Rate limited.*2 deferred.*Checks available from/);
            expect(check.text).toBe("Check in 12 min");
            expect(check.disabled).toBe(true);
            clock.mockReturnValue(Date.parse(retryAt));
            ui.updateRunControls();
            expect(check.disabled).toBe(false);
            expect(check.text).toBe("Check service");
            expect(confirm).not.toHaveBeenCalled();
            expect(fetch).toHaveBeenCalledOnce();
        } finally {
            clock.mockRestore();
        }
    });

    it.each(["spotify", "approval"])("opens the matching episode from a %s issue without starting a retry", async stage => {
        const { ui, get, fetch, confirm } = controls();
        const issue = { ...paused, stage };
        fetch.mockResolvedValueOnce(Response.json({ runs: [{ ...run, retryable: 0, issues: [issue] }], deleted: [] }));
        const row = get("episode-a%2Fb");
        const review = get("review");
        row.querySelector = selector => selector === ".episode-review" ? review : null;
        await ui.loadImports();
        const [button] = get("latestImport").buttons;
        expect(button.text).toBe("View episode");
        expect(button.dataset).toHaveProperty("navigation", "true");
        button.click!();
        expect(review.focus).toHaveBeenCalledOnce();
        expect(row.scrollIntoView).toHaveBeenCalledOnce();
        expect(confirm).not.toHaveBeenCalled();
        expect(fetch).toHaveBeenCalledOnce();
    });

    it.each([
        ["instapaper", "instapaperHeading"],
        ["translation", "translationHeading"],
        ["openai", "ttsHeading"],
        ["edge-tts", "ttsHeading"],
    ])("opens %s settings without changing drafts or initiating a paid check", async (service, heading) => {
        const { ui, get, fetch, confirm } = controls();
        const draft = get("cfg-tts-provider");
        draft.value = "edge-tts";
        const providers = [{ service, reason: "quota", retryAt: null, deferred: 2 }];
        fetch.mockImplementation(() => Promise.resolve(Response.json({ providers, deleted: [], runs: [] })));
        await ui.loadImports();
        const list = get("providerList");
        expect(list.text).toContain("billing");
        const settings = list.buttons[1];
        expect(settings.text).toBe("Open settings");
        expect(settings.dataset).toHaveProperty("navigation", "true");
        await ui.loadImports();
        expect(list.buttons[1]).toBe(settings);
        settings.click!();
        expect(get(heading).focus).toHaveBeenCalledOnce();
        expect(get("providerReturn").hidden).toBe(false);
        expect(get("providerReturn").dataset).toHaveProperty("service", service);
        expect(draft.value).toBe("edge-tts");
        expect(confirm).not.toHaveBeenCalled();
        expect(fetch).toHaveBeenCalledTimes(2);
    });

    it("announces health transitions once and keeps timestamps outside the live region", () => {
        expect(asset("index.html")).toContain('id="healthUpdated">');
        expect(asset("index.html")).toContain('id="healthAnnouncement" role="status"');
        const writes: string[] = [];
        const live = {
            set textContent(text: string) { writes.push(text); },
            get textContent() { return writes.at(-1) || ""; },
        };
        const announce = new Script(asset("health.js").split("let healthVersion")[0] + "\nannounceHealth")
            .runInNewContext({ document: { getElementById: () => live } });
        announce("Degraded");
        announce("Degraded");
        announce("Healthy");
        expect(writes).toEqual(["Degraded", "Healthy"]);
    });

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
            name: "a capped batch from the latest import", list: "latestImport", label: "Retry failed articles (1)",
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

    it("shows only the latest result above health and keeps earlier actions in history", async () => {
        const html = asset("index.html");
        const panels = ["failurePanel", "latestImport", "healthPanel", "historyPanel"].map(id => html.indexOf(`id="${id}"`));
        expect(panels).not.toContain(-1);
        expect(panels).toEqual([...panels].sort((a, b) => a - b));
        const { ui, get, fetch } = controls();
        const latest = { ...run, id: "2", kind: "manual", imported: 2, failed: 0, status: "partial", retryable: 0,
            issues: [{ ...paused, stage: "spotify" }] };
        fetch.mockResolvedValueOnce(Response.json({ runs: [latest, run], deleted: [] }));
        await ui.loadImports();
        expect(get("latestImport").text).toMatch(/Latest import.*Partial.*Manual.*Created locally 2.*Failed 0.*1 Spotify error/);
        expect(get("latestImport").buttons.map(button => button.text)).toEqual(["View episode"]);
        expect(get("historyPanel").hidden).toBe(false);
        expect(get("importHistory").children).toHaveLength(1);
        expect(get("importHistory").text).toContain("Scheduled");
        expect(get("importHistory").buttons.map(button => button.text)).toEqual(["Retry failed articles (1)"]);
    });

    it("restores keyboard focus when a new import moves a result into history", async () => {
        const { ui, get, fetch, document } = controls();
        fetch.mockResolvedValueOnce(Response.json({ runs: [run], deleted: [] }))
            .mockResolvedValueOnce(Response.json({ runs: [{ ...run, id: "2" }, run], deleted: [] }));
        await ui.loadImports();
        const previous = get("latestImport").children[0];
        document.activeElement = Object.assign(previous.buttons[0], { closest: () => previous });
        await ui.loadImports();
        expect(get("importHistory").buttons[0].focus).toHaveBeenCalledOnce();
        expect(get("latestImport").buttons[0].focus).not.toHaveBeenCalled();
    });

    it("distinguishes no history, empty imports, blocked work and failures", async () => {
        const { ui, get, fetch } = controls();
        const empty = { ...run, found: 0, status: "completed", failed: 0, retryable: 0, issues: [] };
        for (const [runs, expected] of [
            [[], /Your next import/],
            [[empty], /No new articles/],
            [[{ ...empty, status: "partial", waiting: 2 }], /Waiting or paused.*No articles were ready.*2 waiting/],
            [[{ ...empty, status: "failed", problem: "Check access" }], /Failed.*Check access/],
        ] as const) {
            fetch.mockResolvedValueOnce(Response.json({ runs, deleted: [] }));
            await ui.loadImports();
            expect(get("latestImport").text).toMatch(expected);
            expect(get("historyPanel").hidden).toBe(true);
            expect(get("importHistory").children).toHaveLength(0);
        }
    });

    it("separates unattempted counts from this run's failures and omits zero or missing counts", async () => {
        const { ui, get, fetch } = controls();
        const completed = { ...run, id: "2", status: "completed", imported: 2, failed: 0, retryable: 0, issues: [] };
        const runs = [{ ...completed, deferred: 5, waiting: 2, paused: 1 }, { ...run, waiting: 0 }];
        fetch.mockResolvedValueOnce(Response.json({ runs, deleted: [] }));
        await ui.loadImports();
        const [current] = get("latestImport").children;
        const [previous] = get("importHistory").children;
        expect(current.text).toContain("Completed");
        expect(current.text).toMatch(/Selected 2.*Created locally 2.*Failed 0/);
        expect(current.text).toMatch(/Not attempted.*5 deferred.*limit.*2 waiting.*1 paused/);
        expect(current.buttons).toHaveLength(0);
        expect(previous.text).toContain("2 failed");
        expect(previous.text).not.toMatch(/Not attempted|deferred|waiting|paused/);
    });
});
