/**
 * Tests for preferences storage, validation and merge policy, and the
 * live effects SettingService applies when a workspace's preferences change.
 * The SettingService RPC itself is covered by rpc-setting-service.test.ts.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    readPreferences,
    writePreferences,
    readRepoPreferences,
    readGlobalPreferences,
    writeRepoPreferences,
    validatePerRepoPreferences,
    validateGlobalPreferences,
    readApprovalRequiredLlmTools,
    toApprovalPreferences,
    applyGlobalPreferencesPatch,
    PREFERENCES_FILE_NAME,
} from '../../src/server/preferences-handler';
import { getRepoDataPath } from '../../src/server/paths';
import type { PreferencesFile } from '../../src/server/preferences-handler';
import type { PerRepoPreferences } from '../../src/server/preferences-handler';
import { createSettingService } from '../../src/server/rpc/setting-service';
import { create, fromJson, type JsonValue } from '@bufbuild/protobuf';
import { ValueSchema } from '@bufbuild/protobuf/wkt';
import { SettingScopeKind, UpdateSettingsRequestSchema } from '@plusplusoneplusplus/coc-api';
import type { Route } from '../../src/server/types';
import type { SyncEngine } from '../../src/server/sync/sync-engine';
import type { IncomingMessage, ServerResponse } from 'http';

// ============================================================================
// Unit Tests — readPreferences / writePreferences / validatePreferences
// ============================================================================

describe('readPreferences / writePreferences', () => {
    let tmpDir: string;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-prefs-unit-'));
    });

    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('silently drops saved layout preferences for globals and multiple repos without rewriting files', () => {
        const legacy = { uiLayoutMode: 'dev-workflow' };
        const globalPath = path.join(tmpDir, PREFERENCES_FILE_NAME);
        const globalJson = JSON.stringify({ global: { ...legacy, theme: 'dark' } });
        fs.writeFileSync(globalPath, globalJson);
        expect(readGlobalPreferences(tmpDir)).toMatchObject({ theme: 'dark' });
        expect(readGlobalPreferences(tmpDir)).not.toHaveProperty('uiLayoutMode');
        expect(fs.readFileSync(globalPath, 'utf8')).toBe(globalJson);
        for (const workspaceId of ['repo-a', 'repo-b']) {
            const repoPath = getRepoDataPath(tmpDir, workspaceId, PREFERENCES_FILE_NAME);
            const repoDir = path.dirname(repoPath);
            fs.mkdirSync(repoDir, { recursive: true });
            const repoJson = JSON.stringify({ ...legacy, lastModel: workspaceId });
            fs.writeFileSync(repoPath, repoJson);
            expect(readRepoPreferences(tmpDir, workspaceId)).toEqual({ lastModel: workspaceId });
            expect(fs.readFileSync(repoPath, 'utf8')).toBe(repoJson);
        }
    });

    it('persists global diff word wrap while preserving preferences for multiple workspaces', () => {
        writeRepoPreferences(tmpDir, 'repo-a', { lastModel: 'model-a' });
        writeRepoPreferences(tmpDir, 'repo-b', { lastModel: 'model-b' });
        for (const diffWordWrap of [true, false]) {
            const result = applyGlobalPreferencesPatch(readGlobalPreferences(tmpDir), { diffWordWrap });
            writePreferences(tmpDir, { global: result.preferences });
            expect(readGlobalPreferences(tmpDir).diffWordWrap).toBe(diffWordWrap);
            expect(readRepoPreferences(tmpDir, 'repo-a').lastModel).toBe('model-a');
            expect(readRepoPreferences(tmpDir, 'repo-b').lastModel).toBe('model-b');
        }
    });

    it('round-trips full PreferencesFile', () => {
        const data: PreferencesFile = {
            global: { theme: 'dark', reposSidebarCollapsed: true },
        };
        writePreferences(tmpDir, data);
        const result = readPreferences(tmpDir);
        expect(result.global?.theme).toBe('dark');
        expect(result.global?.reposSidebarCollapsed).toBe(true);

        writeRepoPreferences(tmpDir, 'repo-1', { lastModel: 'gpt-4', lastDepth: 'deep' });
        const repoResult = readRepoPreferences(tmpDir, 'repo-1');
        expect(repoResult.lastModel).toBe('gpt-4');
        expect(repoResult.lastDepth).toBe('deep');
    });

    it('reads missing and corrupt repo preferences as empty', () => {
        expect(readRepoPreferences(tmpDir, 'repo-1')).toEqual({});

        const repoPrefsPath = path.join(tmpDir, 'repos', 'repo-1', 'preferences.json');
        fs.mkdirSync(path.dirname(repoPrefsPath), { recursive: true });
        fs.writeFileSync(repoPrefsPath, '{{invalid', 'utf-8');
        expect(readRepoPreferences(tmpDir, 'repo-1')).toEqual({});
    });

    it('keeps a known language and drops others', () => {
        writePreferences(tmpDir, { global: { theme: 'dark', language: 'zh-Hans' } });
        expect(readPreferences(tmpDir).global).toEqual({ theme: 'dark', language: 'zh-Hans' });
        fs.writeFileSync(path.join(tmpDir, 'preferences.json'), JSON.stringify({ global: { theme: 'dark', language: 'xx' } }));
        expect(readPreferences(tmpDir).global).toEqual({ theme: 'dark' });
    });

    it('multiple repos are stored independently', () => {
        writeRepoPreferences(tmpDir, 'repo-a', { lastModel: 'gpt-4' });
        writeRepoPreferences(tmpDir, 'repo-b', { lastModel: 'claude-3' });
        const loadedA = readRepoPreferences(tmpDir, 'repo-a');
        const loadedB = readRepoPreferences(tmpDir, 'repo-b');
        expect(loadedA.lastModel).toBe('gpt-4');
        expect(loadedB.lastModel).toBe('claude-3');
    });
});

// ============================================================================
// Unit Tests — validateGlobalPreferences
// ============================================================================

describe('validateGlobalPreferences', () => {
    // -- pinnedScopes field --

    it('accepts a repo pin whose key is itself a `workspace:<id>` group key', () => {
        const result = validateGlobalPreferences({ pinnedScopes: ['repo:workspace:ws-1'] });
        expect(result.pinnedScopes).toEqual(['repo:workspace:ws-1']);
    });

    // -- activityFilters field --

    it('silently drops statusFilter and typeFilter from global activityFilters', () => {
        const result = validateGlobalPreferences({ activityFilters: { statusFilter: 'running', workspace: 'ws-1', typeFilter: 'chat' } });
        expect(result.activityFilters).toEqual({ workspace: 'ws-1' });
    });
});

// ============================================================================
// SettingService (WORKSPACE scope) — sync engine and live-preference wiring
// ============================================================================

/**
 * Pushes one PATCH /api/workspaces/:id/preferences route whose handler runs
 * SettingService.UpdateSettings, so these wiring tests keep their shape after
 * the REST route was removed.
 */
