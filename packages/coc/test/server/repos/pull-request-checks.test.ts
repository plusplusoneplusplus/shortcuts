import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const channel = { configured: true, call: vi.fn() };

vi.mock('@plusplusoneplusplus/coc-native', async (importOriginal) => ({
    ...await importOriginal<typeof import('@plusplusoneplusplus/coc-native')>(),
    internalChannel: () => channel,
}));

import { resolveCanonicalOriginId } from '@plusplusoneplusplus/coc-native';
import { fetchPullRequestChecks, refreshPullRequestList } from '../../../src/server/repos/pull-request-checks';
import { createMockProcessStore } from '../../helpers/mock-process-store';

const remoteUrl = 'https://github.com/acme/app.git';
const originId = resolveCanonicalOriginId({ remoteUrl, workspaceId: 'app' });
const repo = { id: 'sandbox-app', name: 'app', localPath: path.resolve('/sandbox/app'), headSha: '', clonedAt: '', remoteUrl };
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-pr-checks-'));

afterAll(() => fs.rmSync(dataDir, { recursive: true, force: true }));

beforeEach(() => {
    channel.configured = true;
    channel.call.mockReset().mockResolvedValue({ prStatus: 'open' });
});

describe('fetchPullRequestChecks', () => {
    it('asks coc-server with the repo of a sandbox', async () => {
        await expect(fetchPullRequestChecks({ dataDir, workspaceId: 'sandbox', originId, prId: '7', repo })).resolves.toEqual({ prStatus: 'open' });
        const scope = expect.objectContaining({ dataDir, localPath: repo.localPath, storageOriginId: originId, context: { remoteUrl, repoId: repo.id } });
        expect(channel.call).toHaveBeenCalledExactlyOnceWith('pull_requests', 'checks', { repoId: repo.id, scope, number: '7' });
    });

    it('refuses a repo of another origin, and one that is not registered', async () => {
        await expect(fetchPullRequestChecks({ dataDir, workspaceId: 'sandbox', originId: 'other', prId: '7', repo })).rejects.toThrow(/Repo app resolves to origin/);
        const store = createMockProcessStore();
        await expect(fetchPullRequestChecks({ dataDir, workspaceId: 'gone', originId, prId: '7', store })).rejects.toThrow('Repo gone not found');
        expect(channel.call).not.toHaveBeenCalled();
    });

    it('says so without coc-server', async () => {
        channel.configured = false;
        await expect(fetchPullRequestChecks({ dataDir, workspaceId: 'sandbox', originId, prId: '7', repo })).rejects.toThrow('Pull requests need CoC\'s Rust server');
    });
});

it('asks coc-server to read a repo\'s list again', async () => {
    await refreshPullRequestList('app');
    expect(channel.call).toHaveBeenCalledExactlyOnceWith('pull_requests', 'refresh-list', { repoId: 'app' });
});
