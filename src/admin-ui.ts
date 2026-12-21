import type { Router } from "express";
import { readFile } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_TEXT_PROMPT_TEMPLATE, DEFAULT_TITLE_PROMPT_TEMPLATE } from "./translation-prompts.js";
import { TTS_VOICE_SUGGESTIONS } from "./tts-catalog.js";
import { DEFAULT_OPENAI_TTS } from "./tts-config.js";

const uiRoot = fileURLToPath(new URL("./admin-ui/", import.meta.url));

// Only shared defaults go in the page. Escape '<' so a prompt cannot end the script tag.
const defaults = JSON.stringify({
    DEFAULT_OPENAI_TTS,
    TTS_VOICE_SUGGESTIONS,
    DEFAULT_TITLE_PROMPT: DEFAULT_TITLE_PROMPT_TEMPLATE,
    DEFAULT_TEXT_PROMPT: DEFAULT_TEXT_PROMPT_TEMPLATE,
}).replaceAll("<", "\\u003c");

function renderAdminPage(template: string): string {
    const limitLocked = process.env.SPOTIFY_UPLOAD_EPISODE_LIMIT !== undefined;
    const autoDeleteLocked = process.env.SPOTIFY_UPLOAD_AUTO_DELETE_OLDEST !== undefined;
    return template
        .replace("{{spotifyLimitDisabled}}", limitLocked ? "disabled" : "")
        .replace("{{spotifyLimitHelp}}", limitLocked
            ? "Set by SPOTIFY_UPLOAD_EPISODE_LIMIT."
            : "Choose your plan. Spotify does not report it to Instapod.")
        .replace("{{spotifyAutoDeleteDisabled}}", autoDeleteLocked ? "disabled" : "")
        .replace("{{adminDefaults}}", () => defaults);
}

/** Register after the admin IP and session guards. */
export function registerAdminUi(router: Router): void {
    router.get("/admin", (_req, res, next) => {
        readFile(join(uiRoot, "index.html"), "utf8", (error, template) => {
            if (error) return next(error);
            res.set("Cache-Control", "private, no-store").type("html").send(renderAdminPage(template));
        });
    });

    for (const asset of ["admin.css", "admin.js", "imports.css", "imports.js", "audio-review.js", "health.js", "recovery.js"]) {
        router.get(`/admin/assets/${asset}`, (_req, res) => {
            res.set("Cache-Control", "private, no-store").sendFile(asset, { root: uiRoot });
        });
    }
}
