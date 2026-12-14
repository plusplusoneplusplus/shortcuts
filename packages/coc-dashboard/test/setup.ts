/**
 * Vitest setup for the dashboard tests (mirrors packages/coc/test/setup.ts):
 * jest-dom matchers, jsdom gaps, the static-config cache reset, and the
 * safety net that prevents real Copilot SDK calls in tests.
 *
 * Auto-mocks `sdkServiceRegistry.getOrThrow` from `@plusplusoneplusplus/forge`
 * to return a stub that **throws** if any method is called. Tests that need AI
 * should inject a mock `aiService` via `createExecutionServer({ aiService })`.
 */

import { vi, expect, beforeEach } from 'vitest';
import { setDefaultResultOrder } from 'node:dns';
import * as matchers from '@testing-library/jest-dom/matchers';
import { _clearConfigCache } from '../src/react/api/staticConfigCache';
import { clearCanvasCache } from '../src/react/features/canvas/canvasRecordCache';
import { clearPrStatusRowCache } from '../src/react/features/chat/conversation/prStatusRowCache';

expect.extend(matchers);

// Keep localhost listeners and clients on the same address family in every
// fork worker. macOS can otherwise time out on ::1 before trying IPv4.
setDefaultResultOrder('ipv4first');

// The static-config client cache and the loaded-canvas cache are module-level
// singletons that persist for the lifetime of a test file. Clear them before
// every test so a config or canvas cached by one test never leaks into the
// next and silently suppresses an expected fetch or loading state.
beforeEach(() => {
    _clearConfigCache();
    clearCanvasCache();
    clearPrStatusRowCache();
});

// Mock @excalidraw/excalidraw — the package imports open-color.json without
// `type: "json"` import assertions, which fails on Node.js ≥ 24. Since tests
// never render a real Excalidraw canvas, a stub component is sufficient.
// We also stub `restoreElements` so `buildViewerInitialData` (which now pipes
// raw elements through it to fill in Excalidraw bookkeeping fields) keeps
// working under the same mock — the identity passthrough mirrors the real
// API's "input shape preserved" contract closely enough for unit tests.
vi.mock('@excalidraw/excalidraw', () => ({
    Excalidraw: () => null,
    restoreElements: (elements: unknown) => (Array.isArray(elements) ? elements : []),
    convertToExcalidrawElements: (elements: unknown) => (Array.isArray(elements) ? elements : []),
}));

// Ensure `git commit` works in tests even when the host machine has no
// git user.email / user.name configured (e.g. fresh CI runners). These
// env vars are read by git directly and bypass the need for `git config`,
// and they are inherited by every child process spawned via execGit.
if (!process.env.GIT_AUTHOR_NAME) process.env.GIT_AUTHOR_NAME = 'CoC Test';
if (!process.env.GIT_AUTHOR_EMAIL) process.env.GIT_AUTHOR_EMAIL = 'coc-test@example.com';
if (!process.env.GIT_COMMITTER_NAME) process.env.GIT_COMMITTER_NAME = process.env.GIT_AUTHOR_NAME;
if (!process.env.GIT_COMMITTER_EMAIL) process.env.GIT_COMMITTER_EMAIL = process.env.GIT_AUTHOR_EMAIL;

// Node.js ≥ 25 ships a built-in `globalThis.localStorage` (behind --localstorage-file).
// Vitest's populateGlobal() only overwrites keys that are in its hardcoded KEYS list;
// `localStorage`/`sessionStorage` are not in that list, so the Node.js stub (a plain
// object with no getItem/setItem/clear methods) shadows jsdom's working implementation.
// Fix: when running under jsdom, re-assign from the jsdom window object.
if (typeof window !== 'undefined') {
    const jsdomDoc = (globalThis as any).jsdom;
    const jsdomWin = jsdomDoc?.window ?? window;
    if (jsdomWin.localStorage?.getItem && typeof globalThis.localStorage?.getItem !== 'function') {
        Object.defineProperty(globalThis, 'localStorage', {
            value: jsdomWin.localStorage,
            configurable: true,
            writable: true,
        });
    }
    if (jsdomWin.sessionStorage?.getItem && typeof globalThis.sessionStorage?.getItem !== 'function') {
        Object.defineProperty(globalThis, 'sessionStorage', {
            value: jsdomWin.sessionStorage,
            configurable: true,
            writable: true,
        });
    }
    // jsdom does not implement ResizeObserver; provide a no-op stub so components
    // that use it (e.g. DiffMiniMap) don't crash in unit tests.
    if (typeof globalThis.ResizeObserver === 'undefined') {
        globalThis.ResizeObserver = class ResizeObserver {
            observe() {}
            unobserve() {}
            disconnect() {}
        } as unknown as typeof ResizeObserver;
    }
    // jsdom also lacks IntersectionObserver; the lazy PDF page renderer
    // (tiptap-embeds pdfJsLoader) uses it to paint pages on scroll. A no-op stub keeps tests
    // that mount the real renderer from crashing; suites that assert lazy
    // painting install their own controllable mock via vi.stubGlobal.
    if (typeof globalThis.IntersectionObserver === 'undefined') {
        globalThis.IntersectionObserver = class IntersectionObserver {
            observe() {}
            unobserve() {}
            disconnect() {}
            takeRecords() {
                return [];
            }
        } as unknown as typeof IntersectionObserver;
    }
}

