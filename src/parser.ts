import { compile } from "html-to-text";
import { articleIntro } from "./article-text.js";
import type { ParsedArticle } from "./types.js";

const HTML_TO_TEXT_OPTIONS = {
    wordwrap: false as false,
    preserveNewlines: true,
    selectors: [
        { selector: "a", options: { ignoreHref: true } },
        ...["head", "title", "img", "svg", "script", "style"].map(selector => ({ selector, format: "skip" })),
    ],
};

const convertBody = compile(HTML_TO_TEXT_OPTIONS);
// List numbers, bullets, quote prefixes and rules can survive even when every image was skipped.
const convertWithoutMarkers = compile({
    ...HTML_TO_TEXT_OPTIONS,
    selectors: [
        ...HTML_TO_TEXT_OPTIONS.selectors,
        ...["ol", "ul", "blockquote", "hr"].map(selector => ({ selector, format: "inline" })),
    ],
});

/**
 * Convert HTML article body to clean plain-text and build
 * a short intro sentence for TTS.
 */
export function parseArticle(
    bookmarkId: string,
    title: string,
    source: string,
    html: string,
    language = "sv"
): ParsedArticle {
    const body = convertBody(html).trim();
    const content = /<(?:ol|ul|blockquote|hr)\b/i.test(html) ? convertWithoutMarkers(html) : body;
    if (!/[^\s\p{Cf}\p{Cc}]/u.test(content)) {
        throw new Error("Empty article body after converting HTML to text");
    }

    const sourceName = cleanSource(source);
    const introText = articleIntro(title, sourceName, language);

    const fullText = `${introText}\n\n${body}`;

    return { bookmarkId, title, source: sourceName, body, introText, fullText };
}

/**
 * Best-effort extraction of a human-readable source name from a URL or string.
 */
function cleanSource(source: string): string {
    if (!source) return "";
    try {
        const url = new URL(source);
        // Remove www. prefix
        return url.hostname.replace(/^www\./, "");
    } catch {
        // Not a URL, return as-is
        return source;
    }
}
