/**
 * Validates the caller side of `createTavilyWebSearchTool` against:
 *   - key resolution (options + providers.json + missing)
 *   - the default request body
 *
 * These use a mocked `fetchImpl` for deterministic body inspection. A final
 * end-to-end test runs against the in-process mock Tavily HTTP server in
 * `./tavily-mock-server.ts` to prove the wire-level contract.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import {
    createTavilyWebSearchTool,
    type TavilyWebSearchSuccess,
    type TavilyWebSearchError,
    type TavilyWebSearchResult,
} from '../../../src/server/llm-tools/tavily-web-search-tool';
import { startMockTavilyServer, type MockTavilyServer } from './tavily-mock-server';

// Minimal invocation stub (handler signature accepts a second arg from the SDK).
const invocationStub = {
    sessionId: 'session-1',
    toolCallId: 'call-1',
    toolName: 'tavily_web_search',
    arguments: {},
};

const TAVILY_RESPONSE = {
    query: 'react server components',
    answer: 'RSC are a feature shipped in React 18+.',
    results: [
        {
            title: 'React Docs',
            url: 'https://react.dev/rsc',
            content: 'RSC overview snippet…',
            score: 0.92,
            published_date: '2026-03-15',
            raw_content: 'Long full-page text for React docs.',
        },
        {
            title: 'Vercel Blog',
            url: 'https://vercel.com/blog/rsc',
            content: 'Why RSC matters…',
            score: 0.81,
            raw_content: 'Long full-page text for Vercel post.',
        },
    ],
};

function makeMockFetch(response: {
    status?: number;
    body?: unknown;
    throws?: Error;
}) {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const fn = vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url, init });
        if (response.throws) throw response.throws;
        const status = response.status ?? 200;
        return {
            ok: status >= 200 && status < 300,
            status,
            json: async () => response.body ?? TAVILY_RESPONSE,
        } as unknown as Response;
    }) as unknown as typeof fetch & { calls: typeof calls };
    (fn as any).calls = calls;
    return fn as typeof fetch & { calls: typeof calls };
}

async function makeTmpDataDir(): Promise<string> {
    return fs.mkdtemp(path.join(os.tmpdir(), 'coc-tavily-test-'));
}

async function writeProvidersJson(dataDir: string, content: unknown): Promise<void> {
    await fs.writeFile(
        path.join(dataDir, 'providers.json'),
        JSON.stringify(content, null, 2),
        'utf8',
    );
}

// ============================================================================
// Key resolution
// ============================================================================

describe('createTavilyWebSearchTool — key resolution', () => {
    let tmpDir: string;
    beforeEach(async () => { tmpDir = await makeTmpDataDir(); });
    afterEach(async () => { await fs.rm(tmpDir, { recursive: true, force: true }); });

    it('uses options.apiKey when provided (skips providers.json read)', async () => {
        const fetchImpl = makeMockFetch({});
        const { tool } = createTavilyWebSearchTool({
            dataDir: tmpDir,
            apiKey: 'override-key',
            fetchImpl,
        });
        await tool.handler({ query: 'q' }, invocationStub);
        const body = JSON.parse(((fetchImpl as any).calls[0].init.body) as string);
        expect(body.api_key).toBe('override-key');
    });

    it('falls back to providers.json → providers.tavily.apiKey', async () => {
        await writeProvidersJson(tmpDir, {
            providers: { tavily: { apiKey: 'from-disk' } },
        });
        const fetchImpl = makeMockFetch({});
        const { tool } = createTavilyWebSearchTool({ dataDir: tmpDir, fetchImpl });
        await tool.handler({ query: 'q' }, invocationStub);
        const body = JSON.parse(((fetchImpl as any).calls[0].init.body) as string);
        expect(body.api_key).toBe('from-disk');
    });

    it('returns error envelope and does NOT call fetch when no key is configured', async () => {
        const fetchImpl = makeMockFetch({});
        const { tool } = createTavilyWebSearchTool({ dataDir: tmpDir, fetchImpl });
        const result = (await tool.handler(
            { query: 'q' },
            invocationStub,
        )) as TavilyWebSearchError;
        expect(result.error).toMatch(/not configured/i);
        expect((fetchImpl as any).calls.length).toBe(0);
    });
});

// ============================================================================
// Request body construction
// ============================================================================

describe('createTavilyWebSearchTool — request body', () => {
    it('uses sensible defaults: search_depth=basic, topic=general, max_results=5, include_answer=true, include_raw_content=false', async () => {
        const fetchImpl = makeMockFetch({});
        const { tool } = createTavilyWebSearchTool({
            dataDir: '/tmp',
            apiKey: 'k',
            fetchImpl,
        });
        await tool.handler({ query: 'hello world' }, invocationStub);
        const call = (fetchImpl as any).calls[0];
        expect(call.url).toBe('https://api.tavily.com/search');
        expect(call.init.method).toBe('POST');
        expect(call.init.headers['Content-Type']).toBe('application/json');
        const body = JSON.parse(call.init.body as string);
        expect(body).toMatchObject({
            api_key: 'k',
            query: 'hello world',
            search_depth: 'basic',
            topic: 'general',
            max_results: 5,
            include_answer: true,
            include_raw_content: false,
        });
        expect(body.include_domains).toBeUndefined();
        expect(body.exclude_domains).toBeUndefined();
        expect(body.days).toBeUndefined();
    });
});

// ============================================================================
// End-to-end via mock Tavily HTTP server
// ============================================================================

describe('createTavilyWebSearchTool — integration with mock Tavily server', () => {
    let mock: MockTavilyServer;

    beforeEach(async () => {
        mock = await startMockTavilyServer();
    });

    afterEach(async () => {
        await mock.close();
    });

    it('hits POST {baseUrl}/search with the right body and parses the response', async () => {
        const { tool } = createTavilyWebSearchTool({
            dataDir: '/tmp',
            apiKey: 'integration-key',
            baseUrl: mock.baseUrl,
        });
        const result = (await tool.handler(
            { query: 'mock query', searchDepth: 'advanced', maxResults: 3 },
            invocationStub,
        )) as TavilyWebSearchResult;

        expect('error' in result).toBe(false);
        const success = result as TavilyWebSearchSuccess;
        expect(success.totalResults).toBe(2);
        expect(success.answer).toBe('Mock Tavily answer.');
        expect(success.results[0].title).toBe('Mock Result 1');
        expect(success.results[0].snippet).toBe('First mock snippet.');
        expect(success.results[0].rawContent).toBeUndefined();

        expect(mock.requests.length).toBe(1);
        const req = mock.requests[0];
        expect(req.method).toBe('POST');
        expect(req.url).toBe('/search');
        expect(req.body).toMatchObject({
            api_key: 'integration-key',
            query: 'mock query',
            search_depth: 'advanced',
            max_results: 3,
            include_answer: true,
            include_raw_content: false,
        });
    });

    it('surfaces a non-2xx mock response as an error envelope', async () => {
        mock.setResponse({ status: 500, payload: { error: 'mock boom' } });
        const { tool } = createTavilyWebSearchTool({
            dataDir: '/tmp',
            apiKey: 'k',
            baseUrl: mock.baseUrl,
        });
        const result = (await tool.handler(
            { query: 'q' },
            invocationStub,
        )) as TavilyWebSearchError;
        expect(result.status).toBe(500);
        expect(result.error).toBe('mock boom');
    });

    it('times out when the mock server delays past timeoutMs', async () => {
        mock.setResponse({ delayMs: 200 });
        const { tool } = createTavilyWebSearchTool({
            dataDir: '/tmp',
            apiKey: 'k',
            baseUrl: mock.baseUrl,
            timeoutMs: 50,
        });
        const result = (await tool.handler(
            { query: 'q' },
            invocationStub,
        )) as TavilyWebSearchError;
        expect(result.error).toMatch(/timed out/i);
    });
});
