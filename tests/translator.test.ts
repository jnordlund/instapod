import { afterEach, describe, expect, it, vi } from "vitest";
import type { TranslationConfig } from "../src/types.js";
import {
    detectLanguage,
    translateText,
    translateTitle,
} from "../src/translator.js";
import {
    DEFAULT_TEXT_PROMPT_TEMPLATE,
    DEFAULT_TITLE_PROMPT_TEMPLATE,
} from "../src/translation-prompts.js";

const BASE_CONFIG: TranslationConfig = {
    api_base: "http://localhost:11434/v1",
    api_key: "sk-test",
    model: "gpt-4o-mini",
    target_language: "svenska",
    skip_if_same: false,
    title_prompt: DEFAULT_TITLE_PROMPT_TEMPLATE,
    text_prompt: DEFAULT_TEXT_PROMPT_TEMPLATE,
};

function completion(content: unknown, finishReason?: unknown): Response {
    return Response.json({ choices: [{ finish_reason: finishReason, message: { content } }] });
}

function mockSuccessfulFetch(responseText = "translated"): ReturnType<typeof vi.fn> {
    const mock = vi.fn().mockImplementation(async () => completion(responseText));
    vi.stubGlobal("fetch", mock);
    return mock;
}

function requestedTexts(fetchMock: ReturnType<typeof vi.fn>): string[] {
    return fetchMock.mock.calls.map(([, request]) => JSON.parse(request.body).messages[1].content);
}

function getSystemPrompt(fetchMock: ReturnType<typeof vi.fn>): string {
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
    const body = JSON.parse(String(init.body)) as {
        messages: Array<{ role: string; content: string }>;
    };
    return body.messages[0].content;
}

afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe("detectLanguage", () => {
    it("detects Swedish text", () => {
        const result = detectLanguage(
            "Det här är en lång svensk text som borde kunna detekteras korrekt av språkdetekteringsbiblioteket."
        );
        expect(result).toBe("swe");
    });

    it("detects English text", () => {
        const result = detectLanguage(
            "This is a long English text that should be detected correctly by the language detection library."
        );
        expect(result).toBe("eng");
    });
});

it("reports a rejected translation once without logging the provider's error body", async () => {
    const request = vi.fn(async () => new Response("private article text " + BASE_CONFIG.api_key, { status: 401 }));
    vi.stubGlobal("fetch", request);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(translateTitle("Article", BASE_CONFIG)).rejects.toThrow("Translation API error (401)");
    expect(request).toHaveBeenCalledOnce();
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/private article text|sk-test/);
});

it.each([408, 429, 503])("still retries transient HTTP %i during one translation", async status => {
    vi.useFakeTimers();
    try {
        const request = vi.fn().mockResolvedValueOnce(new Response("", { status })).mockResolvedValueOnce(completion("Success"));
        vi.stubGlobal("fetch", request);
        const translated = translateText("Article", BASE_CONFIG);
        await vi.advanceTimersByTimeAsync(1000);
        expect(await translated).toBe("Success");
        expect(request).toHaveBeenCalledTimes(2);
    } finally {
        vi.useRealTimers();
    }
});

