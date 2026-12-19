import { describe, it, expect } from "vitest";
import { parseArticle } from "../src/parser.js";

describe("parseArticle", () => {
    it("converts HTML to plain text", () => {
        const result = parseArticle(
            "123",
            "Test Title",
            "https://example.com/article",
            "<p>Hello <strong>world</strong>. This is a test.</p>"
        );

        expect(result.body).toContain("Hello world");
        expect(result.body).toContain("This is a test");
    });

    it("builds intro with source domain", () => {
        const result = parseArticle(
            "123",
            "My Article",
            "https://www.example.com/path",
            "<p>Body text</p>"
        );

        expect(result.introText).toBe("En artikel från example.com. My Article.");
        expect(result.source).toBe("example.com");
    });

    it("builds intro without source when empty", () => {
        const result = parseArticle("123", "My Article", "", "<p>Body</p>");

        expect(result.introText).toBe("My Article.");
        expect(result.source).toBe("");
    });

    it.each([
        ["sv-SE", "En artikel från example.com. Title."],
        [" Svenska ", "En artikel från example.com. Title."],
        ["EN_GB", "An article from example.com. Title."],
        ["engelska", "An article from example.com. Title."],
        ["ja", "example.com. Title."],
    ])("formats the spoken introduction in %s", (language, expected) => {
        const result = parseArticle("123", "Title", "https://www.example.com/path", "<p>Body</p>", language);
        expect(result.introText).toBe(expected);
        expect(result.fullText).toBe(`${expected}\n\nBody`);
    });

    it.each([
        ["empty HTML", ""],
        ["whitespace", "  \t\n "],
        ["blank paragraphs", "<p>&nbsp;<br>&#8203;&shy;</p>"],
        ["non-article markup", "<!-- comment --><style>p { color: red }</style><script>1</script>"],
        ["linked image", '<figure><a href="/page"><img src="photo.jpg" alt="Photo"></a></figure>'],
        ["image with page metadata", '<head><title>Page title</title></head><img src="photo.jpg">'],
        ["inline image", "<svg><title>Diagram</title><desc>Image metadata</desc></svg>"],
        ["image gallery", '<ol><li><img src="a.jpg"></li><li><img src="b.jpg"></li></ol><hr>'],
    ])("rejects %s even with a non-empty introduction", (_name, html) => {
        expect(() => parseArticle("123", "Title", "source", html)).toThrow(/empty article body/i);
    });

    it("keeps the normal formatting of text alongside images", () => {
        const html = '<ol><li><img src="photo.jpg">Text</li></ol>';
        expect(parseArticle("123", "Title", "source", html).body).toBe("1. Text");
    });

    it("strips www. from source URLs", () => {
        const result = parseArticle(
            "123",
            "T",
            "https://www.nytimes.com/article",
            "<p>x</p>"
        );

        expect(result.source).toBe("nytimes.com");
    });

    it("combines intro and body in fullText", () => {
        const result = parseArticle(
            "123",
            "Title",
            "https://example.com",
            "<p>Body here</p>"
        );

        expect(result.fullText).toMatch(
            /^En artikel från example\.com\. Title\.\n\nBody here$/
        );
    });
});
