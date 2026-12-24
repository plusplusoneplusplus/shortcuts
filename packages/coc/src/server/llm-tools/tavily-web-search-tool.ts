/**
 * `tavily_web_search`: fresh information from the open web through the Tavily
 * Search API (https://api.tavily.com/search).
 *
 * The API key is `options.apiKey` (mainly for tests), else
 * `providers.tavily.apiKey` in `~/.coc/providers.json`. Without one a call
 * answers with an error envelope instead of throwing.
 */

import { readProvidersConfig } from '../providers/providers-config';
import { nativeTool } from './native-tool';

export interface TavilyWebSearchArgs {
    query: string;
    searchDepth?: 'basic' | 'advanced';
    topic?: 'general' | 'news';
    maxResults?: number;
    includeAnswer?: boolean;
    includeRawContent?: boolean;
    includeDomains?: string[];
    excludeDomains?: string[];
    /** Only meaningful when `topic === 'news'`. */
    days?: number;
}

export interface TavilyWebSearchToolOptions {
    /** CoC data directory, used to read providers.json for the API key. */
    dataDir: string;
    /** Optional explicit API key override (skips providers.json read). */
    apiKey?: string;
    /** Optional fetch override (mainly for tests). Defaults to globalThis.fetch. */
    fetchImpl?: typeof fetch;
    /** Optional base URL override (mainly for tests / mock servers). */
    baseUrl?: string;
    /** Request timeout in ms. Defaults to 30s. */
    timeoutMs?: number;
}

export interface TavilyResult {
    title: string;
    url: string;
    snippet: string;
    score: number;
    publishedDate?: string;
    rawContent?: string;
}

export interface TavilyWebSearchSuccess {
    query: string;
    answer?: string;
    results: TavilyResult[];
    totalResults: number;
}

export interface TavilyWebSearchError {
    error: string;
    status?: number;
}

export type TavilyWebSearchResult = TavilyWebSearchSuccess | TavilyWebSearchError;

export function createTavilyWebSearchTool({
    dataDir, apiKey, fetchImpl = globalThis.fetch, baseUrl = 'https://api.tavily.com', timeoutMs = 30_000,
}: TavilyWebSearchToolOptions) {
    const search = async (body: object) => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
            const response = await fetchImpl(`${baseUrl.replace(/\/+$/, '')}/search`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
                signal: controller.signal,
            });
            const { ok, status } = response;
            return { ok, status, payload: await (ok ? response.json() : response.json().catch(() => undefined)) };
        } finally {
            clearTimeout(timer);
        }
    };
    const tool = nativeTool<TavilyWebSearchArgs>('tavily_web_search', {
        context: () => ({ timeoutMs, baseUrl }),
        // An explicit key stays in this process.
        served: !apiKey,
        host: {
            'tavily.apiKey': async () => apiKey
                || (await readProvidersConfig(dataDir).catch(() => undefined))?.providers.tavily?.apiKey,
            'tavily.search': search,
        },
    });
    return { tool };
}