vi.mock('@plusplusoneplusplus/forge', async (importOriginal) => {
    const original = await importOriginal<typeof import('@plusplusoneplusplus/forge')>();
    const throwingStub = {
        sendMessage: () => { throw new Error('Real SDK call leaked in test — inject a mock aiService'); },
        isAvailable: () => { throw new Error('Real SDK call leaked in test — inject a mock aiService'); },
        sendFollowUp: () => { throw new Error('Real SDK call leaked in test — inject a mock aiService'); },
        hasKeptAliveSession: () => { throw new Error('Real SDK call leaked in test — inject a mock aiService'); },
        canResumeSession: () => { throw new Error('Real SDK call leaked in test — inject a mock aiService'); },
    };
    return {
        ...original,
        sdkServiceRegistry: {
            getOrThrow: (_name: string) => throwingStub,
        },
        loadConfigFile: (filePath?: string) => {
            // Return undefined to allow tests to handle missing config gracefully
            return undefined;
        },
    };
});
vi.mock('@plusplusoneplusplus/coc-agent-sdk', async (importOriginal) => {
    const original = await importOriginal<typeof import('@plusplusoneplusplus/coc-agent-sdk')>();
    const throwingStub = {
        sendMessage: () => { throw new Error('Real SDK call leaked in test — inject a mock aiService'); },
        isAvailable: () => { throw new Error('Real SDK call leaked in test — inject a mock aiService'); },
        sendFollowUp: () => { throw new Error('Real SDK call leaked in test — inject a mock aiService'); },
        hasKeptAliveSession: () => { throw new Error('Real SDK call leaked in test — inject a mock aiService'); },
        canResumeSession: () => { throw new Error('Real SDK call leaked in test — inject a mock aiService'); },
    };
    return {
        ...original,
        sdkServiceRegistry: {
            getOrThrow: (_name: string) => throwingStub,
        },
        loadConfigFile: (filePath?: string) => {
            // Return undefined to allow tests to handle missing config gracefully
            return undefined;
        },
    };
});

// The server registry goes over Connect RPC, but most tests fake it through
// the `/api/servers` REST routes. Answer RemoteServerService calls by calling
// those routes on the test's fetch; every other service uses the real client.
// Tests of the RPC client itself call `vi.unmock` on this module.
vi.mock('../src/react/api/rpc', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../src/react/api/rpc')>();
    const { createRemoteServerRestClient } = await import('./helpers/remote-server-rest-shim');
    return {
        ...actual,
        createRpcClient: ((service: { typeName: string }, target?: { apiBase: string; fetch?: (url: string, init?: RequestInit) => Promise<Response> }) =>
            service.typeName === 'coc.v1.RemoteServerService'
                ? createRemoteServerRestClient(target ?? { apiBase: '/api' })
                : actual.createRpcClient(service as never, target)) as typeof actual.createRpcClient,
    };
});

// Settings now travel over the SettingService RPC (src/react/api/settings.ts).
// Most component tests fake a CocClient (`preferences.getGlobal`,
// `admin.getConfig`, …) or stub `fetch` with the REST paths those methods
// used to hit. This shim keeps those fakes meaningful: each settings call goes
// to the fake client method when the owner (or the mocked SPA client) has one,
// and otherwise to `owner.request(<legacy path>)`, which reaches the stubbed
// fetch. Tests of the module itself opt out with
// `vi.unmock('../src/react/api/settings')`.
vi.mock('../src/react/api/settings', async () => {
    type Owner = any;
    // Resolved through the test's own mock of cocClient, when it has one.
    // Read lazily: many tests mock cocClient without getSpaCocClient, and touching a
    // missing export on a vitest mock throws.
    const cocClient = await import('../src/react/api/cocClient');
    const via = (
        owner: Owner | undefined,
        domain: string,
        methods: string[],
        args: unknown[],
        path: string,
        init?: { method: string; body?: unknown },
    ): Promise<any> => {
        const o: Owner = owner ?? cocClient.getSpaCocClient();
        for (const name of methods) {
            const fn = o?.[domain]?.[name];
            if (typeof fn === 'function') {return fn.apply(o[domain], args);}
        }
        return o.request(path, init);
    };
    const repoPath = (id: string) => `/workspaces/${encodeURIComponent(id)}/preferences`;
    return {
        getUserPreferences: (owner?: Owner) =>
            via(owner, 'preferences', ['getGlobal'], [], '/preferences'),
        patchUserPreferences: (patch: object, owner?: Owner) =>
            via(owner, 'preferences', ['patchGlobal', 'updateGlobal'], [patch], '/preferences', { method: 'PATCH', body: { ...patch } }),
        replaceUserPreferences: (prefs: object, owner?: Owner) =>
            via(owner, 'preferences', ['replaceGlobal'], [prefs], '/preferences', { method: 'PUT', body: { ...prefs } }),
        getWorkspaceSettings: (id: string, owner?: Owner) =>
            via(owner, 'preferences', ['getRepo'], [id], repoPath(id)),
        patchWorkspaceSettings: (id: string, patch: object, owner?: Owner) =>
            via(owner, 'preferences', ['patchRepo', 'updateRepo'], [id, patch], repoPath(id), { method: 'PATCH', body: { ...patch } }),
        getServerConfig: (owner?: Owner) =>
            via(owner, 'admin', ['getConfig'], [], '/admin/config'),
        updateServerConfig: (update: object, owner?: Owner) =>
            via(owner, 'admin', ['updateConfig'], [update], '/admin/config', { method: 'PUT', body: update }),
    };
});

