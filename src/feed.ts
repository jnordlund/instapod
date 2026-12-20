import { lstat } from "node:fs/promises";
import { join } from "node:path";
import type { AppConfig, ProcessedBookmark } from "./types.js";
import { articleSource } from "./article-text.js";
import { isAudioFilename } from "./audio.js";
import { getAudioUrl, getFeedUrl } from "./feed-access.js";

// Check the published files, including legacy episodes, without reading MP3 contents.
// Bound pending filesystem work even when a feed has thousands of episodes.
const STAT_BATCH_SIZE = 16;

async function getEnclosures(audioDir: string, episodes: ProcessedBookmark[]) {
    const enclosures: { episode: ProcessedBookmark; length: number }[] = [];
    for (let i = 0; i < episodes.length; i += STAT_BATCH_SIZE) {
        const batch = episodes.slice(i, i + STAT_BATCH_SIZE);
        const results = await Promise.all(batch.map(async episode => {
            // Only advertise filenames accepted by the audio route.
            if (!isAudioFilename(episode.filename)) return;
            try {
                const file = await lstat(join(audioDir, episode.filename));
                if (file.isFile() && file.size > 0) return { episode, length: file.size };
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
            }
        }));
        for (const result of results) {
            if (result) enclosures.push(result);
        }
    }
    return enclosures;
}

/**
 * Generate a valid RSS 2.0 podcast feed XML with iTunes namespace.
 */
export async function generateFeed(
    config: AppConfig,
    episodes: ProcessedBookmark[]
): Promise<string> {
    const baseUrl = config.server.base_url.replace(/\/$/, "");
    const feedUrl = getFeedUrl(config);

    const enclosures = await getEnclosures(join(config.data_dir, "audio"), episodes);
    const items = enclosures
        .map(({ episode: ep, length }) => {
            const audioUrl = getAudioUrl(config, ep.bookmarkId);
            const durationFormatted = formatDuration(ep.duration);
            const description = articleSource(ep.source, config.feed.language, "description") || ep.title;

            return `    <item>
      <title>${escapeXml(ep.title)}</title>
      <description>${escapeXml(description)}</description>
      <enclosure url="${escapeXml(audioUrl)}" length="${length}" type="audio/mpeg" />
      <guid isPermaLink="false">${escapeXml(ep.bookmarkId)}</guid>
      <pubDate>${new Date(ep.pubDate).toUTCString()}</pubDate>
      <itunes:author>${escapeXml(config.feed.author)}</itunes:author>
      <itunes:duration>${durationFormatted}</itunes:duration>
      <itunes:explicit>no</itunes:explicit>
    </item>`;
        })
        .join("\n");

    return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"
  xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd"
  xmlns:content="http://purl.org/rss/1.0/modules/content/"
  xmlns:atom="http://www.w3.org/2005/Atom">
  <channel>
    <title>${escapeXml(config.feed.title)}</title>
    <link>${escapeXml(baseUrl)}</link>
    <description>${escapeXml(config.feed.description)}</description>
    <language>${escapeXml(config.feed.language)}</language>
    <atom:link href="${escapeXml(feedUrl)}" rel="self" type="application/rss+xml" />
    <itunes:author>${escapeXml(config.feed.author)}</itunes:author>
    <itunes:summary>${escapeXml(config.feed.description)}</itunes:summary>
    <itunes:explicit>no</itunes:explicit>
    <itunes:category text="Technology" />${config.feed.image ? `
    <itunes:image href="${escapeXml(config.feed.image)}" />
    <image>
      <url>${escapeXml(config.feed.image)}</url>
      <title>${escapeXml(config.feed.title)}</title>
      <link>${escapeXml(baseUrl)}</link>
    </image>` : ""}
${items}
  </channel>
</rss>`;
}

function formatDuration(seconds: number): string {
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = seconds % 60;
    if (h > 0) {
        return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
    }
    return `${m}:${String(s).padStart(2, "0")}`;
}

function escapeXml(text: string): string {
    return text
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&apos;");
}
