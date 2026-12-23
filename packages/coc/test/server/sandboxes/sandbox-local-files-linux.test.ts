import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { describe, expect, it, vi } from 'vitest';
import type { SandboxInfo } from '@plusplusoneplusplus/coc-shared/coc';

vi.mock('../../../src/agents', async importOriginal => {
    const original = await importOriginal<typeof import('../../../src/agents')>();
    const run = async (_distro: string, argv: string[], input?: Buffer) => {
        const result = spawnSync(argv[0], argv.slice(1), { input, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
        if (result.error) {throw result.error;}
        return {
            ok: result.status === 0,
            timedOut: false,
            exitCode: result.status ?? undefined,
            output: result.stdout + result.stderr,
        };
    };
    return {
        ...original,
        wslFolder: (input?: string) => input?.startsWith('test-wsl:') ? { distro: 'test', linuxPath: input.slice(9) } : undefined,
        runInWsl: (_distro: string, argv: string[]) => run(_distro, argv),
        runInWslWithInput: run,
    };
});

import { restoreSandboxLocalFiles, saveSandboxLocalFiles } from '../../../src/server/sandboxes/sandbox-local-files';

describe.skipIf(process.platform !== 'linux')('WSL local file scripts on Linux', () => {
    it('saves and restores files, modes and symlinks with the real shell tools', async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wsl-local-files-'));
        try {
            const root = path.join(tmp, 'sandbox');
            const repo = path.join(root, 'repo');
            fs.mkdirSync(repo, { recursive: true });
            const files = new Map([
                ['.env', Buffer.from('secret without a newline')],
                ['empty', Buffer.alloc(0)],
                ["with a ' quote", Buffer.from([0, 255, 17, 128, 0, 10, 4])],
            ]);
            for (const [name, content] of files) {fs.writeFileSync(path.join(repo, name), content);}
            fs.chmodSync(path.join(repo, '.env'), 0o600);
            fs.symlinkSync('.env', path.join(repo, 'env-link'));
            const record = { id: 'sb123', rootPath: `test-wsl:${root}` } as SandboxInfo;
            const trees = [{ dir: `test-wsl:${repo}`, snapshot: true }];
            const git = async (args: string[]) => args.includes('--ignored') ? [...files.keys(), 'env-link'].join('\0') + '\0' : '';

            await expect(saveSandboxLocalFiles(tmp, record, trees, git)).resolves.toBe(4);
            await expect(saveSandboxLocalFiles(tmp, record, trees, git, true)).resolves.toBe(4);
            for (const name of [...files.keys(), 'env-link']) {fs.unlinkSync(path.join(repo, name));}
            await expect(restoreSandboxLocalFiles(tmp, record)).resolves.toBe(false);
            for (const [name, content] of files) {expect(fs.readFileSync(path.join(repo, name))).toEqual(content);}
            expect(fs.statSync(path.join(repo, '.env')).mode & 0o777).toBe(0o600);
            expect(fs.readlinkSync(path.join(repo, 'env-link'))).toBe('.env');
        } finally {
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });
});
