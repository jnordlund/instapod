import {
    existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync,
    symlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearImportTranslation, pruneImportTranslations, translateForImport } from "../src/translation-cache.js";
import { DEFAULT_TEXT_PROMPT_TEMPLATE } from "../src/translation-prompts.js";
import type { TranslationConfig } from "../src/types.js";

const config: TranslationConfig = {
    api_base: "https://translate.example.test/v1",
    api_key: "private-token",
    model: "test-model",
    target_language: "svenska",
    skip_if_same: false,
    title_prompt: "Private prompt for {{target_language}}",
    text_prompt: "",
};
const input = { title: "Original title", body: "Original body", preserveTitle: false };
const translated = { title: "Rubrik", body: "Brödtext" };
const completion = (content: string) => Response.json({ choices: [{ message: { content } }] });
const source = (init: RequestInit) => JSON.parse(String(init.body)).messages[1].content;
const request = vi.fn(async (_url: string, init: RequestInit) =>
    completion(source(init) === input.title ? translated.title : translated.body));

let dir: string;
let cache: string;
const cacheFile = () => join(cache, readdirSync(cache)[0]);

beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "instapod-translation-"));
    cache = join(dir, "translation-cache");
    vi.stubGlobal("fetch", request);
});

afterEach(() => {
    vi.unstubAllGlobals();
    request.mockReset();
    rmSync(dir, { recursive: true, force: true });
});

it("reuses translations after a fresh module load, credential rotation and equivalent settings", async () => {
    expect(await translateForImport(dir, "1", input, config)).toEqual(translated);
    vi.resetModules();
    const restarted = await import("../src/translation-cache.js");
    expect(await restarted.translateForImport(dir, "1", input, {
        ...config, api_key: "rotated-token", api_base: config.api_base + "/",
        title_prompt: "Private prompt for svenska", text_prompt: DEFAULT_TEXT_PROMPT_TEMPLATE,
    })).toEqual(translated);
    expect(request).toHaveBeenCalledTimes(2);
});

it("keeps a completed title when the body fails and never reuses incomplete output", async () => {
    request.mockResolvedValueOnce(completion(translated.title)).mockResolvedValueOnce(completion(" "));
    await expect(translateForImport(dir, "1", input, config)).rejects.toThrow(/translation/i);
    expect(await translateForImport(dir, "1", input, config)).toEqual(translated);
    expect(request.mock.calls.map(([, init]) => source(init))).toEqual([input.title, input.body, input.body]);
});

it.each([
    ["title", { title: "Changed title" }, {}],
    ["body", { body: "Changed body" }, {}],
    ["model", {}, { model: "another-model" }],
    ["endpoint", {}, { api_base: "https://translate.example.test/v2" }],
    ["language", {}, { target_language: "danska" }],
    ["language detection", {}, { skip_if_same: true }],
    ["title prompt", {}, { title_prompt: "New title prompt" }],
    ["text prompt", {}, { text_prompt: "New text prompt" }],
] as const)("invalidates the entry after changing the %s", async (_name, text, settings) => {
    await translateForImport(dir, "1", input, config);
    request.mockClear();
    const changed = { ...input, ...text };
    await translateForImport(dir, "1", changed, { ...config, ...settings });
    expect(request.mock.calls.map(([, init]) => source(init))).toEqual([changed.title, changed.body]);
    expect(readdirSync(cache)).toHaveLength(1);
});

it("preserves an edited title during re-import even with a regular import in the cache", async () => {
    await translateForImport(dir, "1", input, config);
    const restored = { ...input, preserveTitle: true };
    for (let i = 0; i < 2; i++) {
        expect(await translateForImport(dir, "1", restored, config)).toEqual({ ...translated, title: input.title });
    }
    expect(request.mock.calls.map(([, init]) => source(init))).toEqual([input.title, input.body, input.body]);
    expect(readFileSync(cacheFile(), "utf8")).not.toContain(input.title);
});

it("keeps source, credentials and settings out of private translation files", async () => {
    const id = "../../private/bookmark";
    await translateForImport(dir, id, input, config);
    expect(readdirSync(dir)).toEqual(["translation-cache"]);
    expect(readdirSync(cache)).toEqual([expect.stringMatching(/^import-[a-f0-9]{64}\.json$/)]);
    expect(statSync(cache).mode & 0o777).toBe(0o700);
    expect(statSync(cacheFile()).mode & 0o777).toBe(0o600);
    const data = readFileSync(cacheFile(), "utf8");
    for (const value of [id, input.title, input.body, config.api_key, config.api_base, config.model, "Private prompt"]) {
        expect(data).not.toContain(value);
    }
});

