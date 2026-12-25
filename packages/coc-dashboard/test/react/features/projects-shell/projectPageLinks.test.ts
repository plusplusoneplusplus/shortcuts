/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement, type PropsWithChildren } from 'react';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { useProjectPageLinks, useLinkedProjectPanel, setProjectPanelHost } from '../../../../src/react/features/projects-shell/projectPageLinks';
import { clearUnifiedPanelState, readUnifiedPanelState, useUnifiedPanelState } from '../../../../src/react/features/repo-detail/unified-right-panel/unifiedPanelStore';
import { subscribeWorkspaceDockReveal } from '../../../../src/react/features/repo-detail/WorkspaceDockToggle';
import { buildWorkResourceHash } from '../../../../src/react/layout/workResourceRoute';
import { openWorkResourceRoute, WorkResourceNavigationContext, useWorkResourceNavigation } from '../../../../src/react/features/repo-detail/unified-right-panel/workResourceNavigation';
import { UnifiedPanelHostProvider } from '../../../../src/react/features/repo-detail/unified-right-panel/unifiedPanelHost';
import { unifiedPanelStorageKey } from '../../../../src/react/features/repo-detail/unified-right-panel/unifiedPanelTabsModel';

function panelWrapper(workspaceId: string) {
    return function Panel({ children }: PropsWithChildren) {
        const [panel] = useUnifiedPanelState(workspaceId);
        const tab = panel.workspaceTabs.find(tab => tab.kind === 'pull-requests');
        return createElement(UnifiedPanelHostProvider, {
            host: { workspaceId, chatId: null },
            children: createElement(WorkResourceNavigationContext.Provider, {
                value: tab ? { scopeId: workspaceId, tab } : null,
            }, children),
        });
    };
}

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

    it('switches PR sections and returns to the list, with Back and Forward restoring each destination', async () => {
        window.history.replaceState(null, '', '#repos/group1/project');
        openWorkResourceRoute({ scopeId: 'group1', ownerId: 'ws1', kind: 'pull-requests', path: '' });
        const view = renderHook(() => {
            useProjectPageLinks(vi.fn(), { selectionId: 'group1', ready: true });
            return useWorkResourceNavigation('pull-requests', 'ws1');
        }, { wrapper: panelWrapper('group1') });
        expect(view.result.current.path).toBe('');
        for (const path of ['42/overview', '42/files', '42/commits', '42/checks', '42/overview', '']) {
            act(() => view.result.current.navigate(path ? buildWorkResourceHash('ws1', 'pull-requests', 'ws1', path) : view.result.current.listHash));
            await waitFor(() => expect(window.location.hash).toBe('#repos/group1/project'));
            expect(view.result.current.path).toBe(path);
            expect(readUnifiedPanelState('group1').workspaceTabs).toHaveLength(1);
        }
        for (const path of ['42/overview', '42/checks', '42/commits', '42/files', '42/overview', '']) {
            act(() => window.history.back());
            await waitFor(() => expect(view.result.current.path).toBe(path));
            expect(window.location.hash).toBe('#repos/group1/project');
        }
        act(() => window.history.forward());
        await waitFor(() => expect(view.result.current.path).toBe('42/overview'));
        expect(window.location.hash).toBe('#repos/group1/project');
    });

    it.each(['42/checks', ''])('restores the single-repo panel and destination %s after reload', async path => {
        window.history.replaceState(null, '', buildWorkResourceHash('ws1', 'pull-requests', 'ws1', '42/overview'));
        const wrapper = panelWrapper('ws1');
        const original = renderHook(() => {
            useProjectPageLinks(vi.fn(), { selectionId: 'ws1', ready: true });
            useLinkedProjectPanel('ws1', true);
            return useWorkResourceNavigation('pull-requests', 'ws1');
        }, { wrapper });
        act(() => original.result.current.navigate(buildWorkResourceHash('ws1', 'pull-requests', 'ws1', path)));
        await waitFor(() => expect(window.location.hash).toBe('#repos/ws1/project'));
        original.unmount();
        // Keep browser persistence, but discard the in-memory store and page hooks as a reload does.
        const storageKey = unifiedPanelStorageKey('ws1');
        const persisted = localStorage.getItem(storageKey)!;
        clearUnifiedPanelState();
        localStorage.setItem(storageKey, persisted);
        setProjectPanelHost(null);
        const reloaded = renderHook(({ ready }) => {
            useProjectPageLinks(vi.fn(), { selectionId: 'ws1', ready });
            return { shown: useLinkedProjectPanel('ws1', true), navigation: useWorkResourceNavigation('pull-requests', 'ws1') };
        }, { wrapper, initialProps: { ready: false } });
        expect(reloaded.result.current.shown).toBe(false);
        reloaded.rerender({ ready: true });
        expect(reloaded.result.current.shown).toBe(true);
        expect(reloaded.result.current.navigation.path).toBe(path);
        expect(readUnifiedPanelState('ws1').workspaceTabs).toEqual([
            expect.objectContaining({ ownerWorkspaceId: 'ws1', ownerRoutingRef: null, workPath: path }),
        ]);
    });
});
