import { describe, it, expect, vi } from 'vitest';
vi.unmock('../../../src/react/api/rpc');
vi.unmock('../../../src/react/repos/repoGitRead');
// This server takes BatchReads: per-repo reads should all leave at once.
vi.mock('../../../src/react/api/rpcReadBatch', async importOriginal => ({
    ...await importOriginal<typeof import('../../../src/react/api/rpcReadBatch')>(),
    batchReadsSupported: () => true,
}));
import type { CocClient } from '../../../src/react/api/coc-client';
import { listRepoGit } from '../../../src/react/repos/repoGitRead';

const connectResponse = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

describe('repo git summaries on a server that batches reads', () => {
    it('starts every repo read at once and still publishes each as it answers', async () => {
        const gates = new Map<string, () => void>();
        const fetchMock = vi.fn((_url, init) => {
            const raw = init?.body;
            const [id] = JSON.parse(typeof raw === 'string' ? raw : new TextDecoder().decode(raw)).ids;
            return new Promise<Response>(resolve => gates.set(id, () => resolve(connectResponse({ repos: [{ id, git: { isGitRepo: true, branch: id } }] }))));
        });
        const client = { options: { baseUrl: 'https://owner.test', apiBasePath: '/api', fetch: fetchMock } } as unknown as CocClient;
        const onResult = vi.fn();
        const ids = ['slow', 'b', 'c', 'd', 'e', 'f'];
        const pending = listRepoGit(client, ids, { onResult });
        await vi.waitFor(() => expect(gates.size).toBe(ids.length));
        gates.get('b')!();
        await vi.waitFor(() => expect(onResult).toHaveBeenCalledWith('b', expect.objectContaining({ branch: 'b' })));
        expect(onResult).toHaveBeenCalledTimes(1);
        for (const id of ids) gates.get(id)!();
        const results = await pending;
        expect(Object.keys(results).sort()).toEqual([...ids].sort());
    });
});
