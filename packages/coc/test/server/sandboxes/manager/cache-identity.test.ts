import { describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { SandboxInfo } from '@plusplusoneplusplus/coc-shared/coc';
import { sandboxClonePath as clonePath, sandboxCloneSlug, sandboxParseRepoUrl as parseSandboxRepoUrl, sandboxRepoKeyOf as repoKey } from '@plusplusoneplusplus/coc-native';
import { SandboxManager } from '../../../../src/server/sandboxes/sandbox-manager';

describe('sandbox cache identity', () => {
    it('uses the coc-native repo key and clone slug', () => {
        const parsed = parseSandboxRepoUrl('https://GitHub.com/Owner/Storage-XStore.git');
        if (!parsed.ok) throw new Error(parsed.error);

        expect(repoKey(parsed.value)).toBe('github.com/owner/storage-xstore');
        expect(sandboxCloneSlug(parsed.value.name, repoKey(parsed.value))).toBe('storage-xstore-103a3430.git');
    });

    it('reports cached clones and their sizes through the native scan', async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-cache-status-'));
        try {
            const clone = path.join(tmp, 'sandboxes', 'repos', 'github.com', 'owner', 'app.git');
            fs.mkdirSync(path.join(clone, 'objects'), { recursive: true });
            fs.writeFileSync(path.join(clone, 'HEAD'), '1234');
            fs.writeFileSync(path.join(clone, 'objects', 'pack'), '123456');
            const manager = new SandboxManager({
                dataDir: tmp,
                records: { get: () => undefined, put: () => {}, list: () => [] },
                activity: { isBusy: async () => false, lastActivity: async () => 0 },
                maxSandboxes: () => 5,
            });
            const status = await manager.status(true);
            expect(status.cachedRepos).toEqual([{ repo: 'github.com/owner/app' }]);
            expect(status.disk.cacheBytes).toBe(10);
        } finally {
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });

    it('sweeps old unused clones while retaining clones used by parked sandboxes', async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-cache-sweep-'));
        try {
            const location = path.join(tmp, 'sandboxes');
            const keptUrl = 'https://github.com/owner/kept.git';
            const unusedUrl = 'https://github.com/owner/unused.git';
            const kept = clonePath(location, keptUrl);
            const unused = clonePath(location, unusedUrl);
            for (const clone of [kept, unused]) {
                fs.mkdirSync(clone, { recursive: true });
                fs.writeFileSync(path.join(clone, 'HEAD'), 'ref: refs/heads/main\n');
                fs.utimesSync(clone, new Date('2025-01-01'), new Date('2025-01-01'));
            }
            const record: SandboxInfo = {
                id: 'sb1', title: 'parked', status: 'parked', workspaceId: 'sandbox-sb1',
                rootPath: path.join(location, 'sb1'), branch: 'coc/test',
                repos: [{ url: keptUrl, name: 'kept', path: path.join(location, 'sb1', 'kept'), readOnly: false }],
                createdAt: '2025-01-01', updatedAt: '2025-01-01',
            };
            const manager = new SandboxManager({
                dataDir: tmp,
                records: { get: () => record, put: () => {}, list: () => [record] },
                activity: { isBusy: async () => false, lastActivity: async () => 0 },
                maxSandboxes: () => 5,
                now: () => '2026-01-01T00:00:00.000Z',
            });
            await manager.sweepIdle(0, () => false);
            expect(fs.existsSync(kept)).toBe(true);
            expect(fs.existsSync(unused)).toBe(false);
        } finally {
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });
});
