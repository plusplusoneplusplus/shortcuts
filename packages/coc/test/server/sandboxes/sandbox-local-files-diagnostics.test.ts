import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SandboxInfo } from '@plusplusoneplusplus/coc-shared/coc';

vi.mock('../../../src/agents', () => ({ wslFolder: () => undefined }));

import { saveSandboxLocalFiles } from '../../../src/server/sandboxes/sandbox-local-files';

describe('local file backup diagnostics', () => {
    let tmp: string;
    let root: string;
    let repo: string;
    let record: SandboxInfo;
    const git = async (args: string[]) => args.includes('--ignored') ? '.env\0' : '';

    beforeEach(() => {
        tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-local-diagnostics-'));
        root = path.join(fs.realpathSync(tmp), 'sandbox');
        repo = path.join(root, 'app');
        fs.mkdirSync(repo, { recursive: true });
        record = { id: 'sb123', rootPath: root } as SandboxInfo;
    });

    afterEach(() => {
        vi.restoreAllMocks();
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    it('reports the file and limit, then succeeds after the file is removed', async () => {
        const folder = path.join(root, 'extra');
        fs.mkdirSync(folder);
        const file = path.join(folder, 'large');
        fs.writeFileSync(file, '');
        fs.truncateSync(file, 6 * 1024 * 1024);
        const message = `Sandbox kept: \`${path.join('extra', 'large')}\` exceeds the backup size limit (size 6 MB; file limit 5 MB). Delete it or move what you need, then close again.`;
        await expect(saveSandboxLocalFiles(tmp, record, [{ dir: repo, snapshot: true }], git)).rejects.toThrow(message);
        expect(fs.existsSync(file)).toBe(true);
        fs.rmSync(folder, { recursive: true });
        await expect(saveSandboxLocalFiles(tmp, record, [{ dir: repo, snapshot: true }], git)).resolves.toBeGreaterThanOrEqual(0);
    });

    it('names the large folder after scanning past the total limit without reading more files', async () => {
        const files = path.join(root, 'extra');
        fs.mkdirSync(files);
        for (let i = 0; i < 1100; i++) {
            const file = path.join(files, `file-${String(i).padStart(4, '0')}`);
            fs.writeFileSync(file, '');
            fs.truncateSync(file, 64 * 1024);
        }
        const open = vi.spyOn(fs.promises, 'open');
        await expect(saveSandboxLocalFiles(tmp, record, [{ dir: repo, snapshot: true }], git)).rejects.toThrow(
            'Sandbox kept: `extra` (68.8 MB) takes the most space in local files; the total exceeds the 50 MB backup limit. Delete unwanted files or move what you need, then close again.',
        );
        expect(open.mock.calls.some(([file]) => String(file).endsWith('file-1099'))).toBe(false);
    });

    it('names the two largest similar groups in a checkout', async () => {
        for (const [name, count] of [['one', 32], ['two', 28]] as const) {
            const dir = path.join(repo, name);
            fs.mkdirSync(dir);
            for (let i = 0; i < count; i++) {
                const file = path.join(dir, `file-${String(i).padStart(2, '0')}`);
                fs.writeFileSync(file, '');
                fs.truncateSync(file, 1024 * 1024);
            }
        }
        await expect(saveSandboxLocalFiles(tmp, record, [{ dir: repo, snapshot: true }], async args => args.includes('--ignored') ? 'one/\0two/\0' : '')).rejects.toThrow(
            `Sandbox kept: \`${path.join('app', 'one')}\` (32 MB) and \`${path.join('app', 'two')}\` (28 MB) take the most space in local files; the total exceeds the 50 MB backup limit. Delete unwanted files or move what you need, then close again.`,
        );
    });

    it('formats a file just over the limit without rounding down to the limit', async () => {
        const file = path.join(root, 'large');
        fs.writeFileSync(file, '');
        fs.truncateSync(file, 5 * 1024 * 1024 + 1);
        await expect(saveSandboxLocalFiles(tmp, record, [], async () => '')).rejects.toThrow(
            'Sandbox kept: `large` exceeds the backup size limit (size more than 5 MB; file limit 5 MB). Delete it or move what you need, then close again.',
        );
    });

    it('rounds small groups in KB in the total-limit message', async () => {
        for (let i = 0; i < 70; i++) {
            const file = path.join(root, `file-${String(i).padStart(2, '0')}`);
            fs.writeFileSync(file, '');
            fs.truncateSync(file, 800 * 1024 + 256);
        }
        await expect(saveSandboxLocalFiles(tmp, record, [{ dir: repo, snapshot: true }], git)).rejects.toThrow(
            'Sandbox kept: `file-00` (800.3 KB) and `file-01` (800.3 KB) take the most space in local files; the total exceeds the 50 MB backup limit. Delete unwanted files or move what you need, then close again.',
        );
    });

    it('reports the read error without an absolute path', async () => {
        fs.writeFileSync(path.join(root, 'private.txt'), 'secret');
        const open = fs.promises.open.bind(fs.promises);
        vi.spyOn(fs.promises, 'open').mockImplementation(async (file, ...args) => {
            if (String(file).endsWith('private.txt')) {
                throw Object.assign(new Error(`EACCES: permission denied, open '${file}'`), { code: 'EACCES' });
            }
            return open(file, ...args);
        });
        await expect(saveSandboxLocalFiles(tmp, record, [{ dir: repo, snapshot: true }], git)).rejects.toThrow(
            'Sandbox kept: `private.txt` could not be read (EACCES: permission denied). Fix the error, then close again.',
        );
    });

    it('does not describe a backup write failure as a read failure', async () => {
        fs.writeFileSync(path.join(root, 'private.txt'), 'secret');
        vi.spyOn(fs.promises, 'writeFile').mockRejectedValue(
            Object.assign(new Error(`ENOSPC: no space left on device, open '${tmp}/private'`), { code: 'ENOSPC' }),
        );
        await expect(saveSandboxLocalFiles(tmp, record, [{ dir: repo, snapshot: true }], git)).rejects.toThrow(
            'Sandbox kept: `private.txt` could not be saved (ENOSPC: no space left on device). Fix the error, then close again.',
        );
    });

    it('reports a file changed between backup and verification', async () => {
        fs.writeFileSync(path.join(repo, '.env'), 'before');
        const trees = [{ dir: repo, snapshot: true }];
        await saveSandboxLocalFiles(tmp, record, trees, git);
        fs.writeFileSync(path.join(repo, '.env'), 'after!');
        await expect(saveSandboxLocalFiles(tmp, record, trees, git, true)).rejects.toThrow(
            `Sandbox kept: \`${path.join('app', '.env')}\` changed during backup. Close again after changes stop.`,
        );
        fs.writeFileSync(path.join(repo, '.env'), 'longer content');
        await expect(saveSandboxLocalFiles(tmp, record, trees, git, true)).rejects.toThrow(
            `Sandbox kept: \`${path.join('app', '.env')}\` changed during backup. Close again after changes stop.`,
        );
        fs.unlinkSync(path.join(repo, '.env'));
        await expect(saveSandboxLocalFiles(tmp, record, trees, git, true)).rejects.toThrow(
            `Sandbox kept: \`${path.join('app', '.env')}\` changed during backup. Close again after changes stop.`,
        );
    });

    it('reports the nested checkout with unsaved changes', async () => {
        await expect(saveSandboxLocalFiles(tmp, record, [{ dir: repo, snapshot: false }], async args => args[0] === 'status' ? 'dirty' : '')).rejects.toThrow(
            'Sandbox kept: nested or read-only checkout `app` has unsaved changes. Save them, then close again.',
        );
    });
});
