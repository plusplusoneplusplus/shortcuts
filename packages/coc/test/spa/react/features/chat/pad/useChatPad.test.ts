import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { CocApiError } from '@plusplusoneplusplus/coc-client';

const mocks = vi.hoisted(() => ({
    getPad: vi.fn(),
    updatePad: vi.fn(),
    workspaces: [] as Array<string | undefined>,
}));

vi.mock('../../../../../../src/server/spa/client/react/repos/cloneRouting', () => ({
    useCocClient: (workspaceId?: string) => {
        mocks.workspaces.push(workspaceId);
        return mockClient;
    },
}));
const mockClient = { processes: { getPad: (...a: unknown[]) => mocks.getPad(...a), updatePad: (...a: unknown[]) => mocks.updatePad(...a) } };

import { useChatPad } from '../../../../../../src/server/spa/client/react/features/chat/pad/useChatPad';

const row = (id: string, key: string, value: string, updatedBy: 'ai' | 'user' = 'ai') => ({ id, key, value, updatedAt: 't', updatedBy });

describe('useChatPad', () => {
    beforeEach(() => {
        mocks.getPad.mockReset();
        mocks.updatePad.mockReset();
        mocks.workspaces.length = 0;
    });

    it('does not fetch while the flag is off', () => {
        const { result } = renderHook(() => useChatPad({ processId: 'p1', workspaceId: 'ws', enabled: false }));
        expect(mocks.getPad).not.toHaveBeenCalled();
        expect(result.current.pad.rows).toEqual([]);
    });

    it('loads from the owning workspace client', async () => {
        mocks.getPad.mockResolvedValue({ rows: [row('r1', 'Region', 'westus')], note: 'n', revision: 2 });
        const { result } = renderHook(() => useChatPad({ processId: 'p1', workspaceId: 'remote/ws', enabled: true }));
        await waitFor(() => expect(result.current.loaded).toBe(true));
        expect(mocks.getPad).toHaveBeenCalledWith('p1', { workspace: 'remote/ws' });
        expect(mocks.workspaces).toContain('remote/ws');
        expect(result.current.pad.revision).toBe(2);
    });

    it('applies AI events, tracks changed rows, and ignores stale revisions', async () => {
        mocks.getPad.mockResolvedValue({ rows: [], note: '', revision: 0 });
        const { result } = renderHook(() => useChatPad({ processId: 'p1', enabled: true }));
        await waitFor(() => expect(result.current.loaded).toBe(true));
        act(() => result.current.applyUpdate({ rows: [row('r1', 'Region', 'westus')], note: '', revision: 2, editor: 'ai', changedRowIds: ['r1'] }));
        expect(result.current.pad.rows).toHaveLength(1);
        expect(result.current.aiChangedRowIds).toEqual(['r1']);
        expect(result.current.aiWriteSeq).toBe(1);
        act(() => result.current.applyUpdate({ rows: [], note: '', revision: 1, editor: 'ai', changedRowIds: [] }));
        expect(result.current.pad.revision).toBe(2);
        act(() => result.current.applyUpdate({ rows: [row('r1', 'Region', 'eastus', 'user')], note: '', revision: 3, editor: 'user', changedRowIds: [] }));
        expect(result.current.pad.rows[0].value).toBe('eastus');
        expect(result.current.aiWriteSeq).toBe(1);
    });

    it('saves with the current revision', async () => {
        mocks.getPad.mockResolvedValue({ rows: [row('r1', 'Region', 'westus')], note: '', revision: 4 });
        mocks.updatePad.mockResolvedValue({ rows: [row('r1', 'Region', 'eastus', 'user')], note: '', revision: 5 });
        const { result } = renderHook(() => useChatPad({ processId: 'p1', workspaceId: 'ws', enabled: true }));
        await waitFor(() => expect(result.current.pad.revision).toBe(4));
        let saved: Awaited<ReturnType<typeof result.current.save>> | undefined;
        await act(async () => { saved = await result.current.save([{ id: 'r1', key: 'Region', value: 'eastus' }], ''); });
        expect(mocks.updatePad).toHaveBeenCalledWith('p1', { rows: [{ id: 'r1', key: 'Region', value: 'eastus' }], note: '', expectedRevision: 4 }, { workspace: 'ws' });
        expect(saved).toMatchObject({ ok: true });
        expect(result.current.pad.revision).toBe(5);
    });

    it('adopts the server pad on a 409 conflict', async () => {
        mocks.getPad.mockResolvedValue({ rows: [], note: '', revision: 1 });
        const current = { rows: [row('r9', 'Incident', '123')], note: '', revision: 3 };
        mocks.updatePad.mockRejectedValue(new CocApiError({ status: 409, statusText: 'Conflict', url: '/x', message: 'stale', code: 'revision-conflict', body: { error: 'stale', code: 'revision-conflict', ...current } }));
        const { result } = renderHook(() => useChatPad({ processId: 'p1', enabled: true }));
        await waitFor(() => expect(result.current.loaded).toBe(true));
        let saved: Awaited<ReturnType<typeof result.current.save>> | undefined;
        await act(async () => { saved = await result.current.save([{ key: 'Region', value: 'x' }], ''); });
        expect(saved).toEqual({ ok: false, conflict: true, pad: current });
        expect(result.current.pad).toEqual(current);
    });

    it('reports other save errors without changing the pad', async () => {
        mocks.getPad.mockResolvedValue({ rows: [], note: '', revision: 1 });
        mocks.updatePad.mockRejectedValue(new CocApiError({ status: 400, statusText: 'Bad', url: '/x', message: 'Key too long' }));
        const { result } = renderHook(() => useChatPad({ processId: 'p1', enabled: true }));
        await waitFor(() => expect(result.current.loaded).toBe(true));
        let saved: Awaited<ReturnType<typeof result.current.save>> | undefined;
        await act(async () => { saved = await result.current.save([{ key: 'k', value: 'v' }], ''); });
        expect(saved).toEqual({ ok: false, conflict: false, error: 'Key too long' });
        expect(result.current.pad.revision).toBe(1);
    });
});
