/**
 * Verifies the production CI-checks fetcher adapts the headless server-side
 * checks snapshot (`fetchOriginPullRequestChecksHeadless`) into the evaluator's
 * `CiPrChecksSnapshot` shape: field projection only, identical status vocab,
 * and that the workspace/origin/PR scope is forwarded verbatim.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const fetchHeadless = vi.fn();

vi.mock('../../../src/server/repos/pr-routes', () => ({
    fetchOriginPullRequestChecksHeadless: (...args: unknown[]) => fetchHeadless(...args),
}));

import { NativeDatabase as Database } from '@plusplusoneplusplus/coc-native';
import { resolveCanonicalOriginId } from '@plusplusoneplusplus/coc-shared';
import { createCiChecksFetcher } from '../../../src/server/triggers/ci-checks-fetcher';
import { DocumentCollection } from '../../../src/server/storage/document-collection';

describe('createCiChecksFetcher', () => {
    beforeEach(() => {
        fetchHeadless.mockReset();
    });

    it('forwards workspace/origin/pr scope and dataDir/store to the headless fetch', async () => {
        fetchHeadless.mockResolvedValue({ prStatus: 'open', prNumber: 7, checks: [] });
        const store = { marker: 'store' } as any;
        const fetcher = createCiChecksFetcher({ dataDir: '/tmp/data', store });

        await fetcher({ workspaceId: 'ws_a', originId: 'origin_1', prId: '42' });

        expect(fetchHeadless).toHaveBeenCalledTimes(1);
        expect(fetchHeadless).toHaveBeenCalledWith({
            dataDir: '/tmp/data',
            workspaceId: 'ws_a',
            originId: 'origin_1',
            prId: '42',
            store,
        });
    });

    it('maps provider checks to minimal snapshots (id/name/status/detailsUrl)', async () => {
        fetchHeadless.mockResolvedValue({
            prStatus: 'open',
            prNumber: 99,
            checks: [
                { id: 'c1', name: 'build', status: 'failure', source: 'check', detailsUrl: 'https://ci/c1', extra: 'dropped' },
                { id: 'c2', name: 'lint', status: 'success', source: 'status' },
            ],
        });
        const fetcher = createCiChecksFetcher({ dataDir: '/tmp/data' });

        const snapshot = await fetcher({ workspaceId: 'ws_a', originId: 'origin_1', prId: '5' });

        expect(snapshot).toEqual({
            prStatus: 'open',
            prNumber: 99,
            checks: [
                { id: 'c1', name: 'build', status: 'failure', detailsUrl: 'https://ci/c1' },
                { id: 'c2', name: 'lint', status: 'success' },
            ],
        });
        // detailsUrl is omitted (not undefined) when absent.
        expect('detailsUrl' in snapshot.checks[1]!).toBe(false);
    });

    it('threads PR head branch + SHA through when the headless snapshot carries them (AC-02/AC-05)', async () => {
        fetchHeadless.mockResolvedValue({
            prStatus: 'open',
            prNumber: 12,
            headRef: 'feature/x',
            headSha: 'deadbeef',
            checks: [{ id: 'c1', name: 'build', status: 'failure' }],
        });
        const fetcher = createCiChecksFetcher({ dataDir: '/tmp/data' });

        const snapshot = await fetcher({ workspaceId: 'ws_a', originId: 'origin_1', prId: '12' });

        expect(snapshot.headRef).toBe('feature/x');
        expect(snapshot.headSha).toBe('deadbeef');
    });

    it('omits headRef/headSha (not undefined) when the headless snapshot lacks them', async () => {
        fetchHeadless.mockResolvedValue({ prStatus: 'open', prNumber: 3, checks: [] });
        const fetcher = createCiChecksFetcher({ dataDir: '/tmp/data' });

        const snapshot = await fetcher({ workspaceId: 'ws_a', originId: 'origin_1', prId: '3' });

        expect('headRef' in snapshot).toBe(false);
        expect('headSha' in snapshot).toBe(false);
    });

    it('propagates errors from the headless fetch (caller decides how to react)', async () => {
        fetchHeadless.mockRejectedValue(new Error('no-credentials'));
        const fetcher = createCiChecksFetcher({ dataDir: '/tmp/data' });

        await expect(fetcher({ workspaceId: 'ws_a', originId: 'origin_1', prId: '1' }))
            .rejects.toThrow('no-credentials');
    });

    it('preserves provider-qualified merge preview, base and current-head check receipt', async () => {
        const state = { prStatus: 'open', prNumber: 42, headRef: 'feature', headSha: 'head',
            baseSha: 'base', baseRef: 'main', prKey: 'ado:host:org/project/repo:42',
            mergeability: { state: 'conflicting' }, checksHeadSha: 'head', checks: [] };
        fetchHeadless.mockResolvedValue(state);
        expect(await createCiChecksFetcher({ dataDir: 'data' })({
            workspaceId: 'remote-clone', originId: 'origin', prId: '42',
        })).toEqual(state);
    });

    describe('sandbox workspaces', () => {
        const APP = 'https://github.com/acme/app.git';
        const LIB = 'https://github.com/acme/lib.git';
        function storeWith(repos: Array<{ name: string; url: string; readOnly?: boolean }>) {
            const db = new Database(':memory:');
            new DocumentCollection<any>(db, 'sandboxes').put('_server', 'sb1', {
                id: 'sb1', workspaceId: 'sandbox-sb1', status: 'ready', rootPath: '/sb/sb1', createdAt: '2026-12-01T00:00:00Z',
                repos: repos.map(repo => ({ readOnly: false, path: `/sb/sb1/${repo.name}`, ...repo })),
            });
            return { getDatabase: () => db } as any;
        }

        it('reads the PR through the sandbox repo for the monitored origin', async () => {
            fetchHeadless.mockResolvedValue({ prStatus: 'open', prNumber: 9, checks: [] });
            const store = storeWith([{ name: 'app', url: APP }, { name: 'lib', url: LIB }]);
            const originId = resolveCanonicalOriginId({ remoteUrl: LIB });
            await createCiChecksFetcher({ dataDir: 'data', store })({ workspaceId: 'sandbox-sb1', originId, prId: '9' });
            expect(fetchHeadless).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: 'sandbox-sb1', originId, prId: '9',
                repo: expect.objectContaining({ id: 'sandbox-sb1', name: 'lib', localPath: '/sb/sb1/lib', remoteUrl: LIB }) }));
        });

        it('refuses an origin the sandbox does not hold instead of falling back to a registered workspace', async () => {
            const store = storeWith([{ name: 'app', url: APP }]);
            await expect(createCiChecksFetcher({ dataDir: 'data', store })({
                workspaceId: 'sandbox-sb1', originId: resolveCanonicalOriginId({ remoteUrl: LIB }), prId: '9',
            })).rejects.toThrow(/no repo for origin/);
            expect(fetchHeadless).not.toHaveBeenCalled();
        });
    });
});
