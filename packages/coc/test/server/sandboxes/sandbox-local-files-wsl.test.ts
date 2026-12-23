import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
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
                const stat = fs.lstatSync(file, { throwIfNoEntry: false });
                if (stat?.isSymbolicLink()) {output = `L${Buffer.from(fs.readlinkSync(file)).toString('base64')}`;}
                else if (stat?.isDirectory()) {output = 'D';}
                else if (stat?.isFile()) {
                    const mode = (stat.mode & 0o7777).toString(8);
                    output = script.includes('stat -c ') ? `F\\n${mode}\\n${stat.size}\n` : `F\n${mode}\n${stat.size}`;
                } else {output = 'O';}
            } else if (script.includes('head -c 4')) {
                output = fs.readFileSync(file).subarray(0, 4).toString('base64');
            } else if (script.includes('base64 -w0 --')) {
                output = fs.readFileSync(file).toString('base64');
            } else if (script.includes('mkdir -p -m 700') || script.includes('ln -s --')) {
                output = execFileSync(argv[0], argv.slice(1), { encoding: 'utf8' });
            } else {throw new Error('Unexpected WSL operation');}
            return { ok: true, timedOut: false, exitCode: 0, output };
        },
        runInWslWithInput: async (_distro: string, argv: string[], input: Buffer) => {
            try {
                const output = execFileSync(argv[0], argv.slice(1), { input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
                return { ok: true, timedOut: false, exitCode: 0, output };
            } catch {
                return { ok: false, timedOut: false, exitCode: 1, output: '' };
            }
        },
    };
});

import { restoreSandboxLocalFiles, saveSandboxLocalFiles } from '../../../src/server/sandboxes/sandbox-local-files';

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

    it('saves and restores WSL bytes, modes and symlinks', async () => {
        const root = path.join(tmp, 'root');
        const repo = path.join(root, 'repo');
        fs.mkdirSync(repo, { recursive: true });
        const content = Buffer.from([0, 255, 17, 128, 10]);
        fs.writeFileSync(path.join(repo, '.env'), content, { mode: 0o600 });
        fs.chmodSync(path.join(repo, '.env'), 0o600);
        fs.symlinkSync('.env', path.join(repo, 'env-link'));
        const record = { id: 'sb789', rootPath: `test-wsl:${root}` } as SandboxInfo;
        const trees = [{ dir: `test-wsl:${repo}`, snapshot: true }];
        const git = async (args: string[]) => args.includes('--ignored') ? '.env\0env-link\0' : '';

        await expect(saveSandboxLocalFiles(tmp, record, trees, git)).resolves.toBe(2);
        fs.unlinkSync(path.join(repo, '.env'));
        fs.unlinkSync(path.join(repo, 'env-link'));
        await expect(restoreSandboxLocalFiles(tmp, record)).resolves.toBe(false);
        expect(fs.readFileSync(path.join(repo, '.env'))).toEqual(content);
        expect(fs.statSync(path.join(repo, '.env')).mode & 0o777).toBe(0o600);
        expect(fs.readlinkSync(path.join(repo, 'env-link'))).toBe('.env');
    });
});
