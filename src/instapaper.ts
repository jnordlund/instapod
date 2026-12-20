import { responseError, serviceError } from "./provider.js";
import OAuth from "oauth-1.0a";
import { createHmac } from "node:crypto";
import type {
    InstapaperConfig,
    InstapaperBookmark,
    OAuthToken,
} from "./types.js";

const BASE_URL = "https://www.instapaper.com";
const AUTH_URL = `${BASE_URL}/api/1/oauth/access_token`;
const AUTH_TIMEOUT_MS = 15_000;
const API_TIMEOUT_MS = 30_000;

export class InstapaperClient {
    private oauth: OAuth;
    private token: OAuthToken | null = null;
    private config: InstapaperConfig;

    constructor(config: InstapaperConfig) {
        this.config = config;
        this.oauth = new OAuth({
            consumer: {
                key: config.consumer_key,
                secret: config.consumer_secret,
            },
            signature_method: "HMAC-SHA1",
            hash_function(baseString, key) {
                return createHmac("sha1", key).update(baseString).digest("base64");
            },
        });
    }

    /**
     * Authenticate via xAuth to obtain an access token.
     * Instapaper uses xAuth (username/password → OAuth token).
     */
    async authenticate(): Promise<void> {
        if (this.token) return;

        const responseText = await this.post(AUTH_URL, {
            x_auth_username: this.config.username,
            x_auth_password: this.config.password,
            x_auth_mode: "client_auth",
        }, response => response.text());
        const params = new URLSearchParams(responseText);

        this.token = {
            token: params.get("oauth_token") ?? "",
            tokenSecret: params.get("oauth_token_secret") ?? "",
        };
    }

    /**
     * Get bookmarks, optionally filtered by folder_id or tag.
     * Note: tag is only used if folder_id is NOT specified.
     */
    async getBookmarks(options?: {
        folderId?: string;
        tag?: string;
    }): Promise<InstapaperBookmark[]> {
        await this.authenticate();

        const url = `${BASE_URL}/api/1/bookmarks/list`;
        const params: Record<string, string> = { limit: "500" };
        if (options?.folderId) {
            params.folder_id = options.folderId;
        } else if (options?.tag) {
            params.tag = options.tag;
        }

        const data = await this.post<InstapaperBookmark[]>(url, params, response => response.json());

        // The API returns a mix of types; filter to bookmarks only
        return data.filter((item) => item.type === "bookmark");
    }

    /**
     * Get the full HTML text of a bookmark.
     */
    async getBookmarkText(bookmarkId: string): Promise<string> {
        await this.authenticate();

        const url = `${BASE_URL}/api/1/bookmarks/get_text`;
        return this.post(url, { bookmark_id: bookmarkId }, response => response.text());
    }

    /**
     * List all folders (used to map tag names → folder IDs).
     */
    async listFolders(): Promise<Array<{ folder_id: number; title: string }>> {
        await this.authenticate();

        const url = `${BASE_URL}/api/1/folders/list`;
        return this.post(url, undefined, response => response.json());
    }

    private async post<T>(
        url: string,
        params: Record<string, string> | undefined,
        read: (response: Response) => Promise<T>
    ): Promise<T> {
        const requestData = {
            url,
            method: "POST" as const,
            data: params ?? {},
        };
        const tokenData = this.token
            ? { key: this.token.token, secret: this.token.tokenSecret }
            : undefined;

        const headers = this.oauth.toHeader(
            this.oauth.authorize(requestData, tokenData)
        );

        const body = params ? new URLSearchParams(params).toString() : undefined;

        const authenticating = url === AUTH_URL;
        const timeout = AbortSignal.timeout(authenticating ? AUTH_TIMEOUT_MS : API_TIMEOUT_MS);
        try {
            const response = await fetch(url, {
                method: "POST",
                headers: {
                    ...headers,
                    "Content-Type": "application/x-www-form-urlencoded",
                },
                body,
                signal: timeout,
            });
            if (!response.ok) {
                // A single bookmark can be restricted even when the account is fine.
                if (response.status === 403 && url.endsWith("/get_text")) {
                    await response.body?.cancel();
                    throw new Error("Instapaper article access denied (403)");
                }
                throw await responseError(response, authenticating
                    ? "Instapaper authentication failed"
                    : `Instapaper API request failed (${response.status})`);
            }
            // Keep the deadline and error handling active through the entire body read.
            return await read(response);
        } catch (error) {
            if (timeout.aborted) {
                const operation = authenticating ? "authentication" : "API request";
                throw serviceError(`Instapaper ${operation} timed out`, 408);
            }
            if (error instanceof TypeError) throw serviceError("Instapaper connection failed", 503);
            throw error;
        }
    }
}
