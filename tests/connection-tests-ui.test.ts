import { readFileSync } from "node:fs";
import { Script } from "node:vm";
import { describe, expect, it, vi } from "vitest";

const js = readFileSync(new URL("../src/admin-ui/admin.js", import.meta.url), "utf8");

function page() {
    const field = (id: string) => ({
        id, value: "", textContent: "", disabled: false, dataset: {}, hasAttribute: () => false,
        addEventListener() {}, querySelectorAll: (_selector: string): unknown[] => [],
    });
    const elements = new Map<string, ReturnType<typeof field>>();
    function get(id: string) {
        if (!elements.has(id)) elements.set(id, field(id));
        return elements.get(id)!;
    }
    const document = { getElementById: get, addEventListener() {} };
    const fetch = vi.fn();
    const ui = new Script(js.split("// ── Init ──")[0] + `
        ({ runConnectionTest, invalidateConnectionTest })
    `).runInNewContext({ document, fetch, ADMIN_DEFAULTS: {} });
    return { ui, get, fetch };
}

describe("connection test results", () => {
    it.each(["cfg", "setup"])("only submits the relevant %s fields and preserves unrelated feedback", async editor => {
        const { ui, get, fetch } = page();
        const username = get(editor + "-instapaper-username");
        username.value = "alex";
        const panel = get(editor === "cfg" ? "tab-config" : "tab-setup");
        panel.querySelectorAll = selector => selector.includes(editor + "-instapaper-") ? [username] : [];
        const result = get(editor + "InstapaperTestResult");
        get("setupSaveResult").textContent = "Check your feed URL";
        fetch.mockResolvedValueOnce(Response.json({ ok: true }));
        await ui.runConnectionTest(editor, "instapaper");
        expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({ instapaper: { username: "alex" } });
        ui.invalidateConnectionTest(editor + "-translation-");
        expect(result.textContent).toContain("succeeded");
        ui.invalidateConnectionTest(editor + "-instapaper-");
        expect(result.textContent).toContain("Test again");
        expect(get("setupSaveResult").textContent).toBe("Check your feed URL");
    });

    it("ignores an earlier response after edits and a new test", async () => {
        const { ui, get, fetch } = page();
        let resolveFirst!: (result: Response) => void;
        let resolveSecond!: (result: Response) => void;
        fetch.mockReturnValueOnce(new Promise<Response>(resolve => { resolveFirst = resolve; }))
            .mockReturnValueOnce(new Promise<Response>(resolve => { resolveSecond = resolve; }));
        const old = ui.runConnectionTest("cfg", "translation");
        ui.invalidateConnectionTest("cfg-translation-");
        const latest = ui.runConnectionTest("cfg", "translation");
        resolveFirst(Response.json({ ok: true, preview: "Old" }));
        await old;
        expect(get("cfgTranslationTestResult").textContent).toBe("Testing...");
        expect(get("cfgTranslationTestBtn").disabled).toBe(true);
        resolveSecond(Response.json({ ok: true, preview: "New" }));
        await latest;
        expect(get("cfgTranslationTestResult").textContent).toContain("New");
        expect(get("cfgTranslationTestBtn").disabled).toBe(false);
    });

    it("suppresses stale network failures after editing", async () => {
        const { ui, get, fetch } = page();
        fetch.mockRejectedValueOnce(new Error("Service unavailable"));
        const pending = ui.runConnectionTest("setup", "translation");
        ui.invalidateConnectionTest("setup-translation-");
        await pending;
        expect(get("setupTranslationTestResult").textContent).toContain("Test again");
    });
});
