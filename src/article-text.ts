/** Translation targets can be language names, while RSS commonly uses locale tags. */
export function articleSource(source: string, language: string, usage: "intro" | "description"): string {
    if (!source) return "";
    const code = language.trim().toLowerCase().split(/[-_]/, 1)[0];
    switch (code) {
        case "sv":
        case "swe":
        case "svenska":
        case "swedish":
            return usage === "intro" ? `En artikel från ${source}` : `Artikel från ${source}`;
        case "en":
        case "eng":
        case "english":
        case "engelska":
            return usage === "intro" ? `An article from ${source}` : `Article from ${source}`;
        default:
            return source;
    }
}

export function articleIntro(title: string, source: string, language: string): string {
    const attribution = articleSource(source, language, "intro");
    return attribution ? `${attribution}. ${title}.` : `${title}.`;
}
