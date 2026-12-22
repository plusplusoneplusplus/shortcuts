/**
 * Workspace executable search paths.
 *
 * Regression: a desktop-launched server inherits a PATH without per-user tool
 * folders such as `~/.cargo/bin`, so rust-analyzer and rustup report
 * "executable not found". Search paths must reach discovery, the server
 * process, and the tools that process runs itself.
 */

import {
    buildLanguageServerEnv,
    languageServerPreset,
    type LanguageServerDefinition,
} from '@plusplusoneplusplus/coc-native';
import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { LanguageServerManager } from '../../../src/server/language-servers/manager';
import {
    readLanguageServerConfig,
    readLanguageServerConfigWithStatus,
    writeLanguageServerConfig,
    getLanguageServerConfigPath,
} from '../../../src/server/language-servers/repository';
import { resolveRustRuntime } from '../../../src/server/language-servers/rust-adapter';
import { safeRm } from '../../helpers/safe-rm';

const FIXTURE_SERVER = path.join(__dirname, 'fixtures', 'echo-language-server.mjs');
const tempDirs: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) {
        await cleanup();
    }
    for (const dir of tempDirs.splice(0)) {
        await safeRm(dir);
    }
});

function tempDir(prefix: string): string {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
    tempDirs.push(dir);
    return dir;
}

function writeScript(dir: string, name: string, body: string): string {
    const file = path.join(dir, name);
    fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    return file;
}

describe('search paths in workspace config', () => {
    it('persists normalized paths and keeps the last valid config on an invalid write', () => {
        const dataDir = tempDir('coc-lsp-search-config-');
        expect(writeLanguageServerConfig(dataDir, 'ws', { definitions: [], searchPaths: [' ~/.cargo/bin '] }).ok).toBe(true);
        expect(readLanguageServerConfig(dataDir, 'ws').searchPaths).toEqual(['~/.cargo/bin']);

        const rejected = writeLanguageServerConfig(dataDir, 'ws', { definitions: [], searchPaths: ['relative'] });
        expect(rejected).toMatchObject({ ok: false, errors: [{ field: 'searchPaths.0' }] });
        expect(readLanguageServerConfig(dataDir, 'ws').searchPaths).toEqual(['~/.cargo/bin']);

        expect(writeLanguageServerConfig(dataDir, 'ws', { definitions: [], searchPaths: [] }).ok).toBe(true);
        expect(readLanguageServerConfig(dataDir, 'ws').searchPaths).toBeUndefined();
    });

    it('drops invalid stored entries with a warning', () => {
        const dataDir = tempDir('coc-lsp-search-warn-');
        const file = getLanguageServerConfigPath(dataDir, 'ws');
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, JSON.stringify({ definitions: [], searchPaths: ['relative', path.resolve('/opt/bin')] }));
        const read = readLanguageServerConfigWithStatus(dataDir, 'ws');
        expect(read.value.searchPaths).toEqual([path.resolve('/opt/bin')]);
        expect(read.warnings).toMatchObject([{ kind: 'invalid-search-path' }]);
    });
});

describe.skipIf(process.platform === 'win32')('runtime with a missing inherited PATH', () => {
    it('finds rustup through a search path and resolves the toolchain rust-analyzer', () => {
        const toolDir = tempDir('coc-lsp-cargo-bin-');
        const analyzer = path.join(toolDir, 'toolchain-rust-analyzer');
        writeScript(toolDir, 'rustup', `[ "$1 $2" = "which rust-analyzer" ] && echo "${analyzer}"`);
        const root = tempDir('coc-lsp-rust-root-');

        const without = resolveRustRuntime(languageServerPreset('rust'), root, { env: buildLanguageServerEnv([], { env: {} }) ?? {} });
        expect(without.origin).toBe('unavailable');

        const runtime = resolveRustRuntime(languageServerPreset('rust'), root, { env: buildLanguageServerEnv([toolDir], { env: {} }) });
        expect(runtime).toMatchObject({ command: analyzer, origin: 'rustup' });
    });

    it('spawns a bare-name server from a search path and gives its child tools the same PATH', async () => {
        const toolDir = tempDir('coc-lsp-tools-');
        writeScript(toolDir, 'fake-cargo', 'exit 0');
        // The server refuses to start unless it can find its own child tool on PATH.
        writeScript(toolDir, 'fake-ls', `command -v fake-cargo >/dev/null || exit 7\nexec "${process.execPath}" "${FIXTURE_SERVER}" "$@"`);
        const workspaceRoot = tempDir('coc-lsp-ws-');
        const dataDir = tempDir('coc-lsp-data-');
        const definition: LanguageServerDefinition = {
            id: 'fake',
            displayName: 'Fake',
            languageIds: ['plaintext'],
            filePatterns: ['**/*.txt'],
            command: 'fake-ls',
            args: [],
            rootMarkers: [],
        };
        expect(writeLanguageServerConfig(dataDir, 'ws', { definitions: [definition] }).ok).toBe(true);
        // The inherited environment has no PATH, like a GUI-launched app at worst.
        const manager = new LanguageServerManager({ dataDir, env: {}, startTimeoutMs: 10_000 });
        cleanups.push(() => manager.dispose());
        const request = { workspaceId: 'ws', workspaceRoot, editingSessionId: 'e1', relativePath: 'a.txt' };

        const first = manager.acquire(request);
        if (!first.ok) throw new Error(first.detail);
        await first.handle.session.start().catch(() => undefined);
        expect(first.handle.session.getState().status).toBe('unavailable');
        expect(first.handle.session.getState().detail).toContain('Executable not found: fake-ls');

        const closed: string[] = [];
        manager.onSessionClosed((event) => closed.push(event.reason));
        expect(writeLanguageServerConfig(dataDir, 'ws', { definitions: [definition], searchPaths: [toolDir] }).ok).toBe(true);
        await new Promise((resolve) => setImmediate(resolve));
        expect(closed).toContain('config-changed');

        const second = manager.acquire(request);
        if (!second.ok) throw new Error(second.detail);
        await second.handle.session.start();
        const state = second.handle.session.getState();
        expect(state.status).toBe('ready');
        expect(JSON.stringify(state)).not.toContain(toolDir);
    });
});
