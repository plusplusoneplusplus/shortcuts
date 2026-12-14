/**
 * useScopeNavigation — virtual-scope (My Work) navigation.
 *
 * Each virtual scope is its own navigation owner: switching to it restores its
 * remembered full route / top-level tab and only falls back to its first-visit
 * landing tab when it has no memory. The departing scope's active tab is never
 * carried into the virtual target's hash.
 *
 * @vitest-environment jsdom
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';

const mockDispatch = vi.fn();
let mockState: any;
let mockTodayView = false;

vi.mock('../../../src/react/contexts/AppContext', () => ({
    useApp: () => ({ state: mockState, dispatch: mockDispatch }),
}));
vi.mock('../../../src/react/contexts/QueueContext', () => ({
    useQueue: () => ({ state: { selectedTaskIdByRepo: {} } }),
}));
vi.mock('../../../src/react/layout/Router', () => ({
    buildRepoSubTabSuffix: (tab: string, state: any) =>
        tab === 'notes' && state?.selectedNotePath ? '/notes/' + state.selectedNotePath : '/' + tab,
}));
vi.mock('../../../src/react/hooks/feature-flags/useMyWorkTodayViewEnabled', () => ({
    useMyWorkTodayViewEnabled: () => mockTodayView,
}));
// Keep the hook test lightweight — only the ids are needed from the views.
vi.mock('../../../src/react/repos/MyWorkView', () => ({ MY_WORK_WORKSPACE_ID: 'my_work' }));

import { useScopeNavigation } from '../../../src/react/hooks/useScopeNavigation';
import { useShellNavigation } from '../../../src/react/features/remote-shell/useShellNavigation';
import {
    setExplorerInstanceDirty,
    clearExplorerDirty,
} from '../../../src/react/features/repo-detail/explorer/explorerDirtyStore';

beforeEach(() => {
    mockDispatch.mockReset();
    location.hash = '';
    mockTodayView = false;
    mockState = { selectedRepoId: 'a', activeTab: 'repos', activeRepoSubTab: 'chats', notePathState: {}, repoRouteState: {}, repoTabState: {} };
    clearExplorerDirty();
    vi.restoreAllMocks();
});

describe('useScopeNavigation — first-visit landing tabs', () => {
    it('My Work lands on Notes on first visit when the Today view is off', () => {
        const { result } = renderHook(() => useScopeNavigation());

        act(() => result.current.goToMyWork());

        expect(location.hash).toBe('#repos/my_work/notes');
    });

    it('My Work lands on Today on first visit when the Today view is on', () => {
        mockTodayView = true;
        const { result } = renderHook(() => useScopeNavigation());

        act(() => result.current.goToMyWork());

        expect(location.hash).toBe('#repos/my_work/today');
    });
});

describe('useScopeNavigation — remembered state per scope', () => {
    it('My Work restores its own remembered top-level tab', () => {
        mockState = { ...mockState, repoTabState: { my_work: 'git', a: 'activity' } };
        const { result } = renderHook(() => useScopeNavigation());

        act(() => result.current.goToMyWork());
        expect(location.hash).toBe('#repos/my_work/git');
    });

    it('restores a remembered virtual deep-note route verbatim (over the Notes default)', () => {
        mockState = { ...mockState, repoRouteState: { my_work: '/notes/Journal/2026-07-24.md' } };
        const { result } = renderHook(() => useScopeNavigation());

        act(() => result.current.goToMyWork());

        expect(location.hash).toBe('#repos/my_work/notes/Journal/2026-07-24.md');
    });

    it('rebuilds the Notes suffix from the scope\'s own saved note path on first visit', () => {
        mockState = { ...mockState, notePathState: { my_work: 'Plans/today.md' } };
        const { result } = renderHook(() => useScopeNavigation());

        act(() => result.current.goToMyWork());

        expect(location.hash).toBe('#repos/my_work/notes/Plans/today.md');
    });

    it('never carries the departing real workspace\'s active tab into the virtual target', () => {
        // Departing scope 'a' is on Git; My Work has no memory → its own Notes default.
        mockState = { ...mockState, selectedRepoId: 'a', activeRepoSubTab: 'git' };
        const { result } = renderHook(() => useScopeNavigation());

        act(() => result.current.goToMyWork());

        expect(location.hash).toBe('#repos/my_work/notes');
    });
});

describe('scope isolation — navigation-level regression sequence', () => {
    it('each scope restores its own remembered route across repeated switches, and the maps stay owned by their scope', () => {
        // Repo A last on Chats, My Work on Activity — each entry owned by its
        // own scope (as Router would have recorded them).
        const repoRouteState = { A: '/chats', my_work: '/activity' };
        mockState = { ...mockState, selectedRepoId: 'A', activeRepoSubTab: 'git', repoRouteState };
        const scope = renderHook(() => useScopeNavigation());
        const shell = renderHook(() => useShellNavigation());

        // 1. Repo A restores Workspace/Chats (not the live 'git' sub-tab).
        act(() => shell.result.current.selectClone('A'));
        expect(location.hash).toBe('#repos/A/chats');

        // 2. Returning to Repo A restores Workspace/Chats again.
        act(() => shell.result.current.selectClone('A'));
        expect(location.hash).toBe('#repos/A/chats');

        // 3. My Work restores Activity.
        act(() => scope.result.current.goToMyWork());
        expect(location.hash).toBe('#repos/my_work/activity');

        // 4. Repo A still restores Workspace/Chats.
        act(() => shell.result.current.selectClone('A'));
        expect(location.hash).toBe('#repos/A/chats');

        // 5. No navigation mutated another scope's remembered route.
        expect(repoRouteState).toEqual({ A: '/chats', my_work: '/activity' });
    });
});

describe('useScopeNavigation — unsaved Explorer guard (AC-03)', () => {
    it('does not switch when the user cancels the dirty-Explorer prompt', () => {
        setExplorerInstanceDirty('a', 'inst', true);
        const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
        const { result } = renderHook(() => useScopeNavigation());

        act(() => result.current.goToMyWork());

        expect(confirmSpy).toHaveBeenCalledTimes(1);
        expect(mockDispatch).not.toHaveBeenCalled();
        expect(location.hash).toBe('');
    });
});
