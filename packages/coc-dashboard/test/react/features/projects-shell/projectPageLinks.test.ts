/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';
import { useProjectPageLinks, useLinkedProjectPanel, setProjectPanelHost } from '../../../../src/react/features/projects-shell/projectPageLinks';
import { clearUnifiedPanelState, readUnifiedPanelState } from '../../../../src/react/features/repo-detail/unified-right-panel/unifiedPanelStore';
import { subscribeWorkspaceDockReveal } from '../../../../src/react/features/repo-detail/WorkspaceDockToggle';
import { buildWorkResourceHash } from '../../../../src/react/layout/workResourceRoute';

beforeEach(() => {
    localStorage.clear();
    clearUnifiedPanelState();
    setProjectPanelHost(null);
});
afterEach(() => {
    cleanup();
    setProjectPanelHost(null);
    window.history.replaceState(null, '', '#');
});

describe('Projects look — pull request page links', () => {
    it.each([
        ['group1', 'ws1', 'group1', 'ws1', null],
        ['ws1', 'ws1', 'ws1', 'ws1', null],
        ['remote:server-a:group1', 'remote:server-a:ws1', 'group1', 'ws1', 'remote:server-a:ws1'],
    ] as const)('waits for %s before opening a direct PR link', (selectionId, ownerId, workspaceId, ownerWorkspaceId, ownerRoutingRef) => {
        window.history.replaceState(null, '', buildWorkResourceHash(selectionId, 'pull-requests', ownerId, '42/overview'));
        const dispatch = vi.fn();
        const view = renderHook(({ selection, ready }: { selection: string | null; ready: boolean }) => {
            useProjectPageLinks(dispatch, { selectionId: selection, ready });
            return useLinkedProjectPanel(workspaceId, true);
        }, { initialProps: { selection: null, ready: false } });
        expect(window.location.hash).toBe(`#repos/${encodeURIComponent(selectionId)}/project`);
        expect(readUnifiedPanelState(workspaceId).workspaceTabs).toEqual([]);
        expect(view.result.current).toBe(false);

        view.rerender({ selection: selectionId, ready: false });
        expect(readUnifiedPanelState(workspaceId).workspaceTabs).toEqual([]);
        // A narrow project page subscribes to reveal after it mounts.
        const reveal = vi.fn();
        const unsubscribe = subscribeWorkspaceDockReveal(workspaceId, reveal);
        try {
            view.rerender({ selection: selectionId, ready: true });
            expect(readUnifiedPanelState(workspaceId).workspaceTabs).toEqual([
                expect.objectContaining({ kind: 'pull-requests', ownerWorkspaceId, ownerRoutingRef, workPath: '42/overview' }),
            ]);
            expect(view.result.current).toBe(true);
            expect(reveal).toHaveBeenCalledTimes(1);
            // Ordinary renders must not reset the detail or reveal it again.
            view.rerender({ selection: selectionId, ready: true });
            expect(reveal).toHaveBeenCalledTimes(1);
        } finally { unsubscribe(); }
    });

    it('handles a PR link from the open chat without replacing the chat route', () => {
        const chatHash = '#repos/group1/chats/queue_1';
        window.history.replaceState(null, '', chatHash);
        renderHook(() => useProjectPageLinks(vi.fn(), { selectionId: 'group1', ready: true }));
        act(() => {
            window.history.replaceState(null, '', buildWorkResourceHash('group1', 'pull-requests', 'ws1', '42/overview'));
            window.dispatchEvent(new HashChangeEvent('hashchange'));
        });
        expect(window.location.hash).toBe(chatHash);
        const panel = readUnifiedPanelState('group1');
        expect(panel.workspaceTabs).toEqual([
            expect.objectContaining({ kind: 'pull-requests', ownerWorkspaceId: 'ws1', workPath: '42/overview' }),
        ]);
        expect(panel.activeByScope.queue_1).toBe(panel.workspaceTabs[0].id);
    });
});
