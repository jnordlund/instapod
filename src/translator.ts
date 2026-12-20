import type { ProviderCalls } from "./provider-calls.js";
import { checkProvider, checkingImport, providerRequest, ProviderError, responseError, serviceError } from "./provider.js";
import { franc } from "franc-min";
import type { TranslationConfig } from "./types.js";
import { splitText } from "./tts-text.js";
import {
    DEFAULT_TEXT_PROMPT_TEMPLATE,
    DEFAULT_TITLE_PROMPT_TEMPLATE,
    resolveTranslationPrompt,
} from "./translation-prompts.js";

/** ISO‑639‑3 codes for common target language names. */
const LANG_NAME_TO_CODE: Record<string, string> = {
    svenska: "swe",
    swedish: "swe",
    english: "eng",
    engelska: "eng",
    deutsch: "deu",
    tyska: "deu",
    french: "fra",
    franska: "fra",
    spanish: "spa",
    spanska: "spa",
    norwegian: "nor",
    norska: "nor",
    danish: "dan",
    danska: "dan",
};

const MAX_CHARS_PER_CHUNK = 12_000; // ~4 000 tokens
const MAX_SPLIT_DEPTH = 3; // At most 15 segments per original chunk, including truncated attempts.

interface ChatCompletion {
    choices?: Array<{
        finish_reason?: unknown;
        message?: { content?: unknown };
    }>;
}

/**
 * Detect language using franc-min. Returns ISO‑639‑3 code.
 */
export function detectLanguage(text: string): string {
    return franc(text);
}

/**
 * Translate text via an OpenAI-compatible chat completions API.
 * Skips translation if the text is already in the target language.
 */
export async function translateText(
    text: string,
    config: TranslationConfig,
    calls?: ProviderCalls,
): Promise<string> {
    if (config.skip_if_same) {
        const detected = detectLanguage(text);
        const targetCode =
            LANG_NAME_TO_CODE[config.target_language.toLowerCase()] ?? "";
        if (detected === targetCode) {
            return text;
        }
    }

    const chunks = splitText(text, MAX_CHARS_PER_CHUNK);
    const translated: string[] = [];

    for (const chunk of chunks) {
        checkProvider("translation");
        const segment = translateSegment(chunk, config, false);
        translated.push(await (calls ? calls.track("openai", segment) : segment));
    }

    return translated.join("\n\n");
}

/**
 * Translate a title, keeping the title prompt even when a length limit forces a split.
 */
export async function translateTitle(
    title: string,
    config: TranslationConfig,
    calls?: ProviderCalls,
): Promise<string> {
    if (config.skip_if_same) {
        const detected = detectLanguage(title);
        const targetCode =
            LANG_NAME_TO_CODE[config.target_language.toLowerCase()] ?? "";
        if (detected === targetCode) {
            return title;
        }
    }
    checkProvider("translation");
    const segment = translateSegment(title, config, true);
    return calls ? calls.track("openai", segment) : segment;
}

export async function testTranslationConfig(
    config: TranslationConfig
): Promise<string> {
    const url = `${config.api_base.replace(/\/$/, "")}/chat/completions`;
    const response = await fetch(url, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${config.api_key}`,
        },
        body: JSON.stringify({
            model: config.model,
            messages: [
                {
                    role: "user",
                    content: "Reply with exactly: Instapod OK",
                },
            ],
            temperature: 0,
        }),
        signal: AbortSignal.timeout(15_000),
    });

    if (!response.ok) {
        throw await responseError(response, `Translation API error (${response.status})`);
    }

    const data = (await response.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
    };
    const content = data.choices?.[0]?.message?.content?.trim();
    if (!content) {
        throw new Error("Translation API returned no message content");
    }
    return content;
}

async function translateSegment(
    text: string,
    config: TranslationConfig,
    isTitle: boolean,
    depth = 0
): Promise<string> {
    const data = await providerRequest("translation", () => callChatCompletions(text, config, isTitle));
    const choice = Array.isArray(data?.choices) ? data.choices[0] : undefined;
    if (!choice) throw new Error("Translation API returned no choice");
    if (choice.finish_reason === "length") {
        if (depth >= MAX_SPLIT_DEPTH || text.length <= 2) {
            throw new Error("Translation API reached its length limit and could not complete the translation");
        }
        // Use the shared splitter's first safe boundary and keep the remainder as one segment.
        const [left] = splitText(text, Math.ceil(text.length / 2));
        const right = text.slice(left.length);
        const first = await translateSegment(left, config, isTitle, depth + 1);
        const second = await translateSegment(right, config, isTitle, depth + 1);
        return [first, second].join(isTitle ? " " : "\n\n");
    }
    if (choice.finish_reason !== undefined && choice.finish_reason !== "stop") {
        throw new Error("Translation API returned an incomplete translation");
    }
    const content = choice.message?.content;
    if (typeof content !== "string" || !/[^\s\p{Cf}\p{Cc}]/u.test(content)) {
        throw new Error("Translation API returned empty or invalid message content");
    }
    return content.trim();
}

async function callChatCompletions(
    text: string,
    config: TranslationConfig,
    isTitle: boolean
): Promise<ChatCompletion | null> {
    const systemPrompt = resolveTranslationPrompt(
        isTitle ? config.title_prompt : config.text_prompt,
        config.target_language,
        isTitle ? DEFAULT_TITLE_PROMPT_TEMPLATE : DEFAULT_TEXT_PROMPT_TEMPLATE
    );

    const url = `${config.api_base.replace(/\/$/, "")}/chat/completions`;

    for (let attempt = 0; attempt < 3; attempt++) {
        let status: number | undefined;
        try {
            const response = await fetch(url, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Authorization: `Bearer ${config.api_key}`,
                },
                body: JSON.stringify({
                    model: config.model,
                    messages: [
                        { role: "system", content: systemPrompt },
                        { role: "user", content: text },
                    ],
                    temperature: 0.3,
                }),
                signal: AbortSignal.timeout(120_000), // 120s timeout
            });

            if (!response.ok) {
                // Providers can echo the article or credentials in an error response.
                status = response.status;
                const failure = await responseError(response, `Translation API error (${status})`);
                if (failure instanceof ProviderError && (checkingImport() || failure.issue.retryAt === null || response.headers.has("retry-after"))) throw failure;
            } else {
                return await response.json();
            }
        } catch (err) {
            if (err instanceof ProviderError) throw err;
            if (checkingImport() && !(err instanceof SyntaxError)) throw serviceError("Translation connection failed", 503);
            if (err instanceof SyntaxError) throw new Error("Translation API returned invalid JSON");
        }
        const reason = status ? `HTTP ${status}` : "connection or response error";
        console.error(`[translator] Attempt ${attempt + 1} failed (${reason})`);
        if (status && status >= 400 && status < 500 && ![408, 429].includes(status)) {
            throw new Error(`Translation API error (${status})`);
        }
        if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 1000 * 2 ** attempt));
    }
    throw new Error("Translation failed after 3 attempts");
}
