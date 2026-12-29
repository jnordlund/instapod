import { Script } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { createAuthGuard, createIpFilter } from "../src/admin-auth.js";
import type { AppConfig } from "../src/types.js";

function page(mode: "login" | "setup" | "denied") {
    const guard = mode === "denied"
        ? createIpFilter(() => ({ admin: { allowed_cidrs: ["127.0.0.1"] } }) as AppConfig)
        : createAuthGuard(() => (mode === "login" ? { admin: { password: "configured" } } : {}) as AppConfig);
    let html = "";
    const res = { status: () => res, send: (body: string) => { html = body; } };
    guard({ headers: {}, ip: "192.0.2.1", method: "GET", originalUrl: "/admin" } as Parameters<typeof guard>[0],
        res as unknown as Parameters<typeof guard>[1], vi.fn());
    return html;
}

function form(mode: "login" | "setup") {
    const html = page(mode);
    const pw = { value: "first", setAttribute: vi.fn(), focus: vi.fn(), select: vi.fn(), addEventListener: vi.fn() };
    const pw2 = { ...pw, value: "second", focus: vi.fn() };
    const fields = { pw, pw2, error: { textContent: "" }, btn: {} };
    const document = { getElementById: (id: keyof typeof fields) => fields[id], querySelector: () => pw };
    const fetch = vi.fn();
    const handler = mode === "setup" ? "doSetup" : "doLogin";
    const submit = new Script(html.split("<script>")[1].split("</script>")[0] + handler)
        .runInNewContext({ document, fetch });
    return { html, fields, fetch, submit: () => submit({ preventDefault: vi.fn() }) };
}

describe("admin password forms", () => {
    it("keeps labels visible and returns focus to the confirmation on mismatch", async () => {
        const { html, fields, submit, fetch } = form("setup");
        expect(html).toContain('for="pw">New password');
        expect(html).toContain('for="pw2">Confirm password');
        expect(html.match(/autocomplete="new-password"/g)).toHaveLength(2);
        expect(html).toContain('aria-describedby="hint"');
        expect(html).toContain('role="alert"');
        await submit();
        expect(fields.error.textContent).toContain("do not match");
        expect(fields.pw2.focus).toHaveBeenCalledOnce();
        expect(fetch).not.toHaveBeenCalled();
    });

    it.each([401, 429])("announces login errors and flags only invalid credentials (%i)", async status => {
        const { html, fields, submit, fetch } = form("login");
        expect(html).toContain('for="pw">Admin password');
        expect(html).toContain('autocomplete="current-password" aria-describedby="error"');
        expect(html).toContain('role="alert"');
        fetch.mockResolvedValue({ status, ok: false, json: async () => ({ error: "Try again" }) });
        await submit();
        expect(fields.error.textContent).toBe("Try again");
        expect(fields.pw.focus).toHaveBeenCalledTimes(status === 401 ? 1 : 0);
        expect(fields.pw.setAttribute).toHaveBeenCalledTimes(status === 401 ? 1 : 0);
    });

    it("provides an access recovery route", () => {
        expect(page("denied")).toContain("ask your Instapod administrator");
    });
});
