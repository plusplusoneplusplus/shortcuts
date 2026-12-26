/**
 * Wraps createExecutionServer() into a Playwright test fixture that:
 * 1. Creates a temp dataDir
 * 2. Starts server on port 0
 * 3. Provides `baseURL` and `serverUrl` to the test
 * 4. Tears down server + cleans temp dir in teardown
 *
 * NOTE: Requires `npm run build` before running E2E tests.
 *
 * The SPA's init() expects GET /api/processes to return an array but the API
 * returns { processes: [...] }. We patch the response via page.route() so the
 * SPA correctly populates its state on page load.
 */

import { test as base, expect, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { buildSync } from 'esbuild';
import { createE2EMockSDKService, type E2EMockAIControls } from './mock-ai';
import { E2E_SERVER_CONFIG_YAML } from './e2e-server-config';
import { safeRmSync } from '../../helpers/safe-rm';
import { registerSeedStore } from './seed';
import { startE2EFront } from './rust-front';
import { startServerWithoutNode, WITHOUT_NODE } from './without-node';
export { safeRmSync } from '../../helpers/safe-rm';

// Import from compiled dist — Playwright doesn't transpile source TS
const { createExecutionServer } = require('../../../dist/server/index');
const { SqliteProcessStore } = require('@plusplusoneplusplus/forge');

type ExecutionServer = Awaited<ReturnType<typeof createExecutionServer>>;

let highlightScript: string | undefined;

/** Internal context that groups resources with a shared lifecycle. */
interface ServerContext {
    server: ExecutionServer;
    mockAI: E2EMockAIControls;
    tmpDir: string;
}

export interface ServerFixture {
    server: ExecutionServer;
    serverUrl: string;
    mockAI: E2EMockAIControls;
    /** Server data directory (e.g. ~/.coc in production, temp dir in tests) */
    dataDir: string;
    /** Where the server finds Slack; override it with a mock Slack server's address. */
    slackApiUrl: string | undefined;
    /** A mock Telegram's address, to use instead of Telegram. */
    telegramMockAddress: string | undefined;
}

/**
 * Intercept GET /api/processes (without query params) so the SPA's init()
 * receives an array directly (matching the `Array.isArray(pRes)` check).
 * Requests WITH query params (e.g. workspace filter) pass through unchanged
 * because the repos code expects `{ processes: [...] }`.
 *
 * Serve highlight.js from the installed package so its parser-blocking script
 * cannot delay startup on a slow CDN. The package includes PowerShell support.
 * Lazy mermaid/d3 scripts pass through; other CDN requests get an empty stub.
 */
export async function patchApiResponses(page: Page): Promise<void> {
    await page.route('**://cdnjs.cloudflare.com/**', async route => {
        const url = route.request().url();
        if (/highlight\.min\.js/.test(url)) {
            highlightScript ??= buildSync({
                entryPoints: [require.resolve('highlight.js')],
                bundle: true,
                format: 'iife',
                globalName: 'hljs',
                platform: 'browser',
                minify: true,
                write: false,
            }).outputFiles[0].text;
            return route.fulfill({ status: 200, body: highlightScript, contentType: 'text/javascript' });
        }
        return route.fulfill({ status: 200, body: '// cdn stub', contentType: 'text/javascript' });
    });

    await page.route('**://cdn.jsdelivr.net/**', async route => {
        const url = route.request().url();
        if (/mermaid.*\.min\.js|\/mermaid@/.test(url)) {
            return route.continue();
        }
        if (/d3.*\.min\.js|\/d3@/.test(url)) {
            return route.continue();
        }
        return route.fulfill({ status: 200, body: '// cdn stub', contentType: 'text/javascript' });
    });

    await page.route('**/api/processes', async (route, request) => {
        if (request.method() !== 'GET') {
            return route.continue();
        }
        const reqUrl = new URL(request.url());
        // Only transform the bare /api/processes call (used by init())
        if (reqUrl.search === '' || reqUrl.search === '?') {
            try {
                const response = await route.fetch();
                const json = await response.json();
                const body = JSON.stringify(json.processes ?? json);
                await route.fulfill({
                    status: response.status(),
                    headers: { ...response.headers(), 'content-type': 'application/json' },
                    body,
                });
            } catch {
                // Response disposed (page navigated away) — ignore
                return route.continue().catch(() => {});
            }
        } else {
            return route.continue();
        }
    });
}

/** `store`, which tells the server at `url` of a chat that a test writes past it. */
function tellingStore(url: string, store: SqliteProcessStore): SqliteProcessStore {
    // A chat with news is unread, and the pages hear of it.
    const tell = (id: string) => fetch(`${url}/rpc/coc.v1.ChatService/UpdateChat`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chat: { id, unread: true }, updateMask: 'unread' }),
    });
    const [add, update] = [store.addProcess.bind(store), store.updateProcess.bind(store)];
    store.addProcess = async process => { await add(process); await tell(process.id); };
    store.updateProcess = async (id, ...change) => { await update(id, ...change); await tell(id); };
    return store;
}

/** Where coc-server finds the chat apps' stand-ins. */
function mockAddresses({ slackApiUrl, telegramMockAddress }: Pick<ServerFixture, 'slackApiUrl' | 'telegramMockAddress'>): Record<string, string> {
    return {
        ...slackApiUrl && { COC_TEST_SLACK_API: slackApiUrl },
        ...telegramMockAddress && { COC_TEST_TELEGRAM: telegramMockAddress },
    };
}

