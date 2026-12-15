import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { create } from '@bufbuild/protobuf';
import { Code, ConnectError } from '@connectrpc/connect';
import { ChatSchema } from '@plusplusoneplusplus/coc-api';

const mocks = vi.hoisted(() => ({
    getChat: vi.fn(),
    updateChat: vi.fn(),
    workspaces: [] as Array<string | undefined>,
}));

vi.mock('../../../../../src/react/repos/cloneRouting', () => ({
    useCocClient: (workspaceId?: string) => {
        mocks.workspaces.push(workspaceId);
        return mockClient;
    },
}));
const mockClient = { chatRpc: { getChat: (...a: unknown[]) => mocks.getChat(...a), updateChat: (...a: unknown[]) => mocks.updateChat(...a) } };

import { useChatPad } from '../../../../../src/react/features/chat/pad/useChatPad';

const row = (id: string, key: string, value: string, updatedBy: 'ai' | 'user' = 'ai') => ({ id, key, value, updatedAt: '', updatedBy });
type Pad = { rows: ReturnType<typeof row>[]; note: string; revision: number };
/** A GetChat / UpdateChat answer carrying `pad`. */
const withPad = (pad: Pad) => ({
    chat: create(ChatSchema, { id: 'p1', pad: { rows: pad.rows.map(({ updatedAt: _u, ...r }) => r), note: pad.note, revision: BigInt(pad.revision) } }),
});

describe('useChatPad', () => {
    beforeEach(() => {
        mocks.getChat.mockReset();
        mocks.updateChat.mockReset();
        mocks.workspaces.length = 0;
    });

    it('does not fetch while the flag is off', () => {
        const { result } = renderHook(() => useChatPad({ processId: 'p1', workspaceId: 'ws', enabled: false }));
        expect(mocks.getChat).not.toHaveBeenCalled();
        expect(result.current.pad.rows).toEqual([]);
    });

    it('loads from the owning workspace client', async () => {
        mocks.getChat.mockResolvedValue(withPad({ rows: [row('r1', 'Region', 'westus')], note: 'n', revision: 2 }));
        const { result } = renderHook(() => useChatPad({ processId: 'p1', workspaceId: 'remote/ws', enabled: true }));
        await waitFor(() => expect(result.current.loaded).toBe(true));
        expect(mocks.getChat).toHaveBeenCalledWith({ id: 'p1' });
        expect(mocks.workspaces).toContain('remote/ws');
        expect(result.current.pad.revision).toBe(2);
    });

    it('applies AI events, tracks changed rows, and ignores stale revisions', async () => {
        mocks.getChat.mockResolvedValue(withPad({ rows: [], note: '', revision: 0 }));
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
        mocks.getChat.mockResolvedValue(withPad({ rows: [row('r1', 'Region', 'westus')], note: '', revision: 4 }));
        mocks.updateChat.mockResolvedValue(withPad({ rows: [row('r1', 'Region', 'eastus', 'user')], note: '', revision: 5 }));
        const { result } = renderHook(() => useChatPad({ processId: 'p1', workspaceId: 'ws', enabled: true }));
        await waitFor(() => expect(result.current.pad.revision).toBe(4));
        let saved: Awaited<ReturnType<typeof result.current.save>> | undefined;
        await act(async () => { saved = await result.current.save([{ id: 'r1', key: 'Region', value: 'eastus' }], ''); });
        expect(mocks.updateChat).toHaveBeenCalledWith({
            chat: { id: 'p1', pad: { rows: [{ id: 'r1', key: 'Region', value: 'eastus' }], note: '' } },
            updateMask: { paths: ['pad'] },
            padRevision: 4n,
        });
        expect(saved).toMatchObject({ ok: true });
        expect(result.current.pad.revision).toBe(5);
    });

    it('adopts the server pad when the save started from an old revision', async () => {
        const current = { rows: [row('r9', 'Incident', '123')], note: '', revision: 3 };
        mocks.getChat.mockResolvedValueOnce(withPad({ rows: [], note: '', revision: 1 })).mockResolvedValueOnce(withPad(current));
        mocks.updateChat.mockRejectedValue(new ConnectError('stale', Code.Aborted));
        const { result } = renderHook(() => useChatPad({ processId: 'p1', enabled: true }));
        await waitFor(() => expect(result.current.loaded).toBe(true));
        let saved: Awaited<ReturnType<typeof result.current.save>> | undefined;
        await act(async () => { saved = await result.current.save([{ key: 'Region', value: 'x' }], ''); });
        expect(saved).toEqual({ ok: false, conflict: true, pad: current });
        expect(result.current.pad).toEqual(current);
    });

    it('reports other save errors without changing the pad', async () => {
        mocks.getChat.mockResolvedValue(withPad({ rows: [], note: '', revision: 1 }));
        mocks.updateChat.mockRejectedValue(new ConnectError('Key too long', Code.InvalidArgument));
        const { result } = renderHook(() => useChatPad({ processId: 'p1', enabled: true }));
        await waitFor(() => expect(result.current.loaded).toBe(true));
        let saved: Awaited<ReturnType<typeof result.current.save>> | undefined;
        await act(async () => { saved = await result.current.save([{ key: 'k', value: 'v' }], ''); });
        expect(saved).toEqual({ ok: false, conflict: false, error: 'Key too long' });
        expect(result.current.pad.revision).toBe(1);
    });
});
