import { describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { SandboxInfo } from '@plusplusoneplusplus/coc-shared/coc';
import { sandboxWorktreeHoldsWork as holdsWork } from '@plusplusoneplusplus/coc-native';
import { ENGINES } from './engines';

describe('sandbox work preservation', () => {
    it('uses the native worktree decision for uncommitted, unpushed, and unmerged work', () => {
        expect(holdsWork({
            repo: 'app', path: '/app', main: true, uncommitted: true, unpushedCommits: 0, unmergedCommits: 0,
        })).toBe(true);
        expect(holdsWork({
            repo: 'app', path: '/app', main: true, uncommitted: false, unpushedCommits: 1, unmergedCommits: 0,
        })).toBe(true);
        expect(holdsWork({
            repo: 'app', path: '/app', main: true, uncommitted: false, unpushedCommits: 0, unmergedCommits: 1,
        })).toBe(true);
        expect(holdsWork({
            repo: 'app', path: '/app', main: true, uncommitted: false, unpushedCommits: 0, unmergedCommits: 0,
        })).toBe(false);
    });

    it.each(ENGINES)('does not inspect worktrees when force removes a sandbox (%s)', async (_engine, openManager) => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-force-release-'));
        const root = path.join(tmp, 'sandbox');
        const repoPath = path.join(root, 'app');
        fs.mkdirSync(repoPath, { recursive: true });
        const record: SandboxInfo = {
            id: 'sb123456789abc', title: 'Test', status: 'ready', workspaceId: 'sandbox-sb123456789abc',
            rootPath: root, branch: 'coc/test', createdAt: '2026-01-01', updatedAt: '2026-01-01',
            repos: [{ url: 'https://example.test/owner/app.git', name: 'app', path: repoPath, readOnly: false }],
        };
        const records = new Map([[record.id, record]]);
        const manager = openManager({
            dataDir: tmp,
            records: { get: id => records.get(id), put: value => { records.set(value.id, value); }, list: () => [...records.values()] },
            activity: { isBusy: async () => false, lastActivity: async () => 0 },
            maxSandboxes: () => 5,
        });
        const run = vi.spyOn(manager, 'git').mockRejectedValue(new Error('broken clone'));
        try {
            await expect(manager.release(record.id, { force: true })).resolves.toMatchObject({ status: 'removed' });
            expect(run).not.toHaveBeenCalled();
        } finally {
            await manager.settleDeletes();
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });
});