/** The fixture's server for COC_E2E_WITHOUT_NODE: the tests seed its database file from here. */
async function useServerWithoutNode(
    tmpDir: string,
    mocks: Record<string, string>,
    use: (context: ServerContext) => Promise<void>,
): Promise<void> {
    const mockAI = createE2EMockSDKService();
    const running = await startServerWithoutNode(tmpDir, mockAI, mocks);
    const store = tellingStore(running.url, new SqliteProcessStore({ dbPath: path.join(tmpDir, 'processes.db') }));
    let closed: Promise<void> | undefined;
    const server = { url: running.url, store, close: () => closed ??= running.close() } as unknown as ExecutionServer;
    const unregisterSeedStore = registerSeedStore(running.url, store);
    await use({ server, mockAI, tmpDir });
    unregisterSeedStore();
    await server.close();
    store.close();
    safeRmSync(tmpDir);
}

export const test = base.extend<ServerFixture & { _context: ServerContext }>({
    slackApiUrl: [undefined, { option: true }],
    telegramMockAddress: [undefined, { option: true }],

    _context: async ({ slackApiUrl, telegramMockAddress }, use) => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-e2e-'));

        // Write memory-config.json so memory routes use the temp dir instead of ~/.coc/memory
        const memoryDir = path.join(tmpDir, 'memory');
        fs.mkdirSync(memoryDir, { recursive: true });
        fs.writeFileSync(
            path.join(tmpDir, 'memory-config.json'),
            JSON.stringify({ storageDir: memoryDir }),
        );

        // Pre-dismiss the welcome modal and concept tour so they don't block E2E interactions
        fs.writeFileSync(
            path.join(tmpDir, 'preferences.json'),
            JSON.stringify({
                global: {
                    hasSeenWelcome: true,
                    onboardingProgress: { hasCompletedTour: true, dismissed: true },
                },
            }),
        );

        const mocks = mockAddresses({ slackApiUrl, telegramMockAddress });
        if (WITHOUT_NODE) {
            fs.writeFileSync(path.join(tmpDir, 'config.yaml'), E2E_SERVER_CONFIG_YAML);
            await useServerWithoutNode(tmpDir, mocks, use);
            return;
        }

        const front = await startE2EFront(tmpDir, mocks);
        const store = new SqliteProcessStore({ dbPath: path.join(tmpDir, 'processes.db') });
        const mockAI = createE2EMockSDKService();

        // Isolate admin-config writes per-test: point `configPath` at a unique
        // file inside tmpDir so concurrent tests don't clobber each other's
        // ~/.coc/config.yaml (server-scope settings writes are otherwise global and
        // racy across parallel workers).
        const configPath = path.join(tmpDir, 'config.yaml');

        // Admin config the E2E server boots with — enables the deprecated
        // Plans/Tasks sub-tab and pins the shell-reshaping feature flags off so
        // the suite runs against the classic layout it targets. See
        // e2e-server-config.ts for the full rationale; a vitest guard
        // (test/config/e2e-server-config.test.ts) asserts the resolved flags.
        fs.writeFileSync(configPath, E2E_SERVER_CONFIG_YAML);

        const server = await createExecutionServer({
            store,
            port: 0,
            host: '127.0.0.1',
            dataDir: tmpDir,
            aiService: mockAI.service,
            configPath,
        });

        Object.defineProperty(server, 'url', { value: front.url });
        // The page's server is coc-server, so closing the server closes both. A test may have closed it before the teardown does.
        const close = server.close;
        let closed: Promise<void> | undefined;
        server.close = () => closed ??= close().then(() => front.close());
        const unregisterSeedStore = registerSeedStore(server.url, store);
        await use({ server, mockAI, tmpDir });

        unregisterSeedStore();
        await server.close();
        // Allow Windows to release file handles before cleanup
        await new Promise(r => setTimeout(r, process.platform === 'win32' ? 500 : 0));
        safeRmSync(tmpDir);
    },

    server: async ({ _context }, use) => {
        await use(_context.server);
    },

    serverUrl: async ({ server }, use) => {
        await use(server.url);
    },

    dataDir: async ({ _context }, use) => {
        await use(_context.tmpDir);
    },

    mockAI: async ({ _context }, use) => {
        await use(_context.mockAI);
        // Reset mocks after each test for isolation
        _context.mockAI.resetAll();
    },

    // Automatically patch API responses for every page
    page: async ({ page, server }, use) => {
        // Many specs fake single RPCs with page.route; batched reads would go
        // around those routes inside one BatchReads request. rpc-read-batching.spec.ts
        // turns batching back on to cover it.
        await page.addInitScript(() => { (globalThis as { __COC_RPC_BATCH__?: boolean }).__COC_RPC_BATCH__ = false; });
        // Specs fake Watch with request routes, which don't see WebSockets.
        await page.addInitScript(() => { (globalThis as { __COC_RPC_WS__?: boolean }).__COC_RPC_WS__ = false; });
        await patchApiResponses(page);
        await use(page);
        // The server closes next, before the page: a faked call that is still
        // asking it would fail a test that has passed.
        if (!page.isClosed()) {await page.unrouteAll({ behavior: 'ignoreErrors' });}
    },
});

export { expect };
export type { Page };
