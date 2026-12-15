/**
 * Behavior tests for the repo-scoped language-server RPCs on ExtensionService
 * (GetLanguageServers, UpdateLanguageServers, InstallLanguageServer,
 * RetryLanguageServer). Handlers are called directly, so no HTTP server is
 * needed; answers are read as protobuf JSON.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { toJson, type JsonObject } from '@bufbuild/protobuf';
import { Code, ConnectError } from '@connectrpc/connect';
import { LanguageServerRejectionSchema, LanguageServersSchema, type LanguageServers } from '@plusplusoneplusplus/coc-api';
import { createLanguageServerOps } from '../../../src/server/language-servers';
import {
    getLanguageServerConfigPath,
    readLanguageServerConfig,
} from '../../../src/server/language-servers/repository';
import type { LanguageServerDefinition } from '../../../src/server/language-servers/types';
import type { LanguageServerManager } from '../../../src/server/language-servers/manager';
import { TOOLCHAIN_PRESETS } from '../../../src/server/language-servers/presets';
import { createLanguageServerRpcs } from '../../../src/server/rpc/language-server-extensions';

const TOOLCHAIN_IDS = TOOLCHAIN_PRESETS.map((preset) => preset.id);

const WORKSPACE = 'ws-lang';

function customDefinition(overrides: Partial<LanguageServerDefinition> = {}): LanguageServerDefinition {
    return {
        id: 'fixture',
        displayName: 'Fixture Server',
        languageIds: ['fixture'],
        filePatterns: ['**/*.fixture'],
        command: 'node',
        args: ['fixture-server.js', '--stdio'],
        rootMarkers: ['fixture.json'],
        ...overrides,
    };
}

const STATUS: Partial<Record<Code, number>> = { [Code.InvalidArgument]: 400, [Code.NotFound]: 404, [Code.Unavailable]: 503, [Code.Internal]: 500 };
type Body = { definitions?: unknown[]; searchPaths?: string[]; disabled?: string[]; definitionId?: string; sessionId?: string };

