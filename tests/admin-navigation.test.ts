import { readFileSync } from "node:fs";
import { Script } from "node:vm";
import { describe, expect, it, vi } from "vitest";

const asset = (file: string) => readFileSync(new URL("../src/admin-ui/" + file, import.meta.url), "utf8");

function navigation() {
    const html = asset("index.html");
    const tabs = [...html.matchAll(/<button [^>]*role="tab"[^>]*>/g)].map(([tag]) => {
        const panel = tag.match(/aria-controls="([^"]+)"/)![1];
        const id = tag.match(/id="([^"]+)"/)![1];
        expect(html).toContain(`id="${panel}"`);
        return {
            id, hidden: tag.includes(" hidden"), focus: vi.fn(), tabIndex: 0,
            getAttribute: () => panel, setAttribute: vi.fn(), classList: { toggle: vi.fn() },
        };
    });
    const panels = new Map(tabs.map(tab => [tab.getAttribute(), { setAttribute: vi.fn(), classList: { toggle: vi.fn() } }]));
    const list = { addEventListener: vi.fn(), querySelectorAll: (selector: string) => selector.includes(":not") ? tabs.filter(tab => !tab.hidden) : tabs };
    const document = { querySelectorAll: () => tabs, getElementById: (id: string) => panels.get(id) ?? list };
    const loadLogs = vi.fn();
    const ui = new Script(asset("admin.js").split("// ── Toast notifications")[0] +
        "initTabs(); ({ navigateTabs, switchTab })").runInNewContext({ document, loadLogs, ADMIN_DEFAULTS: {} });
    function key(index: number, key: string) {
        ui.navigateTabs({ key, currentTarget: list, target: tabs[index], preventDefault: vi.fn() });
    }
    return { tabs, panels, loadLogs, key, ui };
}

describe("admin navigation", () => {
    it("moves keyboard focus across visible tabs without fetching data until activation", () => {
        const { tabs, loadLogs, key } = navigation();
        expect(tabs).toHaveLength(5);
        key(1, "ArrowRight");
        expect(tabs[3].focus).toHaveBeenCalledOnce();
        key(0, "ArrowLeft");
        key(1, "End");
        expect(tabs[4].focus).toHaveBeenCalledTimes(2);
        key(4, "ArrowRight");
        key(3, "Home");
        expect(tabs[0].focus).toHaveBeenCalledTimes(2);
        expect(loadLogs).not.toHaveBeenCalled();
    });

    it("keeps the selected tab, tab stop and visible panel in sync without taking startup focus", () => {
        const { tabs, panels, loadLogs, ui } = navigation();
        ui.switchTab("episodes", false);
        expect(tabs[0].focus).not.toHaveBeenCalled();
        ui.switchTab("logs");
        expect(loadLogs).toHaveBeenCalledOnce();
        expect(tabs[4].focus).toHaveBeenCalledOnce();
        for (const tab of tabs) {
            const active = tab.id === "tabBtnLogs";
            const panel = panels.get(tab.getAttribute())!;
            expect(panel.setAttribute).toHaveBeenCalledWith("role", "tabpanel");
            expect(panel.setAttribute).toHaveBeenCalledWith("aria-labelledby", tab.id);
            expect(tab.tabIndex).toBe(active ? 0 : -1);
            expect(tab.setAttribute).toHaveBeenLastCalledWith("aria-selected", String(active));
            expect(panel.classList.toggle).toHaveBeenLastCalledWith("active", active);
        }
    });
});