function registerPreferencesRoutes(
    routes: Route[],
    dataDir: string,
    getSyncEngine?: (workspaceId: string) => SyncEngine | undefined,
    onRepoPreferencesChanged?: (workspaceId: string, preferences: PerRepoPreferences) => void | Promise<void>,
): void {
    const service = createSettingService({
        dataDir,
        runtimeConfig: { getSnapshot: () => { throw new Error('unused'); }, updateConfig: () => { throw new Error('unused'); }, defaults: {} },
        getSyncEngine,
        onRepoPreferencesChanged,
    });
    routes.push({
        method: 'PATCH',
        pattern: /^\/api\/workspaces\/([^/]+)\/preferences$/,
        handler: async (req, res, match) => {
            const chunks: Buffer[] = [];
            for await (const chunk of req) { chunks.push(chunk as Buffer); }
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, JsonValue>;
            await service.updateSettings(create(UpdateSettingsRequestSchema, {
                scope: { kind: SettingScopeKind.WORKSPACE, id: decodeURIComponent(match![1]) },
                values: Object.fromEntries(Object.entries(body).map(([k, v]) => [k, fromJson(ValueSchema, v)])),
            }), {} as never);
            res.writeHead(200);
            res.end('{}');
        },
    });
}

/** Minimal fake request that streams a JSON body. */
function fakeReq(method: string, body: unknown): IncomingMessage {
    const { Readable } = require('stream');
    const buf = Buffer.from(JSON.stringify(body));
    const readable = new Readable({ read() {} });
    readable.push(buf);
    readable.push(null);
    return Object.assign(readable, {
        method,
        headers: { 'content-type': 'application/json', 'content-length': String(buf.length) },
    }) as unknown as IncomingMessage;
}

