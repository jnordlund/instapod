import { beforeEach, describe, it, expect } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "../src/server.js";
import { StateManager } from "../src/state.js";
import { ImportRunner } from "../src/scheduler.js";
import { generateFeed } from "../src/feed.js";
import type { AppConfig, ProcessedBookmark } from "../src/types.js";

const mockConfig: AppConfig = {
    instapaper: {
        consumer_key: "",
        consumer_secret: "",
        username: "",
        password: "",
    },
    filters: { tags: [] },
    translation: {
        api_base: "",
        api_key: "",
        model: "",
        target_language: "svenska",
        skip_if_same: true,
        title_prompt: "",
        text_prompt: "",
    },
    tts: { voice: "sv-SE-SofieNeural", rate: "+0%", pitch: "+0Hz" },
    schedule: { cron: "*/30 * * * *" },
    server: { port: 8080, base_url: "https://pod.example.com" },
    feed: {
        title: "Test Feed",
        description: "A test feed",
        language: "sv",
        author: "Tester",
    },
    feed_access: { enabled: false, token: "" },
    data_dir: "",
};

const mockEpisodes: ProcessedBookmark[] = [
    {
        bookmarkId: "1001",
        title: "First Article",
        source: "example.com",
        filename: "1001-first-article.mp3",
        duration: 125,
        pubDate: "2026-01-15T10:00:00Z",
    },
    {
        bookmarkId: "1002",
        title: "Second Article",
        source: "blog.dev",
        filename: "1002-second-article.mp3",
        duration: 340,
        pubDate: "2026-01-16T12:00:00Z",
    },
];

beforeEach(() => {
    const dir = mkdtempSync(join(tmpdir(), "instapod-feed-"));
    mockConfig.data_dir = dir;
    mkdirSync(join(dir, "audio"));
    writeFileSync(join(dir, "audio", mockEpisodes[0].filename), Buffer.alloc(1234));
    writeFileSync(join(dir, "audio", mockEpisodes[1].filename), Buffer.alloc(5678));
    return () => rmSync(dir, { recursive: true, force: true });
});

describe("generateFeed", () => {
    it("generates valid RSS XML", async () => {
        const xml = await generateFeed(mockConfig, mockEpisodes);

        expect(xml).toContain('<?xml version="1.0" encoding="UTF-8"?>');
        expect(xml).toContain('<rss version="2.0"');
        expect(xml).toContain("xmlns:itunes=");
    });

    it("includes channel metadata", async () => {
        const xml = await generateFeed(mockConfig, mockEpisodes);

        expect(xml).toContain("<title>Test Feed</title>");
        expect(xml).toContain("<description>A test feed</description>");
        expect(xml).toContain("<language>sv</language>");
    });

    it("uses actual byte lengths for legacy episodes without stored sizes", async () => {
        const xml = await generateFeed(mockConfig, mockEpisodes);

        expect(xml).toContain("<title>First Article</title>");
        expect(xml).toContain("<title>Second Article</title>");
        expect(xml).toContain('url="https://pod.example.com/audio/1001-first-article.mp3" length="1234" type="audio/mpeg"');
        expect(xml).toContain('url="https://pod.example.com/audio/1002-second-article.mp3" length="5678" type="audio/mpeg"');
    });

    it("skips missing, empty and invalid files and notices replacements on the next request", async () => {
        const audio = join(mockConfig.data_dir, "audio");
        const first = join(audio, mockEpisodes[0].filename);
        rmSync(first);
        writeFileSync(join(audio, "empty.mp3"), "");
        mkdirSync(join(audio, "directory.mp3"));
        writeFileSync(join(mockConfig.data_dir, "outside.mp3"), "unpublished");
        const episodes = [
            ...mockEpisodes,
            ...["empty.mp3", "directory.mp3", "../outside.mp3"].map(filename => ({ ...mockEpisodes[0], filename })),
        ];
        const xml = await generateFeed(mockConfig, episodes);
        expect(xml.match(/<item>/g)).toHaveLength(1);
        expect(xml).toContain("<title>Second Article</title>");

        writeFileSync(first, Buffer.alloc(4321));
        expect(await generateFeed(mockConfig, episodes)).toContain('length="4321"');
    });

    it.each([
        ["sv-SE", "Artikel från A &amp; B"],
        ["en-US", "Article from A &amp; B"],
        ["ja", "A &amp; B"],
    ])("uses the feed language %s for escaped item descriptions", async (language, expected) => {
        const xml = await generateFeed(
            { ...mockConfig, feed: { ...mockConfig.feed, language } },
            [{ ...mockEpisodes[0], source: "A & B" }, { ...mockEpisodes[1], source: "" }]
        );
        expect(xml).toContain(`<description>${expected}</description>`);
        expect(xml).toContain("<description>Second Article</description>");
    });

    it("uses tokenized feed and audio URLs when feed access is enabled", async () => {
        const xml = await generateFeed({
            ...mockConfig,
            feed_access: {
                enabled: true,
                token: "abc1234567890_xyz",
            },
        }, mockEpisodes);

        expect(xml).toContain(
            'href="https://pod.example.com/abc1234567890_xyz/feed"'
        );
        expect(xml).toContain(
            'url="https://pod.example.com/abc1234567890_xyz/audio/1001-first-article.mp3" length="1234"'
        );
    });

    it("formats duration correctly", async () => {
        const xml = await generateFeed(mockConfig, mockEpisodes);

        // 125s = 2:05
        expect(xml).toContain("<itunes:duration>2:05</itunes:duration>");
        // 340s = 5:40
        expect(xml).toContain("<itunes:duration>5:40</itunes:duration>");
    });

    it("escapes XML special characters", async () => {
        const episodes: ProcessedBookmark[] = [
            {
                bookmarkId: "999",
                title: 'Article with "quotes" & <tags>',
                source: "site.com",
                filename: mockEpisodes[0].filename,
                duration: 60,
                pubDate: "2026-01-15T10:00:00Z",
            },
        ];

        const xml = await generateFeed(mockConfig, episodes);

        expect(xml).toContain("&amp;");
        expect(xml).toContain("&lt;");
        expect(xml).toContain("&gt;");
        expect(xml).toContain("&quot;");
    });

    it("handles empty episodes list", async () => {
        const xml = await generateFeed(mockConfig, []);

        expect(xml).toContain("<channel>");
        expect(xml).not.toContain("<item>");
    });
});

it.each([false, true])("serves RSS without writing feed.xml (token protection %s)", async enabled => {
    const token = "abc1234567890_xyz";
    const config = { ...mockConfig, feed_access: { enabled, token } };
    const state = new StateManager(config.data_dir);
    state.addProcessed(mockEpisodes[0]);
    const app = createServer(config, state, new ImportRunner());
    const server = app.listen(0, "127.0.0.1");
    try {
        await new Promise<void>(resolve => server.once("listening", resolve));
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("Missing test server address");
        const baseUrl = `http://127.0.0.1:${address.port}${enabled ? "/" + token : ""}`;
        const response = await fetch(`${baseUrl}/feed`);
        expect(response.status).toBe(200);
        expect(response.headers.get("content-type")).toContain("application/rss+xml");
        const audio = await fetch(`${baseUrl}/audio/${mockEpisodes[0].filename}`, { method: "HEAD" });
        expect(audio.status).toBe(200);
        expect(await response.text()).toContain(`length="${audio.headers.get("content-length")}"`);
        expect(existsSync(join(config.data_dir, "feed.xml"))).toBe(false);
    } finally {
        await new Promise<void>(resolve => server.close(() => resolve()));
    }
});
