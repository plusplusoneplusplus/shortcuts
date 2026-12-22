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
import { languageServerConfigPath, readLanguageServerConfig, resolveRustRuntime, writeLanguageServerConfig } from '@plusplusoneplusplus/coc-native';
import { HostHarness } from './host-harness';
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
        expect(readLanguageServerConfig(dataDir, 'ws').value.searchPaths).toEqual(['~/.cargo/bin']);

        const rejected = writeLanguageServerConfig(dataDir, 'ws', { definitions: [], searchPaths: ['relative'] });
        expect(rejected).toMatchObject({ ok: false, errors: [{ field: 'searchPaths.0' }] });
        expect(readLanguageServerConfig(dataDir, 'ws').value.searchPaths).toEqual(['~/.cargo/bin']);

        expect(writeLanguageServerConfig(dataDir, 'ws', { definitions: [], searchPaths: [] }).ok).toBe(true);
        expect(readLanguageServerConfig(dataDir, 'ws').value.searchPaths).toBeUndefined();
    });

    it('drops invalid stored entries with a warning', () => {
        const dataDir = tempDir('coc-lsp-search-warn-');
        const file = languageServerConfigPath(dataDir, 'ws');
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, JSON.stringify({ definitions: [], searchPaths: ['relative', path.resolve('/opt/bin')] }));
        const read = readLanguageServerConfig(dataDir, 'ws');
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
        const definition: LanguageServerDefinition = {
            id: 'fake',
            displayName: 'Fake',
            languageIds: ['plaintext'],
            filePatterns: ['**/*.txt'],
            command: 'fake-ls',
            args: [],
            rootMarkers: [],
        };
        const harness = new HostHarness();
        cleanups.push(() => harness.dispose());
        harness.configure('ws', [definition]);
        const client = harness.connect('ws', harness.tempDir());

        const first = await client.attach('a.txt');
        const { detail } = await client.status(first, 'unavailable');
        expect(detail).toContain('Executable not found: fake-ls');

        harness.configure('ws', [definition], { searchPaths: [toolDir] });
        await harness.host.configChanged('ws');
        const detached = await client.next((m) => m.type === 'lsp-detached', 'the detach');
        expect(detached.reason).toBe('config-changed');

        const second = await client.attach('a.txt');
        const state = await client.status(second, 'ready');
        expect(JSON.stringify(state)).not.toContain(toolDir);
    });
});
