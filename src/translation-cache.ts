import type { ProviderCalls } from "./provider-calls.js";
import { createHash, randomBytes } from "node:crypto";
import { lstat, mkdir, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
    DEFAULT_TEXT_PROMPT_TEMPLATE,
    DEFAULT_TITLE_PROMPT_TEMPLATE,
    resolveTranslationPrompt,
} from "./translation-prompts.js";
import { translateText, translateTitle } from "./translator.js";
import type { TranslationConfig } from "./types.js";

const MAX_AGE = 7 * 24 * 60 * 60 * 1000;
const CACHE_FILE = /^import-[a-f0-9]{64}\.json(?:\.[a-f0-9]{32}\.tmp)?$/;

interface ImportText { title: string; body: string; preserveTitle: boolean }
interface CacheFile { path: string; key: string }

// null means the source was unchanged. An absent body means translation is still pending.
interface Entry { title: string | null; body?: string | null }

function hash(value: unknown): string {
    return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function filename(bookmarkId: string): string {
    return `import-${hash(bookmarkId)}.json`;
}

async function cacheDirectory(dataDir: string, create = false): Promise<string | undefined> {
    if (!dataDir) return;
    const dir = join(dataDir, "translation-cache");
    try {
        if (create) await mkdir(dir, { recursive: true, mode: 0o700 });
        const info = await lstat(dir);
        if (info.isDirectory() && !(info.mode & 0o077)) return dir;
    } catch { /* The cache is optional, including on read-only storage. */ }
}

function cacheKey(bookmarkId: string, input: ImportText, config: TranslationConfig): string | undefined {
    const url = `${config.api_base.replace(/\/$/, "")}/chat/completions`;
    if (!URL.canParse(url)) return;
    const endpoint = new URL(url);
    // Avoid keying on credentials in non-standard base URLs.
    if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash) return;
    const language = config.target_language;
    return hash([
        1, bookmarkId, input.title, input.body, input.preserveTitle,
        endpoint.href, config.model, language, config.skip_if_same,
        resolveTranslationPrompt(config.title_prompt, language, DEFAULT_TITLE_PROMPT_TEMPLATE),
        resolveTranslationPrompt(config.text_prompt, language, DEFAULT_TEXT_PROMPT_TEMPLATE),
    ]);
}

function validPart(value: unknown): value is string | null {
    return value === null || (typeof value === "string" && /[^\s\p{Cf}\p{Cc}]/u.test(value));
}

async function readEntry({ path, key }: CacheFile): Promise<Entry | undefined> {
    try {
        const info = await lstat(path);
        if (!info.isFile() || (info.mode & 0o077) || Date.now() - info.mtimeMs >= MAX_AGE) return;
        const { title, body, digest } = JSON.parse(await readFile(path, "utf8"));
        if (!validPart(title) || (body !== undefined && !validPart(body))) return;
        // Bind the result to this exact request and reject damaged but parseable JSON.
        if (digest === hash([key, { title, body }])) return { title, body };
    } catch { /* Missing or unreadable entries are cache misses. */ }
}

async function writeEntry({ path, key }: CacheFile, entry: Entry): Promise<void> {
    const temp = `${path}.${randomBytes(16).toString("hex")}.tmp`;
    try {
        const data = JSON.stringify({ ...entry, digest: hash([key, entry]) });
        await writeFile(temp, data, { mode: 0o600, flag: "wx" });
        await rename(temp, path);
    } catch {
        await unlink(temp).catch(() => {});
    }
}

export async function translateForImport(
    dataDir: string, bookmarkId: string, input: ImportText, config: TranslationConfig, calls?: ProviderCalls,
): Promise<{ title: string; body: string }> {
    if (!config.api_key) return { title: input.title, body: input.body };
    const key = cacheKey(bookmarkId, input, config);
    const dir = key && await cacheDirectory(dataDir, true);
    const file = dir && key ? { path: join(dir, filename(bookmarkId)), key } : undefined;
    const cached = file && await readEntry(file);
    const entry: Entry = cached ?? { title: null };
    if (!cached && !input.preserveTitle) {
        const title = await translateTitle(input.title, config, calls);
        entry.title = title === input.title ? null : title;
        if (file) await writeEntry(file, entry);
    }
    if (entry.body === undefined) {
        const body = await translateText(input.body, config, calls);
        entry.body = body === input.body ? null : body;
        if (file) await writeEntry(file, entry);
    }
    return { title: entry.title ?? input.title, body: entry.body ?? input.body };
}

export async function clearImportTranslation(dataDir: string, bookmarkId: string): Promise<void> {
    const dir = await cacheDirectory(dataDir);
    if (dir) await unlink(join(dir, filename(bookmarkId))).catch(() => {});
}

export async function pruneImportTranslations(dataDir: string): Promise<void> {
    const dir = await cacheDirectory(dataDir);
    if (!dir) return;
    const cutoff = Date.now() - MAX_AGE;
    for (const name of await readdir(dir).catch(() => [])) {
        if (!CACHE_FILE.test(name)) continue;
        const file = join(dir, name);
        const info = await lstat(file).catch(() => undefined);
        if (info?.isFile() && info.mtimeMs <= cutoff) await unlink(file).catch(() => {});
    }
}
