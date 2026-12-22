/**
 * One-click install of toolchain servers into CoC's data folder: the command
 * for gopls, what happens without a package manager, and how an install
 * reports success, failure and concurrent requests.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    buildInstallCommand,
    managedServerRoot,
} from '@plusplusoneplusplus/coc-native';
import { installLanguageServer } from '../../../src/server/language-servers/installer';

const onPath = (tools: Record<string, string>) => (command: string) => tools[command];

let dataDir: string;
beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-lsp-install-'));
});
afterEach(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
});

describe('buildInstallCommand', () => {
    const root = '/data/language-servers/x';

    it('points GOBIN at the managed bin folder for gopls', () => {
        const command = buildInstallCommand('go', root, { platform: 'linux', env: { HOME: '/h' }, resolveOnPath: onPath({ go: '/usr/bin/go' }) });
        expect(command).toMatchObject({ command: '/usr/bin/go', args: ['install', 'golang.org/x/tools/gopls@latest'] });
        expect(command?.env.GOBIN).toBe(path.posix.join(root, 'bin'));
        expect(command?.env.HOME).toBe('/h');
    });
});

describe('installLanguageServer', () => {
    const deps = { platform: 'linux' as const, env: {}, resolveOnPath: onPath({ go: '/usr/bin/go', npm: '/usr/bin/npm' }) };

    it('runs the installer in the managed folder and reports success', async () => {
        const run = vi.fn(async () => ({ code: 0, output: 'ok' }));
        await expect(installLanguageServer(dataDir, 'go', { ...deps, run })).resolves.toEqual({ ok: true });
        expect(run).toHaveBeenCalledWith(expect.objectContaining({ command: '/usr/bin/go' }), managedServerRoot(dataDir, 'go'), expect.any(Number));
        expect(fs.existsSync(path.join(managedServerRoot(dataDir, 'go'), 'bin'))).toBe(true);
    });

    it('reports a failed install with the tail of its output', async () => {
        const run = vi.fn(async () => ({ code: 1, output: 'line 1\nnetwork unreachable' }));
        const result = await installLanguageServer(dataDir, 'yaml', { ...deps, run });
        expect(result).toMatchObject({ ok: false, reason: 'failed' });
        expect(result.ok ? '' : result.message).toContain('network unreachable');
    });

    it('says which package manager is missing', async () => {
        const result = await installLanguageServer(dataDir, 'csharp', { ...deps, run: vi.fn() });
        expect(result).toMatchObject({ ok: false, reason: 'missing-tool' });
        expect(result.ok ? '' : result.message).toContain('dotnet');
    });

    it('shares one install between concurrent requests', async () => {
        let finish!: () => void;
        const run = vi.fn(() => new Promise<{ code: number; output: string }>((resolve) => {
            finish = () => resolve({ code: 0, output: '' });
        }));
        const first = installLanguageServer(dataDir, 'go', { ...deps, run });
        const second = installLanguageServer(dataDir, 'go', { ...deps, run });
        await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
        finish();
        await expect(Promise.all([first, second])).resolves.toEqual([{ ok: true }, { ok: true }]);
    });
});
