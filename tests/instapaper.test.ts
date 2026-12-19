import { createServer } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InstapaperClient } from "../src/instapaper.js";

const credentials = { consumer_key: "key", consumer_secret: "secret", username: "test", password: "pass" };
const token = "oauth_token=access&oauth_token_secret=token-secret";

afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe("InstapaperClient", () => {
    it("signs each request, reuses the token and gives each call a fresh deadline", async () => {
        const request = vi.fn<typeof fetch>()
            .mockResolvedValueOnce(new Response(token))
            .mockResolvedValueOnce(Response.json([{ type: "user" }, { type: "bookmark", bookmark_id: 42 }]))
            .mockResolvedValueOnce(new Response("<p>Article</p>"))
            .mockResolvedValueOnce(Response.json([{ folder_id: 5, title: "Work" }]));
        vi.stubGlobal("fetch", request);
        const client = new InstapaperClient(credentials);

        expect(await client.getBookmarks({ tag: "news" })).toEqual([{ type: "bookmark", bookmark_id: 42 }]);
        expect(await client.getBookmarkText("42")).toBe("<p>Article</p>");
        expect(await client.listFolders()).toEqual([{ folder_id: 5, title: "Work" }]);
        expect(request).toHaveBeenCalledTimes(4);
        const requests = request.mock.calls.map(([, init]) => init!);
        expect(new URLSearchParams(String(requests[0].body)).get("x_auth_password")).toBe("pass");
        expect(requests[1].body).toBe("limit=500&tag=news");
        expect(requests[2].body).toBe("bookmark_id=42");
        for (const init of requests.slice(1)) {
            expect(new Headers(init.headers).get("authorization")).toContain('oauth_token="access"');
        }
        expect(requests.every(init => init.signal instanceof AbortSignal)).toBe(true);
        expect(new Set(requests.map(init => init.signal)).size).toBe(4);
    });

    it("stops a stalled authentication before headers and allows retry", async () => {
        const deadline = new AbortController();
        const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
        const request = vi.fn<typeof fetch>()
            .mockImplementationOnce((_url, init) => new Promise((_resolve, reject) => {
                init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason));
            }))
            .mockResolvedValueOnce(new Response(token));
        vi.stubGlobal("fetch", request);
        const client = new InstapaperClient(credentials);
        const pending = client.authenticate();
        deadline.abort();
        await expect(pending).rejects.toThrow("Instapaper authentication timed out");
        expect(timeout).toHaveBeenCalledWith(15_000);
        await client.authenticate();
        expect(request).toHaveBeenCalledTimes(2);
    });

    it.each([
        ["authenticate", (client: InstapaperClient) => client.authenticate()],
        ["getBookmarks", (client: InstapaperClient) => client.getBookmarks()],
        ["getBookmarkText", (client: InstapaperClient) => client.getBookmarkText("42")],
        ["listFolders", (client: InstapaperClient) => client.listFolders()],
    ] as const)("aborts a stalled %s body after receiving headers", async (method, call) => {
        const client = new InstapaperClient(credentials);
        if (method !== "authenticate") {
            vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response(token)));
            await client.authenticate();
            vi.unstubAllGlobals();
        }
        // Use a real fetch body, deliberately leaving the local HTTP response unfinished.
        const server = createServer((_req, res) => { res.write("partial"); });
        await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
        try {
            const address = server.address();
            if (!address || typeof address === "string") throw new Error("Missing test server address");
            const deadline = new AbortController();
            const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
            const localFetch = globalThis.fetch;
            vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
                const response = await localFetch(`http://127.0.0.1:${address.port}`, init);
                setImmediate(() => deadline.abort());
                return response;
            });
            await expect(call(client)).rejects.toThrow(method === "authenticate"
                ? "Instapaper authentication timed out" : "Instapaper API request timed out");
            expect(timeout).toHaveBeenCalledWith(method === "authenticate" ? 15_000 : 30_000);
        } finally {
            server.closeAllConnections();
            await new Promise<void>(resolve => server.close(() => resolve()));
        }
    });

    it("cancels HTTP errors without reading or logging the response body", async () => {
        const cancel = vi.fn();
        const errorBody = new ReadableStream({ cancel });
        const log = vi.spyOn(console, "error").mockImplementation(() => {});
        vi.stubGlobal("fetch", vi.fn()
            .mockResolvedValueOnce(new Response(token))
            .mockResolvedValueOnce(new Response(errorBody, { status: 503 })));
        await expect(new InstapaperClient(credentials).getBookmarks()).rejects.toThrow("Instapaper API request failed (503)");
        expect(cancel).toHaveBeenCalledOnce();
        expect(log).not.toHaveBeenCalled();
    });
});
