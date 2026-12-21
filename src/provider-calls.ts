export const providerNames = ["instapaper", "openai", "tts", "spotify"] as const;
export type Provider = typeof providerNames[number];
export type Observations = Partial<Record<Provider, { lastSuccess?: string; failed: boolean; failureId?: string }>>;

// Keep only the outcome of an operation. Neither arguments nor errors belong in diagnostics.
export class ProviderCalls {
    readonly results: Observations = {};

    async track<T>(name: Provider, operation: Promise<T>): Promise<T> {
        try {
            const result = await operation;
            this.results[name] = { failed: false, lastSuccess: new Date().toISOString() };
            return result;
        } catch (error) {
            this.results[name] = { ...this.results[name], failed: true };
            throw error;
        }
    }
}
