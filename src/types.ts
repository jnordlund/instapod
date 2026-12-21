import type { ProviderPause } from "./provider.js";

// ── Shared types for Instapod ──

export interface InstapaperConfig {
    consumer_key: string;
    consumer_secret: string;
    username: string;
    password: string;
}

export interface FilterConfig {
    tags: string[];
}

export interface TranslationConfig {
    api_base: string;
    api_key: string;
    model: string;
    target_language: string;
    skip_if_same: boolean;
    title_prompt: string;
    text_prompt: string;
}

export interface TtsConfig {
    provider?: "edge-tts" | "openai";
    voice: string;
    rate: string;
    pitch: string;
    openai?: OpenAiTtsConfig;
}

export interface OpenAiTtsConfig {
    api_mode: "audio-chat" | "speech" | "realtime";
    api_base: string;
    api_key: string;
    model: string;
    voice: string;
    instructions: string;
    speed: number;
}

export interface SpotifyUploadConfig {
    enabled: boolean;
    cli_path: string;
    show_id?: string;
    new_show?: string;
    language: string;
    summary?: string;
    image_path?: string;
    wait_for_ready: boolean;
    episode_limit?: 30 | 60;
    auto_delete_oldest?: boolean;
}

export interface ScheduleConfig {
    cron: string;
    max_articles_per_run?: number;
}

export interface ServerConfig {
    port: number;
    base_url: string;
    trusted_proxies?: string[];
}

export interface FeedConfig {
    title: string;
    description: string;
    language: string;
    author: string;
    image?: string;
}

export interface FeedAccessConfig {
    enabled: boolean;
    token: string;
}

export interface AdminConfig {
    // Legacy YAML and password input from the admin form only.
    password?: string;
    password_hash?: string;
    allowed_cidrs?: string[];
    session_secret?: string;
}

export interface AppConfig {
    instapaper: InstapaperConfig;
    filters: FilterConfig;
    translation: TranslationConfig;
    tts: TtsConfig;
    spotify_upload?: SpotifyUploadConfig;
    schedule: ScheduleConfig;
    server: ServerConfig;
    feed: FeedConfig;
    feed_access: FeedAccessConfig;
    admin?: AdminConfig;
    data_dir: string;
}

export type OnboardingStepId =
    | "admin"
    | "instapaper"
    | "translation"
    | "tts"
    | "feed"
    | "first_run"
    | "spotify_optional";

export type OnboardingStepStatus = "complete" | "missing" | "blocked" | "optional";

export interface OnboardingStep {
    id: OnboardingStepId;
    label: string;
    status: OnboardingStepStatus;
    required: boolean;
    detail: string;
    action?: string;
}

export interface OnboardingStatus {
    runnable: boolean;
    blockingIssues: string[];
    steps: OnboardingStep[];
    feedUrl: string | null;
    firstRunComplete: boolean;
    episodeCount: number;
    lastRun: string | null;
}

// ── Article types ──

export interface ParsedArticle {
    bookmarkId: string;
    title: string;
    source: string;
    body: string;
    introText: string;
    fullText: string; // intro + body combined for TTS
}

// ── State types ──

export interface ProcessedBookmark {
    bookmarkId: string;
    title: string;
    source: string;
    originalUrl?: string;
    voice?: string;
    filename: string;
    legacyFilename?: string; // Last enclosure published before stable episode URLs.
    duration: number; // seconds
    pubDate: string;  // ISO 8601
    spotify?: SpotifyUploadState;
}

export interface SpotifyUploadState {
    uploading?: boolean;
    uploadedAt?: string;
    episodeId?: string;
    episodeUri?: string;
    showId?: string;
    readyStatus?: string;
    awaitingApproval?: boolean;
    removedAt?: string;
    error?: string;
    errorId?: string;
    errorHandledAt?: string;
}

export type DeletedBookmark = Pick<ProcessedBookmark, "bookmarkId" | "title" | "source" | "originalUrl" | "spotify"> & {
    deletedAt: string;
};

export type ImportRequest =
    | { kind: "startup" | "scheduled" | "manual" }
    | { kind: "retry"; runId: string }
    | { kind: "retry"; bookmarkId: string }
    | { kind: "reimport"; bookmarkId: string };

export type ImportStage = "fetch" | "parse" | "translate" | "narrate" | "save" | "spotify" | "approval";

export interface ImportIssue {
    bookmarkId: string;
    title: string;
    originalUrl?: string;
    stage: ImportStage;
}

export interface ArticleFailure extends ImportIssue {
    attempts: number;
    nextRetryAt: string | null; // null pauses imports until an explicit retry succeeds
}

export interface ImportRun {
    id: string;
    kind: ImportRequest["kind"];
    startedAt: string;
    finishedAt: string;
    status: "completed" | "partial" | "failed";
    found: number;
    imported: number;
    failed: number;
    waiting?: number;
    paused?: number;
    deferred?: number;
    providerDeferred?: Record<string, number>;
    issues: ImportIssue[];
    problem?: string;
}

export interface HealthHistory {
    lastSuccessfulCheck?: string;
    lastEpisodeCreated?: string;
    automaticOutcome?: "blocked" | "empty" | "created" | "held" | "partial" | "failed";
    consecutiveFailures?: number;
    providers?: import("./provider-calls.js").Observations;
    backup?: { lastSuccess?: string; failed: boolean };
}

export interface AppState {
    health?: HealthHistory;
    processedBookmarks: Record<string, ProcessedBookmark>;
    deletedBookmarks?: DeletedBookmark[];
    importHistory?: ImportRun[];
    providerPauses?: ProviderPause[];
    articleFailures?: Record<string, ArticleFailure>;
    lastRun: string | null; // ISO 8601
}

// ── Instapaper API types ──

export interface InstapaperBookmark {
    bookmark_id: number;
    title: string;
    url: string;
    description: string;
    hash: string;
    type: string;
}

export interface InstapaperFolder {
    folder_id: number;
    title: string;
    slug: string;
}

export interface OAuthToken {
    token: string;
    tokenSecret: string;
}
