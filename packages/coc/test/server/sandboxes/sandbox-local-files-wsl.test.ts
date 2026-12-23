import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SandboxInfo } from '@plusplusoneplusplus/coc-shared/coc';

const state = vi.hoisted(() => ({ unavailable: false }));
vi.mock('../../../src/agents', async importOriginal => {
    const original = await importOriginal<typeof import('../../../src/agents')>();
    return {
        ...original,
        wslFolder: (input?: string) => input?.startsWith('test-wsl:') ? { distro: 'test', linuxPath: input.slice(9) } : undefined,
        runInWsl: async (_distro: string, argv: string[]) => {
            if (state.unavailable) {return { ok: false, timedOut: false, exitCode: 1, output: 'distribution unavailable' };}
            const script = argv[2];
            const file = argv[4];
            let output: string;
            if (script.includes('realpath -e')) {
                try {output = `P${fs.realpathSync.native(file)}`;} catch (error) {
                    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {throw error;}
                    output = 'M';
                }
            } else if (script.includes('find "$1"')) {
                output = Buffer.from(fs.readdirSync(file).map(name => `${name}\0`).join('')).toString('base64');
            } else if (script.includes('elif [ -d "$1" ]')) {
                output = fs.existsSync(file) && fs.statSync(file).isDirectory() ? 'D' : 'O';
            } else {throw new Error('Unexpected WSL operation');}
            return { ok: true, timedOut: false, exitCode: 0, output };
        },
    };
});

import { saveSandboxLocalFiles } from '../../../src/server/sandboxes/sandbox-local-files';

describe.skipIf(process.platform === 'win32')('WSL missing sandbox paths', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wsl-sandbox-files-'));
    afterEach(() => {
        state.unavailable = false;
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    it('returns zero for a missing root in either pass, but fails when WSL is unavailable', async () => {
        const record = { id: 'sb123', rootPath: `test-wsl:${tmp}/missing` } as SandboxInfo;
        const git = async () => '';
        for (const verify of [false, true]) {
            await expect(saveSandboxLocalFiles(tmp, record, [], git, verify)).resolves.toBe(0);
        }
        state.unavailable = true;
        await expect(saveSandboxLocalFiles(tmp, record, [], git)).rejects.toMatchObject({ code: 'WSL_EXIT_1' });
    });

    it('skips a deleted worktree without scanning the existing checkout', async () => {
        fs.mkdirSync(path.join(tmp, 'root', 'repo'), { recursive: true });
        const record = { id: 'sb456', rootPath: `test-wsl:${tmp}/root` } as SandboxInfo;
        const trees = [
            { dir: `test-wsl:${tmp}/root/repo`, snapshot: true },
            { dir: `test-wsl:${tmp}/root/deleted`, snapshot: true },
        ];
        await expect(saveSandboxLocalFiles(tmp, record, trees, async () => '')).resolves.toBe(0);
    });
});