function fakeRes() {
    const res = {
        statusCode: 200,
        headers: {} as Record<string, string>,
        body: '',
        writeHead: vi.fn((code: number) => { res.statusCode = code; }),
        end: vi.fn((data: string) => { res.body = data; }),
        setHeader: vi.fn((k: string, v: string) => { res.headers[k] = v; }),
    };
    return res as unknown as ServerResponse & { statusCode: number; body: string };
}

function findRoute(routes: Route[], method: string, url: string): { route: Route; match: RegExpMatchArray } | undefined {
    for (const r of routes) {
        if (r.method !== method) continue;
        if (r.pattern instanceof RegExp) {
            const m = url.match(r.pattern);
            if (m) return { route: r, match: m };
        } else if (r.pattern === url) {
            return { route: r, match: [url] as unknown as RegExpMatchArray };
        }
    }
    return undefined;
}

describe('registerPreferencesRoutes — sync engine wiring', () => {
    let tmpDir: string;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-prefs-sync-'));
    });

    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('PATCH sync prefs calls engine.start() with merged remote and interval', async () => {
        const mockEngine = {
            start: vi.fn().mockResolvedValue(undefined),
        } as unknown as SyncEngine;

        const routes: Route[] = [];
        registerPreferencesRoutes(routes, tmpDir, (wsId) => wsId === 'my_life' ? mockEngine : undefined);

        const url = '/api/workspaces/my_life/preferences';
        const found = findRoute(routes, 'PATCH', url)!;
        expect(found).toBeDefined();

        const res = fakeRes();
        await found.route.handler(fakeReq('PATCH', { sync: { gitRemote: 'git@github.com:u/notes.git', intervalMinutes: 10 } }), res, found.match);

        expect(res.statusCode).toBe(200);
        expect(mockEngine.start).toHaveBeenCalledWith('git@github.com:u/notes.git', 10);
    });

    it('PATCH sync prefs with empty gitRemote calls engine.start() to disable', async () => {
        const mockEngine = {
            start: vi.fn().mockResolvedValue(undefined),
        } as unknown as SyncEngine;

        const routes: Route[] = [];
        registerPreferencesRoutes(routes, tmpDir, () => mockEngine);

        const url = '/api/workspaces/my_work/preferences';
        const found = findRoute(routes, 'PATCH', url)!;

        const res = fakeRes();
        await found.route.handler(fakeReq('PATCH', { sync: { gitRemote: '' } }), res, found.match);

        expect(res.statusCode).toBe(200);
        expect(mockEngine.start).toHaveBeenCalledWith('', 30);
    });

    it('PATCH non-sync fields does NOT call engine.start()', async () => {
        const mockEngine = {
            start: vi.fn().mockResolvedValue(undefined),
        } as unknown as SyncEngine;

        const routes: Route[] = [];
        registerPreferencesRoutes(routes, tmpDir, () => mockEngine);

        const url = '/api/workspaces/my_work/preferences';
        const found = findRoute(routes, 'PATCH', url)!;

        const res = fakeRes();
        await found.route.handler(fakeReq('PATCH', { lastDepth: 'deep' }), res, found.match);

        expect(res.statusCode).toBe(200);
        expect(mockEngine.start).not.toHaveBeenCalled();
    });

    it('PATCH sync prefs without getSyncEngine does not crash', async () => {
        const routes: Route[] = [];
        // No getSyncEngine provided (original call signature)
        registerPreferencesRoutes(routes, tmpDir);

        const url = '/api/workspaces/my_work/preferences';
        const found = findRoute(routes, 'PATCH', url)!;

        const res = fakeRes();
        await expect(
            found.route.handler(fakeReq('PATCH', { sync: { gitRemote: 'git@github.com:u/notes.git' } }), res, found.match)
        ).resolves.not.toThrow();
        expect(res.statusCode).toBe(200);
    });

    it('PATCH sync prefs uses default interval 30 when not specified', async () => {
        const mockEngine = {
            start: vi.fn().mockResolvedValue(undefined),
        } as unknown as SyncEngine;

        const routes: Route[] = [];
        registerPreferencesRoutes(routes, tmpDir, () => mockEngine);

        const url = '/api/workspaces/my_work/preferences';
        const found = findRoute(routes, 'PATCH', url)!;

        const res = fakeRes();
        await found.route.handler(fakeReq('PATCH', { sync: { gitRemote: 'git@github.com:u/notes.git' } }), res, found.match);

        expect(res.statusCode).toBe(200);
        expect(mockEngine.start).toHaveBeenCalledWith('git@github.com:u/notes.git', 30);
    });

    // Regression: `applyRepoPreferencesLiveEffects` used to notify only for
    // `replace` patches, so a PATCH touching just
    // `autoPull` silently left the repo's server-side pull timer stale until the
    // next restart.
    it('PATCH with only autoPull triggers the live repo-preferences callback', async () => {
        const onRepoPreferencesChanged = vi.fn();
        const routes: Route[] = [];
        registerPreferencesRoutes(routes, tmpDir, undefined, onRepoPreferencesChanged);

        const found = findRoute(routes, 'PATCH', '/api/workspaces/my_work/preferences')!;
        const res = fakeRes();
        await found.route.handler(
            fakeReq('PATCH', { autoPull: { enabled: true, intervalMinutes: 15 } }),
            res,
            found.match,
        );

        expect(res.statusCode).toBe(200);
        expect(readRepoPreferences(tmpDir, 'my_work').autoPull).toEqual({ enabled: true, intervalMinutes: 15 });
        expect(onRepoPreferencesChanged).toHaveBeenCalledWith('my_work', expect.objectContaining({
            autoPull: { enabled: true, intervalMinutes: 15 },
        }));
    });

    it('PATCH turning autoPull off triggers the live repo-preferences callback', async () => {
        writeRepoPreferences(tmpDir, 'my_work', { autoPull: { enabled: true, intervalMinutes: 15 } });
        const onRepoPreferencesChanged = vi.fn();
        const routes: Route[] = [];
        registerPreferencesRoutes(routes, tmpDir, undefined, onRepoPreferencesChanged);

        const found = findRoute(routes, 'PATCH', '/api/workspaces/my_work/preferences')!;
        const res = fakeRes();
        await found.route.handler(
            fakeReq('PATCH', { autoPull: { enabled: false, intervalMinutes: 15 } }),
            res,
            found.match,
        );

        expect(res.statusCode).toBe(200);
        expect(onRepoPreferencesChanged).toHaveBeenCalledWith('my_work', expect.objectContaining({
            autoPull: { enabled: false, intervalMinutes: 15 },
        }));
    });
});