describe("translateText", () => {
    it("skips translation when text is already in target language", async () => {
        const fetchMock = mockSuccessfulFetch();
        const text = "Det här är en svensk text som inte behöver översättas till svenska.";
        expect(await translateText(text, { ...BASE_CONFIG, skip_if_same: true })).toBe(text);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it.each([
        ["one oversized word", "a".repeat(36_001)],
        ["no punctuation", "a long sentence without punctuation ".repeat(1_000)],
        ["trailing text", "An opening. ".repeat(1_100) + "No final period"],
        ["punctuation and quotes", '?! “Really?!” she asked. "Yes..." '.repeat(700) + '”'],
        ["paragraphs", "  First.\n\nSecond?\r\n\r\n".repeat(700) + "  \nLast\n"],
        ["Unicode at the hard limit", "å".repeat(11_999) + "😀漢字".repeat(4_000) + "slut"],
    ])("sends all text exactly once in bounded requests for %s", async (_name, text) => {
        const fetchMock = mockSuccessfulFetch();
        let count = 0;
        fetchMock.mockImplementation(async () => ({
            ok: true, json: async () => ({ choices: [{ message: { content: String(++count) } }] }),
        }));

        const result = await translateText(text, BASE_CONFIG);
        const chunks = requestedTexts(fetchMock);
        expect(chunks.length).toBeGreaterThan(1);
        expect(chunks.join("")).toBe(text);
        for (const chunk of chunks) {
            expect(chunk.length).toBeGreaterThan(0);
            expect(chunk.length).toBeLessThanOrEqual(12_000);
            expect(chunk).not.toMatch(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/);
        }
        expect(result).toBe(chunks.map((_, index) => String(index + 1)).join("\n\n"));
    });

    it("uses configured text prompt and replaces {{target_language}}", async () => {
        const fetchMock = mockSuccessfulFetch("översatt text");

        await translateText("This is an English sentence.", {
            ...BASE_CONFIG,
            text_prompt: "Translate body to {{target_language}} and keep paragraphs.",
        });

        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(getSystemPrompt(fetchMock)).toBe(
            "Translate body to svenska and keep paragraphs."
        );
    });

    it("falls back to default text prompt when custom prompt is empty", async () => {
        const fetchMock = mockSuccessfulFetch("översatt text");

        await translateText("This is another English sentence.", {
            ...BASE_CONFIG,
            text_prompt: "",
        });

        const expectedDefault = DEFAULT_TEXT_PROMPT_TEMPLATE.replace(
            /\{\{\s*target_language\s*\}\}/g,
            "svenska"
        );

        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(getSystemPrompt(fetchMock)).toBe(expectedDefault);
    });
});

describe.each([
    ["body", translateText, "\n\n"],
    ["title", translateTitle, " "],
] as const)("%s translation responses", (_name, translate, separator) => {
    it("accepts non-blank text with stop or no finish_reason", async () => {
        const fetchMock = mockSuccessfulFetch("  legacy  ");
        fetchMock.mockResolvedValueOnce(completion("  klart  ", "stop"));
        expect(await translate("Original", BASE_CONFIG)).toBe("klart");
        expect(await translate("Original", BASE_CONFIG)).toBe("legacy");
    });

    it.each([
        ["blank content", () => completion(" \t\n", "stop")],
        ["invisible content", () => completion("\u200B\u200D")],
        ["missing content", () => completion(undefined)],
        ["non-string content", () => completion(["text"])],
        ["missing choice", () => Response.json({ choices: [] })],
        ["malformed choices", () => Response.json({ choices: { 0: { message: { content: "text" } } } })],
        ["invalid JSON", () => new Response("{")],
        ["filtered output", () => completion("partial", "content_filter")],
        ["tool calls", () => completion("partial", "tool_calls")],
        ["unfinished output", () => completion("partial", null)],
        ["unknown finish reason", () => completion("partial", "unknown")],
    ] as const)("rejects %s without retrying", async (_case, response) => {
        const fetchMock = mockSuccessfulFetch().mockResolvedValueOnce(response());
        await expect(translate("Original", BASE_CONFIG)).rejects.toThrow(/translation/i);
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("discards truncated output and translates smaller Unicode-safe segments in order", async () => {
        const text = "abc😀def";
        const fetchMock = mockSuccessfulFetch()
            .mockResolvedValueOnce(completion("discard", "length"))
            .mockResolvedValueOnce(completion("first", "stop"))
            .mockResolvedValueOnce(completion("second"));

        expect(await translate(text, BASE_CONFIG)).toBe(["first", "second"].join(separator));
        const [original, ...parts] = requestedTexts(fetchMock);
        expect(original).toBe(text);
        expect(parts).toHaveLength(2);
        expect(parts.join("")).toBe(text);
        for (const part of parts) {
            expect(part.length).toBeGreaterThan(0);
            expect(part.length).toBeLessThan(text.length);
            expect(part).not.toMatch(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/);
        }
        const prompts = fetchMock.mock.calls.map(([, request]) => JSON.parse(request.body).messages[0].content);
        expect(prompts).toEqual([prompts[0], prompts[0], prompts[0]]);
    });

    it("bounds length retries and fails instead of returning partial text", async () => {
        const fetchMock = mockSuccessfulFetch().mockImplementation(async () => completion("cut off", "length"));
        await expect(translate("x".repeat(12_000), BASE_CONFIG)).rejects.toThrow(/length/i);
        expect(fetchMock).toHaveBeenCalledTimes(4);
    });

    it("does not split a single code point", async () => {
        const fetchMock = mockSuccessfulFetch().mockResolvedValueOnce(completion("cut off", "length"));
        await expect(translate("😀", BASE_CONFIG)).rejects.toThrow(/length/i);
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });
});

it("keeps earlier body chunks and retries only the truncated segment in source order", async () => {
    const first = "a".repeat(12_000);
    const last = "one two three four";
    const fetchMock = mockSuccessfulFetch()
        .mockResolvedValueOnce(completion("A"))
        .mockResolvedValueOnce(completion("", "length"))
        .mockResolvedValueOnce(completion("cut", "length"))
        .mockResolvedValueOnce(completion("B"))
        .mockResolvedValueOnce(completion("C"))
        .mockResolvedValueOnce(completion("D"));
    expect(await translateText(first + last, BASE_CONFIG)).toBe("A\n\nB\n\nC\n\nD");
    expect(requestedTexts(fetchMock)).toEqual([first, last, "one two ", "one ", "two ", "three four"]);
});

it("stops a split translation if a child response is invalid", async () => {
    const fetchMock = mockSuccessfulFetch()
        .mockResolvedValueOnce(completion("cut", "length"))
        .mockResolvedValueOnce(completion("   "));
    await expect(translateText("first second", BASE_CONFIG)).rejects.toThrow(/translation/i);
    expect(fetchMock).toHaveBeenCalledTimes(2);
});

describe("translateTitle", () => {
    it("uses configured title prompt and replaces {{target_language}}", async () => {
        const fetchMock = mockSuccessfulFetch("översatt titel");

        await translateTitle("My title", {
            ...BASE_CONFIG,
            title_prompt: "Translate title to {{target_language}} only.",
        });

        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(getSystemPrompt(fetchMock)).toBe(
            "Translate title to svenska only."
        );
    });

    it("falls back to default prompt when custom prompt is empty", async () => {
        const fetchMock = mockSuccessfulFetch("översatt titel");

        await translateTitle("Another title", {
            ...BASE_CONFIG,
            title_prompt: "   ",
        });

        const expectedDefault = DEFAULT_TITLE_PROMPT_TEMPLATE.replace(
            /\{\{\s*target_language\s*\}\}/g,
            "svenska"
        );

        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(getSystemPrompt(fetchMock)).toBe(expectedDefault);
    });
});
