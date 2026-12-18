import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../src/react/api/rpc', async (importOriginal) =>
    (await import('../../helpers/sandbox-rpc')).withSandboxRpc(await importOriginal()));

import { resetSandboxRpc, sandboxRpc, sandboxThread } from '../../helpers/sandbox-rpc';
const listThreads = sandboxRpc.listSandboxThreads;

import {
    SANDBOX_THREADS_REUSE_MS,
    forgetSandboxThread,
    forgetSandboxThreadRead,
    listSandboxThreads,
    resetSandboxThreadReads,
} from '../../../src/react/repos/repoGroupService';

describe('listSandboxThreads', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        resetSandboxThreadReads();
        resetSandboxRpc();
        listThreads.mockImplementation(async ({ projectId }: { projectId: string }) => ({ threads: [sandboxThread({ id: `${projectId}-${listThreads.mock.calls.length}` })] }));
    });
    afterEach(() => vi.useRealTimers());

    it('shares a read in flight and one that just finished', async () => {
        const [a, b] = await Promise.all([listSandboxThreads('g1'), listSandboxThreads('g1')]);
        expect(a).toBe(b);
        await vi.advanceTimersByTimeAsync(SANDBOX_THREADS_REUSE_MS - 500);
        expect(await listSandboxThreads('g1')).toBe(a);
        expect(listThreads).toHaveBeenCalledTimes(1);
    });

    it('reads again once the reuse window passed, per project and server', async () => {
        await listSandboxThreads('g1');
        await listSandboxThreads('g2');
        await listSandboxThreads('g1', 'http://remote:4000');
        expect(listThreads).toHaveBeenCalledTimes(3);
        await vi.advanceTimersByTimeAsync(SANDBOX_THREADS_REUSE_MS);
        await listSandboxThreads('g1');
        expect(listThreads).toHaveBeenCalledTimes(4);
    });

    it('does not keep a failed read', async () => {
        listThreads.mockRejectedValueOnce(new Error('down'));
        await expect(listSandboxThreads('g1')).rejects.toThrow('down');
        await listSandboxThreads('g1');
        expect(listThreads).toHaveBeenCalledTimes(2);
    });

    it('reads fresh for one project after its server signalled a change', async () => {
        const first = await listSandboxThreads('g1');
        await listSandboxThreads('g2');
        forgetSandboxThreadRead('g1');
        expect(await listSandboxThreads('g1')).not.toBe(first);
        await listSandboxThreads('g2');
        expect(listThreads).toHaveBeenCalledTimes(3);
    });

    it('reads fresh after a thread write', async () => {
        await listSandboxThreads('g1');
        await forgetSandboxThread('g1', 'rc1');
        await listSandboxThreads('g1');
        expect(listThreads).toHaveBeenCalledTimes(2);
    });
});

describe('sandbox thread writes', () => {
    beforeEach(() => resetSandboxRpc());

    it('starts, forgets and applies through the project\'s server', async () => {
        const { startSandboxThread, applySandboxThread } = await import('../../../src/react/repos/repoGroupService');
        const { SandboxApplyMode } = await import('@plusplusoneplusplus/coc-api');
        sandboxRpc.createSandboxThread.mockResolvedValue({ thread: sandboxThread({ id: 'rc1' }) });
        expect((await startSandboxThread('g1', { content: 'go', mode: 'ask' })).id).toBe('rc1');
        expect(sandboxRpc.createSandboxThread).toHaveBeenCalledWith({ projectId: 'g1', content: 'go', mode: 'ask' }, undefined);
        await forgetSandboxThread('g1', 'rc1');
        expect(sandboxRpc.deleteSandboxThread).toHaveBeenCalledWith({ projectId: 'g1', id: 'rc1' }, undefined);
        await applySandboxThread('g1', 'rc1', 'merge');
        expect(sandboxRpc.applySandboxThread).toHaveBeenCalledWith({ projectId: 'g1', id: 'rc1', mode: SandboxApplyMode.MERGE }, undefined);
    });
});