// ============================================================================
// resolveDefaultModel
// ============================================================================

describe('readApprovalRequiredLlmTools', () => {
    let tmpDir: string;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-approval-tools-'));
    });

    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('preserves a stored mcp_call opt-out and leaves other workspaces independent', () => {
        writeRepoPreferences(tmpDir, 'ws-1', { approvalOptOutLlmTools: ['mcp_call'] });
        expect(readApprovalRequiredLlmTools(tmpDir, 'ws-1')).toEqual([]);
        expect(readApprovalRequiredLlmTools(tmpDir, 'ws-2')).toEqual([]);
        expect(readRepoPreferences(tmpDir, 'ws-1').approvalOptOutLlmTools).toEqual(['mcp_call']);
    });

    it.each([[[]], [['mcp_call']]])('round-trips explicit approval %j without changing other tools', (approval) => {
        writeRepoPreferences(tmpDir, 'ws-1', toApprovalPreferences(['get_conversation', ...approval]));
        expect(readApprovalRequiredLlmTools(tmpDir, 'ws-1')).toEqual(['get_conversation', ...approval]);
        expect(readApprovalRequiredLlmTools(tmpDir, 'ws-2')).toEqual([]);
    });

    it('toApprovalPreferences stores mcp_call approval as an explicit choice', () => {
        expect(toApprovalPreferences(['get_conversation'])).toEqual({
            approvalRequiredLlmTools: ['get_conversation'], approvalOptOutLlmTools: [],
        });
        expect(toApprovalPreferences(['get_conversation', 'mcp_call'])).toEqual({
            approvalRequiredLlmTools: ['get_conversation', 'mcp_call'], approvalOptOutLlmTools: [],
        });
    });

    it('validation drops non-gateable, removed, duplicate, and non-string entries', () => {
        const validated = validatePerRepoPreferences({
            approvalRequiredLlmTools: ['ask_user', 'suggest_follow_ups', 'create_bug', 'get_conversation', 'get_conversation', 42, ''],
        });
        expect(validated.approvalRequiredLlmTools).toEqual(['get_conversation']);
    });
});

// ============================================================================
// maxRalphIterations validation
// ============================================================================