// Git writes go over GitService.Run, but component tests fake them as
// `client.git.<op>` on the clone-aware client they hand in. Route `gitRun(client)`
// to that fake; Run-only ops map onto the old merge/rebase continue/abort names.
// Tests of the RPC module itself call `vi.unmock` on it.
vi.mock('../src/react/api/gitRun', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../src/react/api/gitRun')>();
    return {
        ...actual,
        gitRun: ((client: { git: Record<string, (...args: unknown[]) => unknown> }) => client.git) as unknown as typeof actual.gitRun,
    };
});

// Notes git goes over GitService (notes: true), but component tests fake it as
// `client.notes.<op>` (getGitStatus, saveCheckpoint, ...) on the client they hand
// in. Route `notesGit(client)` to that fake. Tests of api/notesGit itself call
// `vi.unmock` on it.
vi.mock('../src/react/api/notesGit', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../src/react/api/notesGit')>();
    return {
        ...actual,
        // A test that fakes a method on client.notes gets its fake; anything the
        // fake lacks (or a real client with no notes git methods) uses the
        // real GitService client, which fails like an unreachable server.
        notesGit: ((client: { notes?: Record<string, unknown> }) => {
            const fake = client.notes;
            let real: Record<PropertyKey, unknown> | undefined;
            const realApi = () => {
                try { real ??= actual.notesGit(client as never) as unknown as Record<PropertyKey, unknown>; } catch { real = {}; }
                return real;
            };
            return new Proxy({}, {
                get: (_target, prop) => {
                    if (prop === 'then') return undefined;
                    const faked = fake?.[prop as string];
                    if (typeof faked === 'function') return faked.bind(fake);
                    const value = realApi()[prop];
                    return value ?? (() => Promise.reject(new Error(`notesGit.${String(prop)} is not faked in this test`)));
                },
            });
        }) as unknown as typeof actual.notesGit,
    };
});

// Schedule list/create/update/delete/run/history go over AutomationService
// (api/automations), but component tests fake them as `client.schedules.<op>`
// on the clone-aware client they hand in. Route `schedulesApi(client)` there.
// Tests of api/automations itself call `vi.unmock` on this module.
vi.mock('../src/react/api/automations', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../src/react/api/automations')>();
    return {
        ...actual,
        schedulesApi: ((client: { schedules: unknown }) => client.schedules) as unknown as typeof actual.schedulesApi,
    };
});

// Provider model settings go over ProviderService RPC (api/providerModels), but
// most tests fake them on the CoC client's agentProviders domain (mocked
// getSpaCocClient / getCocClientFor, or a stubbed fetch). Route each call there.
// Tests of api/providerModels itself call `vi.unmock` on this module.
vi.mock('../src/react/api/providerModels', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../src/react/api/providerModels')>();
    const cocClient = await import('../src/react/api/cocClient');
    type Target = { apiBase: string } | undefined;
    const clientFor = (target: Target) => (target && /^https?:/.test(target.apiBase)
        ? cocClient.getCocClientFor(target.apiBase)
        : cocClient.getSpaCocClient()).agentProviders;
    return {
        ...actual,
        providerTargetFor: (baseUrl?: string) => ({ apiBase: baseUrl || '/api' }),
        listProviderModels: (provider: string, target?: Target) => clientFor(target).listModels(provider),
        getModelEfforts: (provider: string, target?: Target) => clientFor(target).getReasoningEfforts(provider),
        setEnabledModels: (provider: string, ids: string[], target?: Target) => clientFor(target).setEnabledModels(provider, ids),
        setModelEffort: (provider: string, modelId: string, effort: string, target?: Target) => clientFor(target).setReasoningEffort(provider, modelId, effort),
    };
});
