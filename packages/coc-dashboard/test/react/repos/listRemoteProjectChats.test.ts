import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const listThreads = vi.fn();
const deleteThread = vi.fn(async () => undefined);
vi.mock('../../../src/react/api/sandboxes', () => ({
    sandboxesApi: () => ({ listThreads, deleteThread }),
}));

import {
    SANDBOX_THREADS_REUSE_MS,
    forgetRemoteProjectChat,
    listRemoteProjectChats,
    resetSandboxThreadReads,
} from '../../../src/react/repos/repoGroupService';

describe('listRemoteProjectChats', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        resetSandboxThreadReads();
        listThreads.mockReset();
        listThreads.mockImplementation(async (projectId: string) => [{ id: `${projectId}-${listThreads.mock.calls.length}` }]);
    });
    afterEach(() => vi.useRealTimers());

    it('shares a read in flight and one that just finished', async () => {
        const [a, b] = await Promise.all([listRemoteProjectChats('g1'), listRemoteProjectChats('g1')]);
        expect(a).toBe(b);
        await vi.advanceTimersByTimeAsync(SANDBOX_THREADS_REUSE_MS - 500);
        expect(await listRemoteProjectChats('g1')).toBe(a);
        expect(listThreads).toHaveBeenCalledTimes(1);
    });

    it('reads again once the reuse window passed, per project and server', async () => {
        await listRemoteProjectChats('g1');
        await listRemoteProjectChats('g2');
        await listRemoteProjectChats('g1', 'http://remote:4000');
        expect(listThreads).toHaveBeenCalledTimes(3);
        await vi.advanceTimersByTimeAsync(SANDBOX_THREADS_REUSE_MS);
        await listRemoteProjectChats('g1');
        expect(listThreads).toHaveBeenCalledTimes(4);
    });

    it('does not keep a failed read', async () => {
        listThreads.mockRejectedValueOnce(new Error('down'));
        await expect(listRemoteProjectChats('g1')).rejects.toThrow('down');
        await listRemoteProjectChats('g1');
        expect(listThreads).toHaveBeenCalledTimes(2);
    });

    it('reads fresh after a thread write', async () => {
        await listRemoteProjectChats('g1');
        await forgetRemoteProjectChat('g1', 'rc1');
        await listRemoteProjectChats('g1');
        expect(listThreads).toHaveBeenCalledTimes(2);
    });
});