describe('language-server RPCs', () => {
    let dataDir: string;
    let runtimeManager: Pick<LanguageServerManager, 'listStates' | 'retry'> | undefined;
    let rpcs: ReturnType<typeof createLanguageServerRpcs>;

    beforeEach(() => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-lsp-rpc-'));
        runtimeManager = undefined;
        rpcs = createLanguageServerRpcs(createLanguageServerOps(dataDir, () => runtimeManager as LanguageServerManager | undefined));
    });

    afterEach(() => {
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    /** GET reads, PUT replaces (no mask), PATCH writes the fields in the body; suffix picks install/retry. */
    async function call(method: 'GET' | 'PUT' | 'PATCH' | 'POST', repoId: string, body: Body = {}, suffix = '') {
        const ctx = {} as never;
        const languageServers = {
            definitions: (body.definitions ?? []) as JsonObject[], searchPaths: body.searchPaths ?? [], disabled: body.disabled ?? [],
        };
        try {
            let res: { languageServers?: LanguageServers };
            if (method === 'GET') {res = await rpcs.getLanguageServers({ repoId } as never, ctx);}
            else if (suffix === '/install') {res = await rpcs.installLanguageServer({ repoId, definitionId: body.definitionId ?? '' } as never, ctx);}
            else if (suffix === '/retry') {res = await rpcs.retryLanguageServer({ repoId, sessionId: body.sessionId ?? '' } as never, ctx);}
            else {
                const paths = method === 'PUT' ? [] : [
                    ...(body.definitions ? ['definitions'] : []), ...(body.searchPaths ? ['search_paths'] : []), ...(body.disabled ? ['disabled'] : []),
                ];
                res = await rpcs.updateLanguageServers({ repoId, languageServers, updateMask: { paths } } as never, ctx);
            }
            return { status: 200, json: toJson(LanguageServersSchema, res.languageServers!, { alwaysEmitImplicit: true }) as any };
        } catch (error) {
            const err = ConnectError.from(error);
            const [rejection] = err.findDetails(LanguageServerRejectionSchema);
            return {
                status: STATUS[err.code] ?? 500,
                json: {
                    error: err.rawMessage,
                    ...(rejection ? {
                        errors: rejection.errors.map(({ field, message }) => ({ field, message })),
                        config: { definitions: rejection.definitions, searchPaths: rejection.searchPaths },
                    } : {}),
                } as any,
            };
        }
    }

    it('GET returns every built-in preset before anything is configured', async () => {
        const { status, json } = await call('GET', WORKSPACE);

        expect(status).toBe(200);
        expect(json).not.toHaveProperty('enabled');
        expect(json.definitions).toEqual([]);
        expect(json.status).toBe('missing');
        expect(json.effective.map((d: LanguageServerDefinition) => d.id)).toEqual([
            'typescript',
            'rust',
            'python',
            'clangd',
            'coc-symbols',
            ...TOOLCHAIN_IDS,
        ]);
        // Nothing may start while support is off, preset included.
        expect(json.startable).toEqual(json.effective);
        expect(json.sessions).toEqual([]);
    });

    it('GET exposes safe per-root runtime state without host paths', async () => {
        runtimeManager = {
            listStates: vi.fn(() => [{
                sessionId: 'session-1',
                workspaceId: WORKSPACE,
                projectRoot: 'crates/api',
                status: 'unavailable',
                definitionId: 'rust',
                displayName: 'Rust',
                detail: 'rust-analyzer is not installed',
                runtime: 'Server: rustup (stable)',
                recoveryCommand: 'rustup component add rust-analyzer',
                lastAttemptAt: '2026-09-12T05:00:00.000Z',
                restarts: 0,
                generation: 0,
                capabilities: { workspace: { privateFeature: true } },
            }]),
            retry: vi.fn(),
        };

        const { json } = await call('GET', WORKSPACE);

        expect(json.sessions[0]).toMatchObject({
            id: 'session-1',
            projectRoot: 'crates/api',
            status: 'unavailable',
            recoveryCommand: 'rustup component add rust-analyzer',
            lastAttemptAt: '2026-09-12T05:00:00Z',
        });
        expect(JSON.stringify(json.sessions)).not.toContain(dataDir);
        expect(json.sessions[0]).not.toHaveProperty('capabilities');
    });

    it('retries a workspace-owned session and returns its updated state', async () => {
        const retry = vi.fn().mockResolvedValue(true);
        runtimeManager = { listStates: vi.fn(() => []), retry };

        expect((await call('POST', WORKSPACE, { sessionId: 'session-1' }, '/retry')).status).toBe(200);
        expect(retry).toHaveBeenCalledWith(WORKSPACE, 'session-1');

        retry.mockResolvedValue(false);
        expect((await call('POST', WORKSPACE, { sessionId: 'gone' }, '/retry')).status).toBe(404);
        runtimeManager = undefined;
        expect((await call('POST', WORKSPACE, { sessionId: 'session-1' }, '/retry')).status).toBe(503);
    });

    it('PUT persists a custom definition for the target workspace only', async () => {
        const put = await call('PUT', WORKSPACE, { definitions: [customDefinition()] });
        expect(put.status).toBe(200);
        expect(put.json).not.toHaveProperty('enabled');
        expect(put.json.startable.map((d: LanguageServerDefinition) => d.id)).toEqual([
            'typescript', 'rust', 'python', 'clangd', 'coc-symbols', ...TOOLCHAIN_IDS, 'fixture',
        ]);

        // Reopening settings shows the saved definition.
        const reopened = await call('GET', WORKSPACE);
        expect(reopened.json.definitions).toHaveLength(1);
        expect(reopened.json.definitions[0].command).toBe('node');
        expect(reopened.json.status).toBe('ok');

        // A different workspace is untouched.
        const other = await call('GET', 'ws-other');
        expect(other.json).not.toHaveProperty('enabled');
        expect(other.json.definitions).toEqual([]);
    });

    it('PUT replaces omitted fields with their defaults', async () => {
        await call('PUT', WORKSPACE, { definitions: [customDefinition()] });

        const replaced = await call('PUT', WORKSPACE, {});

        expect(replaced.status).toBe(200);
        expect(replaced.json).not.toHaveProperty('enabled');
        expect(replaced.json.definitions).toEqual([]);
    });

    it('PATCH can repoint the TypeScript preset', async () => {
        const patched = await call('PATCH', WORKSPACE, {
            definitions: [{ ...customDefinition(), id: 'typescript' }],
        });

        expect(patched.status).toBe(200);
        const startable = patched.json.startable as LanguageServerDefinition[];
        expect(startable.map((d) => d.id)).toEqual(['typescript', 'rust', 'python', 'clangd', 'coc-symbols', ...TOOLCHAIN_IDS]);
        // Overriding a preset keeps it marked as built-in and repoints the command.
        expect(startable[0].builtIn).toBe(true);
        expect(startable[0].command).toBe('node');
    });

    it('ignores stale disabled flags and preserves custom runtime configuration on read', async () => {
        const configPath = getLanguageServerConfigPath(dataDir, WORKSPACE);
        fs.mkdirSync(path.dirname(configPath), { recursive: true });
        const definitions = [{ ...customDefinition(), enabled: false, settings: { custom: { mode: 'strict' } } }];
        const saved = JSON.stringify({ enabled: false, definitions });
        fs.writeFileSync(configPath, saved);
        const { json } = await call('GET', WORKSPACE);
        expect(json.startable.map((d: LanguageServerDefinition) => d.id)).toEqual([
            'typescript', 'rust', 'python', 'clangd', 'coc-symbols', ...TOOLCHAIN_IDS, 'fixture',
        ]);
        expect(json.definitions[0].settings).toEqual(definitions[0].settings);
        expect(json.definitions[0]).not.toHaveProperty('enabled');
        expect(fs.readFileSync(configPath, 'utf8')).toBe(saved);
    });

    it('rejects an invalid definition with field-level errors and keeps the last valid config', async () => {
        await call('PUT', WORKSPACE, { definitions: [customDefinition()] });

        const rejected = await call('PUT', WORKSPACE, {
            definitions: [customDefinition({ command: 'node --inspect && rm -rf /' })],
        });

        expect(rejected.status).toBe(400);
        expect(rejected.json.errors.length).toBeGreaterThan(0);
        expect(rejected.json.errors[0].field).toBe('definitions.0.command');
        expect(rejected.json.config.definitions[0].command).toBe('node');
        // Disk still holds the previous valid configuration.
        expect(readLanguageServerConfig(dataDir, WORKSPACE).definitions[0].command).toBe('node');
    });

    it('PATCH turns a server off for one workspace and back on', async () => {
        const off = await call('PATCH', WORKSPACE, { disabled: ['go'] });
        expect(off.status).toBe(200);
        expect(off.json.disabled).toEqual(['go']);
        expect(off.json.effective.map((d: LanguageServerDefinition) => d.id)).toContain('go');
        expect(off.json.startable.map((d: LanguageServerDefinition) => d.id)).not.toContain('go');

        const on = await call('PATCH', WORKSPACE, { disabled: [] });
        expect(on.json.disabled).toEqual([]);
        expect(on.json.startable.map((d: LanguageServerDefinition) => d.id)).toContain('go');
    });

    it('GET lists which servers this host can install', async () => {
        const { json } = await call('GET', WORKSPACE);
        expect(Array.isArray(json.installable)).toBe(true);
        // Java has no package-manager install, whatever is on this machine.
        expect(json.installable).not.toContain('java');
    });

    it('install refuses a server CoC cannot install and a missing id', async () => {
        const java = await call('POST', WORKSPACE, { definitionId: 'java' }, '/install');
        expect(java.status).toBe(400);
        const missing = await call('POST', WORKSPACE, {}, '/install');
        expect(missing.json.error).toMatch(/definitionId/);
        expect(missing.status).toBe(400);
    });

    it('install refuses a preset the workspace repointed at its own command', async () => {
        await call('PUT', WORKSPACE, { definitions: [{ ...customDefinition(), id: 'yaml', command: 'my-yaml-ls' }] });
        const { json } = await call('GET', WORKSPACE);
        expect(json.installable).not.toContain('yaml');
    });

    it('PATCH saves search paths without touching definitions and rejects invalid ones by index', async () => {
        await call('PUT', WORKSPACE, { definitions: [customDefinition()] });

        const saved = await call('PATCH', WORKSPACE, { searchPaths: ['~/.cargo/bin'] });
        expect(saved.status).toBe(200);
        expect(saved.json.searchPaths).toEqual(['~/.cargo/bin']);
        expect(saved.json.definitions).toHaveLength(1);

        const rejected = await call('PATCH', WORKSPACE, { searchPaths: ['~/ok', 'relative/bin'] });
        expect(rejected.status).toBe(400);
        expect(rejected.json.errors).toEqual([{ field: 'searchPaths.1', message: expect.any(String) }]);
        expect(rejected.json.config.searchPaths).toEqual(['~/.cargo/bin']);

        // A definitions-only write keeps stored search paths; a replace clears them.
        expect((await call('PATCH', WORKSPACE, { definitions: [] })).json.searchPaths).toEqual(['~/.cargo/bin']);
        expect((await call('PUT', WORKSPACE, {})).json.searchPaths).toEqual([]);
    });

    it('GET reports a corrupt config file as invalid without leaking the file path', async () => {
        const filePath = getLanguageServerConfigPath(dataDir, WORKSPACE);
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(filePath, '{ broken', 'utf-8');

        const { status, json } = await call('GET', WORKSPACE);

        expect(status).toBe(200);
        expect(json.status).toBe('invalid');
        expect(json).not.toHaveProperty('enabled');
        expect(json.warnings).toHaveLength(1);
        expect(json.warnings[0]).not.toHaveProperty('filePath');
    });

    it('keeps a repo id with spaces to that repo', async () => {
        const encodedWorkspace = 'ws with space';

        const put = await call('PUT', encodedWorkspace, { definitions: [customDefinition()] });
        expect(put.status).toBe(200);

        expect(readLanguageServerConfig(dataDir, encodedWorkspace).definitions).toHaveLength(1);
        expect(readLanguageServerConfig(dataDir, WORKSPACE).definitions).toHaveLength(0);
    });
});
