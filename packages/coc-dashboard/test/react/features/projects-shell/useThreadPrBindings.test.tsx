import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';

const listChatBindingsForOrigin = vi.fn();
let repos: unknown[] = [];

vi.mock('../../../../src/react/contexts/ReposContext', () => ({ useReposOptional: () => ({ repos }) }));
vi.mock('../../../../src/react/repos/cloneRegistry', () => ({ getCocClientForWorkspace: () => ({}) }));
vi.mock('../../../../src/react/repos/cloneIdentity', () => ({ getWorkspaceSelectionId: (ws: { id: string }) => ws.id }));
vi.mock('../../../../src/react/repos/originScope', () => ({
    resolveRepoOriginScope: (repo: { workspace: { id: string; origin: string } }) => ({ originId: repo.workspace.origin, workspaceId: repo.workspace.id }),
}));
vi.mock('../../../../src/react/api/pullRequests', () => ({ prReads: () => ({ listChatBindingsForOrigin }) }));

import { useThreadPrBindings, PR_BINDINGS_SETTLE_MS } from '../../../../src/react/features/projects-shell/useThreadPrBindings';

const repo = (id: string, origin: string) => ({ workspace: { id, origin } });

describe('useThreadPrBindings', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        listChatBindingsForOrigin.mockReset();
        listChatBindingsForOrigin.mockResolvedValue({ bindings: { '7': { taskId: 'chat-1' } } });
    });
    afterEach(() => vi.useRealTimers());

    it('lists once per origin after a burst of repo updates while loading', async () => {
        repos = [repo('a', 'o1'), repo('b', 'o1'), repo('c', 'o2')];
        const { result, rerender } = renderHook(({ key }) => useThreadPrBindings(['a', 'b', 'c'], key), { initialProps: { key: 'k1' } });
        // New repos arrays with the same origins, as ReposContext reloads.
        for (let i = 0; i < 5; i++) {
            repos = [repo('a', 'o1'), repo('b', 'o1'), repo('c', 'o2')];
            rerender({ key: 'k1' });
        }
        expect(listChatBindingsForOrigin).not.toHaveBeenCalled();
        await act(async () => { await vi.advanceTimersByTimeAsync(PR_BINDINGS_SETTLE_MS); });
        expect(listChatBindingsForOrigin).toHaveBeenCalledTimes(2);
        expect(listChatBindingsForOrigin.mock.calls.map(c => c[0]).sort()).toEqual(['o1', 'o2']);
        expect(result.current.get('chat-1')).toHaveLength(2);
    });

    it('refetches when the refresh key changes, and collapses quick changes', async () => {
        repos = [repo('a', 'o1')];
        const { rerender } = renderHook(({ key }) => useThreadPrBindings(['a'], key), { initialProps: { key: 'k1' } });
        await act(async () => { await vi.advanceTimersByTimeAsync(PR_BINDINGS_SETTLE_MS); });
        expect(listChatBindingsForOrigin).toHaveBeenCalledTimes(1);
        rerender({ key: 'k2' });
        rerender({ key: 'k3' });
        await act(async () => { await vi.advanceTimersByTimeAsync(PR_BINDINGS_SETTLE_MS); });
        expect(listChatBindingsForOrigin).toHaveBeenCalledTimes(2);
    });

    it('lists nothing when disabled', async () => {
        repos = [repo('a', 'o1')];
        const { result } = renderHook(() => useThreadPrBindings(['a'], 'k', false));
        await act(async () => { await vi.advanceTimersByTimeAsync(PR_BINDINGS_SETTLE_MS * 2); });
        expect(listChatBindingsForOrigin).not.toHaveBeenCalled();
        expect(result.current.size).toBe(0);
    });
});