it.each(["https://name:secret@example.test/v1", "https://example.test/v1?token=secret"])(
    "bypasses the cache for potentially credential-bearing endpoints (%#)", async api_base => {
        expect(await translateForImport(dir, "1", input, { ...config, api_base })).toEqual(translated);
        expect(existsSync(cache)).toBe(false);
    }
);

it("does not copy untranslated source text to disk when skipping the target language", async () => {
    const body = "Det här är en svensk text som inte behöver översättas till svenska.";
    const article = { ...input, body, preserveTitle: true };
    const options = { ...config, skip_if_same: true };
    await translateForImport(dir, "1", article, options);
    expect(await translateForImport(dir, "1", article, options)).toEqual({ title: input.title, body });
    expect(request).not.toHaveBeenCalled();
    expect(readFileSync(cacheFile(), "utf8")).not.toContain(body);
});

it("clears just the requested bookmark and ignores missing cache files", async () => {
    await clearImportTranslation(dir, "1");
    await pruneImportTranslations(dir);
    expect(existsSync(cache)).toBe(false);
    for (const id of ["1", "2"]) await translateForImport(dir, id, input, config);
    expect(request).toHaveBeenCalledTimes(4);
    await clearImportTranslation(dir, "1");
    await clearImportTranslation(dir, "1");
    expect(readdirSync(cache)).toHaveLength(1);
    await translateForImport(dir, "2", input, config);
    expect(request).toHaveBeenCalledTimes(4);
    await translateForImport(dir, "1", input, config);
    expect(request).toHaveBeenCalledTimes(6);
});

it("rejects expired entries without waiting for pruning and prunes only stale cache files", async () => {
    const old = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    await translateForImport(dir, "1", input, config);
    const first = cacheFile();
    utimesSync(first, old, old);
    await translateForImport(dir, "1", input, config);
    expect(request).toHaveBeenCalledTimes(4);
    await translateForImport(dir, "2", input, config);
    const temp = first + "." + "a".repeat(32) + ".tmp";
    const unrelated = join(cache, "notes.json");
    for (const path of [temp, unrelated]) writeFileSync(path, "old");
    for (const path of [first, temp, unrelated]) utimesSync(path, old, old);
    await pruneImportTranslations(dir);
    expect(existsSync(first)).toBe(false);
    expect(existsSync(temp)).toBe(false);
    expect(existsSync(unrelated)).toBe(true);
    await translateForImport(dir, "2", input, config);
    expect(request).toHaveBeenCalledTimes(6);
});

it("discards truncated JSON and altered translations, including valid-looking text", async () => {
    await translateForImport(dir, "1", input, config);
    const file = cacheFile();
    for (const broken of ["{", readFileSync(file, "utf8").replace(translated.body, "Corrupt")]) {
        writeFileSync(file, broken);
        expect(await translateForImport(dir, "1", input, config)).toEqual(translated);
    }
    expect(request).toHaveBeenCalledTimes(6);
});

it("bypasses translation and any existing entry when disabled", async () => {
    await translateForImport(dir, "1", input, config);
    expect(await translateForImport(dir, "1", input, { ...config, api_key: "" }))
        .toEqual({ title: input.title, body: input.body });
    expect(request).toHaveBeenCalledTimes(2);
});

it("continues without caching if the cache directory points into audio", async () => {
    const audio = join(dir, "audio");
    mkdirSync(audio, { mode: 0o700 });
    symlinkSync(audio, cache);
    expect(await translateForImport(dir, "1", input, config)).toEqual(translated);
    expect(readdirSync(audio)).toEqual([]);
});

it("keeps the translation and removes staging files if atomic publication fails", async () => {
    await translateForImport(dir, "1", input, config);
    const file = cacheFile();
    rmSync(file);
    mkdirSync(file);
    expect(await translateForImport(dir, "1", input, config)).toEqual(translated);
    await clearImportTranslation(dir, "1");
    expect(statSync(file).isDirectory()).toBe(true);
    expect(readdirSync(cache)).toHaveLength(1);
});
