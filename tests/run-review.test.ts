import { readFileSync } from "node:fs";
import { Script } from "node:vm";
import { describe, expect, it, vi } from "vitest";

const js = readFileSync(new URL("../src/admin-ui/admin.js", import.meta.url), "utf8");

function review(tags = ["listen", "commute"]) {
    const field = (id: string) => ({
        id, textContent: "", value: "", dataset: {}, addEventListener() {}, querySelectorAll: () => [],
        showModal: vi.fn(), close: vi.fn(), focus: vi.fn(), closest: () => null,
        getClientRects: () => [1], scrollIntoView: vi.fn(),
    });
    const fields = new Map<string, ReturnType<typeof field>>();
    function get(id: string) {
        if (!fields.has(id)) fields.set(id, field(id));
        return fields.get(id)!;
    }
    const document = { getElementById: get, addEventListener() {}, querySelectorAll: () => [] };
    const fetch = vi.fn(async () => Response.json({ importStatus: "queued" }));
    const ui = new Script(js.split("// ── Init ──")[0] + `
        onboardingStatus = { runnable: true };
        importStatus = "idle";
        currentConfig = { filters: { tags }, schedule: { max_articles_per_run: 12 } };
        savedFields.set(document.getElementById('cfg-filters-tags'), tags.join(', '));
        loadStatus = () => {};
        ({ triggerPipeline, reviewConfigDraft, runSavedConfig, updateConfigActions })
    `).runInNewContext({ document, tags, fetch, ADMIN_DEFAULTS: {} });
    const draft = get("cfg-filters-tags");
    draft.value = "journeys";
    return { ui, get, draft, fetch };
}

describe("manual import with a configuration draft", () => {
    it("waits for confirmation, shows saved scope and returns to the edited field without running", async () => {
        const { ui, get, draft, fetch } = review();
        ui.updateConfigActions();
        expect(get("triggerBtn").textContent).toBe("Review & run");
        await ui.triggerPipeline();
        expect(get("runReview").showModal).toHaveBeenCalledOnce();
        expect(get("runTags").textContent).toBe("“listen” or “commute”");
        expect(get("runLimit").textContent).toBe("12 per run");
        ui.reviewConfigDraft();
        expect(draft.focus).toHaveBeenCalledOnce();
        expect(draft.value).toBe("journeys");
        expect(fetch).not.toHaveBeenCalled();
    });

    it("allows explicit use of saved settings once and preserves the draft", async () => {
        const { ui, get, draft, fetch } = review([]);
        await ui.triggerPipeline();
        expect(get("runTags").textContent).toBe("All eligible articles");
        await ui.runSavedConfig();
        await ui.runSavedConfig();
        expect(fetch).toHaveBeenCalledExactlyOnceWith("/api/trigger", { credentials: "include", method: "POST" });
        expect(draft.value).toBe("journeys");
    });

    it("keeps the clean path one click and never prompts for a separately confirmed retry", async () => {
        const { ui, get, draft, fetch } = review();
        draft.value = "listen, commute";
        await ui.triggerPipeline();
        expect(get("runReview").showModal).not.toHaveBeenCalled();
        expect(fetch).toHaveBeenCalledOnce();
        const retry = review();
        await retry.ui.triggerPipeline("/api/imports/1/retry");
        expect(retry.get("runReview").showModal).not.toHaveBeenCalled();
        expect(retry.fetch).toHaveBeenCalledOnce();
    });
});
