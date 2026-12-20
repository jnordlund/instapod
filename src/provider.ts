import { AsyncLocalStorage } from "node:async_hooks";
import type { StateManager } from "./state.js";

export const services = ["instapaper", "translation", "edge-tts", "openai"] as const;
export type Service = typeof services[number];
const reasons = ["credentials", "quota", "rate-limit", "outage"] as const;
export interface ProviderIssue {
    reason: typeof reasons[number];
    retryAt: string | null;
}
export interface ProviderPause extends ProviderIssue {
    service: Service;
    deferred: number;
}

export function validPause(value: ProviderPause): boolean {
    return !!value && services.includes(value.service) && reasons.includes(value.reason)
        && (value.retryAt === null || (typeof value.retryAt === "string" && Number.isFinite(Date.parse(value.retryAt))))
        && Number.isSafeInteger(value.deferred) && value.deferred >= 0;
}

// Only these safe fields cross the TTS process boundary or go into the library.
export class ProviderError extends Error {
    constructor(message: string, readonly issue: ProviderIssue) { super(message); }
}

export function serviceError(message: string, status: number, retryAfter?: string | null, code?: string): Error {
    if (status === 402 || code === "insufficient_quota" || code === "billing_hard_limit_reached") {
        return new ProviderError(message, { reason: "quota", retryAt: null });
    }
    if (status === 401 || status === 403) return new ProviderError(message, { reason: "credentials", retryAt: null });
    if (status !== 408 && status !== 429 && (status < 500 || status >= 600)) return new Error(message);
    const time = retryAfter && /^\d+$/.test(retryAfter)
        ? Date.now() + Number(retryAfter) * 1000 : Date.parse(retryAfter ?? "");
    const next = time > Date.now() && Number.isFinite(new Date(time).getTime()) ? time : Date.now() + 5 * 60_000;
    return new ProviderError(message, { reason: status === 429 ? "rate-limit" : "outage", retryAt: new Date(next).toISOString() });
}

export async function responseError(response: Response, message: string): Promise<Error> {
    let code: string | undefined;
    // Quota and throttling often share status 429. Never retain the response text.
    if (response.status === 429) {
        try {
            const error = (await response.json())?.error;
            code = error?.code ?? error?.type;
        } catch { /* Non-JSON throttle. */ }
    } else await response.body?.cancel().catch(() => {});
    return serviceError(message, response.status, response.headers.get("retry-after"), code);
}

export class DeferredProvider extends Error {
    constructor(readonly service: Service) { super("Import deferred by " + service); }
}

// A run spans multiple async workers. Check at the actual request boundary so a
// cache hit or an article in the target language can bypass a translation pause.
const context = new AsyncLocalStorage<ProviderChecks>();
export function checkingImport(): boolean { return !!context.getStore(); }

export function checkProvider(service: Service): void {
    context.getStore()?.check(service);
}

export async function providerRequest<T>(service: Service, request: () => Promise<T>): Promise<T> {
    const checks = context.getStore();
    if (!checks) return request();
    checks.check(service);
    try {
        const value = await request();
        checks.success(service);
        return value;
    } catch (error) {
        if (!(error instanceof ProviderError)) throw error;
        checks.pause(service, error.issue);
        throw new DeferredProvider(service);
    }
}

export class ProviderChecks {
    private readonly paused = new Map<Service, ProviderPause>();
    private readonly stopped = new Set<Service>();
    private readonly counts = new Map<Service, number>();

    constructor(private state: StateManager, private probe?: Service) {
        for (const pause of state.getProviderPauses()) this.paused.set(pause.service, pause);
    }

    run<T>(fn: () => Promise<T>): Promise<T> { return context.run(this, fn); }
    // Limit recovery to one worker until a previously blocked service responds.
    get recovering() { return this.paused.size > 0; }

    check(service: Service) {
        const pause = this.paused.get(service);
        if (!pause) return;
        if (this.stopped.has(service) || (pause.retryAt === null
            ? this.probe !== service : Date.parse(pause.retryAt) > Date.now())) {
            throw new DeferredProvider(service);
        }
    }

    success(service: Service) {
        if (this.stopped.has(service) || !this.paused.has(service)) return;
        this.state.setProviderPause(service, undefined);
        this.paused.delete(service);
    }

    pause(service: Service, issue: ProviderIssue) {
        const current = this.paused.get(service);
        if (this.stopped.has(service) && current && (current.retryAt === null ||
            (issue.retryAt && Date.parse(issue.retryAt) <= Date.parse(current.retryAt)))) return;
        this.stopped.add(service);
        const pause = { service, ...issue, deferred: current?.deferred ?? 0 };
        this.paused.set(service, pause);
        this.state.setProviderPause(service, pause);
    }

    defer(service: Service) {
        this.counts.set(service, (this.counts.get(service) ?? 0) + 1);
    }

    finish() {
        for (const [service, deferred] of this.counts) {
            const pause = this.paused.get(service);
            if (pause && pause.deferred !== deferred) this.state.setProviderPause(service, { ...pause, deferred });
        }
        return Object.fromEntries(this.counts);
    }
}
