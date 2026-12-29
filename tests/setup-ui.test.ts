import { readFileSync } from "node:fs";
import { Script } from "node:vm";
import { describe, expect, it, vi } from "vitest";

const js = readFileSync(new URL("../src/admin-ui/admin.js", import.meta.url), "utf8");
const steps = [
    { id: "admin", required: true, status: "complete", label: "Admin password" },
    { id: "translation", required: true, status: "missing", label: "Translation" },
    { id: "spotify_optional", required: false, status: "optional", label: "Spotify" },
];

// Load the same handlers as /admin without starting any polls or provider calls.
function setup(key = "", tags: string[] = [], limit = 10) {
    const field = (id: string) => ({
        id, value: "", textContent: "", innerHTML: "", hidden: false, disabled: false, open: false,
        dataset: {} as Record<string, string>, focus: vi.fn(), getClientRects: () => [], classList: { contains: () => false },
        addEventListener() {}, querySelectorAll: (): unknown[] => [],
        querySelector: (): unknown => null, closest: (): unknown => null, onclick: () => {},
    });
    const nodes = new Map<string, ReturnType<typeof field>>();
    function get(id: string) {
        if (!nodes.has(id)) nodes.set(id, field(id));
        return nodes.get(id)!;
    }
    const apiKey = get("setup-translation-api_key");
    apiKey.value = key;
    const section = get("translation");
    section.dataset.step = "translation";
    section.querySelector = () => get("translationStatus");
    section.querySelectorAll = () => [apiKey];
    apiKey.closest = () => section;
    get("tab-setup").querySelectorAll = (selector?: string) => selector === "input" ? [apiKey] : [section];
    const document = {
        getElementById: get, addEventListener() {}, querySelectorAll: () => [],
        createElement: () => ({ textContent: "", get innerHTML() { return this.textContent.replaceAll("<", "&lt;"); } }),
    };
    const ui = new Script(js.split("// ── Init ──")[0] + `
        currentConfig = { instapaper: { username: "" }, translation: { api_key: key }, filters: { tags }, schedule: { max_articles_per_run: limit } };
        importStatus = "idle";
        ({ renderOnboardingStatus, updateSetupGuide, updateRunControls, showFieldErrors, setupFieldId, currentConfig })
    `).runInNewContext({ document, key, tags, limit, ADMIN_DEFAULTS: {} });
    return { ui, apiKey, section, get };
}

describe("first-run setup", () => {
    it("counts required settings, reveals every blocker and targets the missing field across polls", () => {
        const { ui, apiKey, section, get } = setup();
        const status = { runnable: false, steps, blockingIssues: ["one", "two", "three", "four", "five", "<six>"] };
        ui.renderOnboardingStatus(status);
        expect(get("setupSummary").textContent).toBe("1 of 2 requirements met");
        expect(get("setupBlockers").innerHTML).toContain("&lt;six>");
        expect(get("setupNext").textContent).toBe("Add translation API key");
        expect(section.open).toBe(true);
        section.open = false;
        ui.renderOnboardingStatus(status);
        expect(section.open).toBe(false);
        get("setupNext").onclick();
        expect(section.open).toBe(true);
        expect(apiKey.focus).toHaveBeenCalledOnce();
        section.open = false;
        ui.showFieldErrors({ fieldErrors: { "translation.api_key": "Invalid key" } }, ui.setupFieldId);
        expect(section.open).toBe(true);
    });

    it("opens one incomplete section and advances after saving without changing manual disclosures on a poll", () => {
        const { ui, apiKey, section, get } = setup("", ["listen", "commute"], 4);
        const account = get("instapaper");
        const username = get("setup-instapaper-username");
        account.dataset.step = "instapaper";
        account.querySelector = () => get("accountStatus");
        account.querySelectorAll = () => [username];
        username.closest = () => account;
        get("tab-setup").querySelectorAll = (selector?: string) =>
            selector === "input" ? [username, apiKey] : [account, section];

        const status = { runnable: false, steps };
        ui.renderOnboardingStatus(status);
        expect(account.open).toBe(true);
        expect(section.open).toBe(false);
        expect(get("setupNext").textContent).toBe("Add Instapaper username");
        expect(get("setupSaveBtn").hidden).toBe(true);
        expect(get("setupScope").textContent).toBe("Tags “listen” or “commute” · Up to 4 per run");
        expect(get("setupRunHint").textContent).toContain("scheduled imports");
        expect(get("setupRunHint").textContent).toContain("Fees may apply");

        username.value = "reader";
        ui.renderOnboardingStatus(status);
        expect(get("setupNext").hidden).toBe(true);
        expect(get("setupSaveBtn").textContent).toBe("Save progress");
        expect(section.open).toBe(false);
        account.open = false;
        ui.currentConfig.instapaper.username = username.value;
        ui.updateSetupGuide(true);
        expect(section.open).toBe(true);
        expect(apiKey.focus).toHaveBeenCalledOnce();
        ui.renderOnboardingStatus(status);
        expect(account.open).toBe(false);
        expect(apiKey.focus).toHaveBeenCalledOnce();
    });

    it("keeps narration setup reachable after the article and feed settings are filled", () => {
        const { ui, get } = setup("saved");
        ui.renderOnboardingStatus({ runnable: false, steps: [{ id: "tts", label: "Narration", status: "missing", required: true }] });
        expect(get("setupScope").textContent).toContain("All eligible articles");
        expect(get("setupNext").textContent).toBe("Configure narration");
        get("setupNext").onclick();
        expect(get("cfg-tts-provider").focus).toHaveBeenCalledOnce();
    });

    it("offers save instead of starting either import with unsaved edits", () => {
        const { ui, apiKey, section, get } = setup("saved");
        const ready = { runnable: true, steps: steps.map(step => ({ ...step, status: "complete" })) };
        ui.renderOnboardingStatus(ready);
        expect(section.open).toBe(false);
        expect(get("setupSaveBtn").hidden).toBe(true);
        expect(get("setupRunBtn").disabled).toBe(false);
        apiKey.value = "draft";
        ui.renderOnboardingStatus(ready);
        expect(get("setupSaveBtn").hidden).toBe(false);
        expect(get("setupSaveBtn").disabled).toBe(false);
        expect(get("setupRunBtn").hidden).toBe(true);
        expect(get("triggerBtn").disabled).toBe(true);
        apiKey.value = "saved";
        ui.updateRunControls();
        expect(get("triggerBtn").disabled).toBe(false);
        expect(get("setupRunBtn").hidden).toBe(false);
    });
});
