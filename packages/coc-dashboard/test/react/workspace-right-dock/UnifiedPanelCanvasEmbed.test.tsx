/**
 * AC-04: an inline canvas embed opens the unified panel's canvas tab.
 *
 * The embed is the one entry point that had no open action at all — it renders
 * the canvas inside the transcript — so what these cases pin is the affordance
 * itself and, above all, when it must NOT appear: with no panel hosting this
 * subtree, and with a panel that is currently showing a different chat's tabs.
 * Both would file a tab the user cannot see. The inline preview is unchanged in
 * every one of those cases.
 *
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { act } from 'react';

const mockCanvasesGet = vi.hoisted(() => vi.fn());
// One stable client object: `CanvasEmbed`'s fetch effect keys on the client's
// identity, so a fresh one per render would refetch forever.
const mockClient = vi.hoisted(() => ({ fake: { getFile: (req: unknown) => mockCanvasesGet(req) } as Record<string, unknown>, client: null as unknown }));
let recordsClientFor: (fake: Record<string, unknown>) => unknown;
vi.mock('../../../src/react/repos/cloneRouting', () => ({
    useCocClient: () => (mockClient.client ??= recordsClientFor(mockClient.fake)),
}));
// The other canvas types bring their own heavy stacks; the document preview is
// enough to prove the shared open action sits above whichever body renders.
vi.mock('../../../src/react/features/canvas/KustoView', () => ({
    KustoView: () => <div data-testid="mock-kusto-view" />,
    parseKustoContent: () => ({ rows: [], columns: [] }),
}));
vi.mock('../../../src/react/shared/ExcalidrawPreview', () => ({
    ExcalidrawPreview: () => <div data-testid="mock-excalidraw-preview" />,
}));

import { CanvasEmbed } from '../../../src/react/shared/CanvasEmbed';
import { ChatRenderContextProvider } from '../../../src/react/features/chat/conversation/ChatRenderContext';
import {
    CanvasTabGuestProvider,
    UnifiedPanelHostProvider,
    type UnifiedPanelHost,
} from '../../../src/react/features/repo-detail/unified-right-panel/unifiedPanelHost';
import {
    clearUnifiedPanelState,
    readUnifiedPanelState,
} from '../../../src/react/features/repo-detail/unified-right-panel/unifiedPanelStore';
import { openUnifiedPanelTab } from '../../../src/react/features/repo-detail/unified-right-panel/unifiedPanelOpen';
import { workspaceDockOpenStorageKey } from '../../../src/react/features/repo-detail/WorkspaceDockToggle';
import { visibleTabs } from '../../../src/react/features/repo-detail/unified-right-panel/unifiedPanelTabsModel';
import { recordRequest, recordsClient } from '../../helpers/canvas-rpc';

recordsClientFor = fake => recordsClient(fake);

function renderEmbed({
    host,
    chatId = 'task-A',
    workspaceId = 'ws-1',
    conversationMode,
}: {
    host: UnifiedPanelHost | null;
    chatId?: string;
    workspaceId?: string;
    conversationMode?: string;
}) {
    return render(
        <UnifiedPanelHostProvider host={host}>
            <ChatRenderContextProvider value={{ wsId: workspaceId, chatId, conversationMode }}>
                <CanvasEmbed workspaceId={workspaceId} canvasId="canvas-9" />
            </ChatRenderContextProvider>
        </UnifiedPanelHostProvider>,
    );
}

describe('canvas embed → unified panel canvas tab', () => {
    beforeEach(() => {
        localStorage.clear();
        clearUnifiedPanelState();
        mockCanvasesGet.mockReset();
        mockCanvasesGet.mockResolvedValue({
            id: 'canvas-9',
            title: 'Release plan',
            type: 'markdown',
            content: '# plan',
        });
    });

    afterEach(() => {
        cleanup();
        clearUnifiedPanelState();
        localStorage.clear();
    });

    it('loads a Kusto result without touching the browser or dock, then opens only on click', async () => {
        mockCanvasesGet.mockResolvedValue({ id: 'canvas-9', title: 'Query result', type: 'kusto', content: '{}' });
        openUnifiedPanelTab('group-acme', {
            kind: 'browser', ownerWorkspaceId: 'ws-member', chatId: null,
            resourceId: 'browser-session', label: 'Browser', url: 'https://example.com/current',
        });
        localStorage.setItem(workspaceDockOpenStorageKey('group-acme'), '0');
        const before = readUnifiedPanelState('group-acme');
        renderEmbed({ host: { workspaceId: 'group-acme', chatId: 'task-A' }, workspaceId: 'ws-member' });
        await screen.findByTestId('mock-kusto-view');
        expect(mockCanvasesGet).toHaveBeenCalledWith(recordRequest('ws-member', 'canvas-9'));
        expect(readUnifiedPanelState('group-acme')).toBe(before);
        expect(localStorage.getItem(workspaceDockOpenStorageKey('group-acme'))).toBe('0');
        await act(async () => { screen.getByTestId('canvas-embed-open-in-panel').click(); });
        const opened = readUnifiedPanelState('group-acme');
        const result = visibleTabs(opened, 'task-A').find(tab => tab.browserUrl === 'coc://canvas/canvas-9')!;
        expect(result).toMatchObject({
            kind: 'browser', browserUrl: 'coc://canvas/canvas-9', browserChatId: 'task-A',
            ownerWorkspaceId: 'ws-member', chatId: null,
        });
        expect(opened.activeByScope['task-A']).toBe(result.id);
        expect(localStorage.getItem(workspaceDockOpenStorageKey('group-acme'))).toBe('1');
        expect(visibleTabs(opened, 'task-A').find(tab => tab.kind === 'browser')).toEqual(before.workspaceTabs[0]);
    });

    it.each(['sentinel', 'ask'])('opens a collapsed %s embed as a chat-owned tab in the hosting panel', async conversationMode => {
        renderEmbed({ host: { workspaceId: 'ws-1', chatId: 'task-A' }, conversationMode });
        await screen.findByTestId('canvas-embed-document');

        await act(async () => {
            if (conversationMode !== 'sentinel') screen.getByTestId('canvas-embed-toggle').click();
        });
        expect(screen.getByTestId('canvas-embed-body')).not.toBeVisible();
        await act(async () => {
            screen.getByTestId('canvas-embed-open-in-panel').click();
        });
        expect(screen.getByTestId('canvas-embed-toggle')).toHaveAttribute('aria-expanded', 'false');

        const tabs = visibleTabs(readUnifiedPanelState('ws-1'), 'task-A');
        expect(tabs).toHaveLength(1);
        expect(tabs[0]).toMatchObject({
            kind: 'browser',
            browserUrl: 'coc://artifact/canvas-9',
            browserChatId: 'task-A',
            ownerWorkspaceId: 'ws-1',
            label: 'Release plan',
        });
    });

    // A project thread opened in the panel's Threads tab renders under
    // host={null}; its canvases still open as tabs of the chat the panel shows.
    it('opens an embed from a thread shown inside the panel as a tab of the panel\'s chat', async () => {
        render(
            <UnifiedPanelHostProvider host={null}>
                <CanvasTabGuestProvider guest={{ chatId: 'thread-1', host: { workspaceId: 'group-acme', chatId: 'orchestrator' } }}>
                    <ChatRenderContextProvider value={{ wsId: 'ws-member', chatId: 'thread-1' }}>
                        <CanvasEmbed workspaceId="ws-member" canvasId="canvas-9" />
                    </ChatRenderContextProvider>
                </CanvasTabGuestProvider>
            </UnifiedPanelHostProvider>,
        );
        await screen.findByTestId('canvas-embed-document');
        await act(async () => { screen.getByTestId('canvas-embed-open-in-panel').click(); });
        expect(visibleTabs(readUnifiedPanelState('group-acme'), 'orchestrator')[0]).toMatchObject({
            kind: 'browser', browserUrl: 'coc://artifact/canvas-9', browserChatId: 'orchestrator', ownerWorkspaceId: 'ws-member',
        });
    });

    it('reveals the panel and focuses the same tab when opened twice', async () => {
        renderEmbed({ host: { workspaceId: 'ws-1', chatId: 'task-A' } });
        await screen.findByTestId('canvas-embed-document');
        const button = screen.getByTestId('canvas-embed-open-in-panel');

        await act(async () => { button.click(); });
        await act(async () => { button.click(); });

        // One tab per resource: a second open focuses rather than stacks.
        expect(visibleTabs(readUnifiedPanelState('ws-1'), 'task-A')).toHaveLength(1);
    });

    it('routes a repo-group member’s canvas at its own clone under the group scope', async () => {
        renderEmbed({
            host: { workspaceId: 'group-acme', chatId: 'task-A' },
            workspaceId: 'ws-member',
        });
        await screen.findByTestId('canvas-embed-document');

        await act(async () => {
            screen.getByTestId('canvas-embed-toggle').click();
            screen.getByTestId('canvas-embed-open-in-panel').click();
        });

        // Stored under the panel's scope, but read from the member clone.
        expect(visibleTabs(readUnifiedPanelState('group-acme'), 'task-A')).toHaveLength(1);
        expect(visibleTabs(readUnifiedPanelState('group-acme'), 'task-A')[0])
            .toMatchObject({ ownerWorkspaceId: 'ws-member', browserUrl: 'coc://artifact/canvas-9' });
        expect(visibleTabs(readUnifiedPanelState('ws-member'), 'task-A')).toHaveLength(0);
    });

    it('shows no open action when no unified panel hosts the embed', async () => {
        renderEmbed({ host: null });
        await screen.findByTestId('canvas-embed-document');
        expect(screen.queryByTestId('canvas-embed-open-in-panel')).toBeNull();
    });

    it('shows no open action while the panel is showing another chat', async () => {
        // The tab would be filed under this chat's scope, invisible in the
        // strip, and the reveal would pop an unrelated panel open.
        renderEmbed({ host: { workspaceId: 'ws-1', chatId: 'task-B' } });
        await screen.findByTestId('canvas-embed-document');
        expect(screen.queryByTestId('canvas-embed-open-in-panel')).toBeNull();
    });

    it('shows no open action for markdown rendered outside a chat', async () => {
        // A note body has a workspace but no conversation to own a tab.
        render(
            <UnifiedPanelHostProvider host={{ workspaceId: 'ws-1', chatId: 'task-A' }}>
                <ChatRenderContextProvider value={{ wsId: 'ws-1' }}>
                    <CanvasEmbed workspaceId="ws-1" canvasId="canvas-9" />
                </ChatRenderContextProvider>
            </UnifiedPanelHostProvider>,
        );
        await screen.findByTestId('canvas-embed-document');
        expect(screen.queryByTestId('canvas-embed-open-in-panel')).toBeNull();
    });

    it('keeps the inline preview while the canvas is still loading or failed', async () => {
        mockCanvasesGet.mockRejectedValueOnce(new Error('gone'));
        renderEmbed({ host: { workspaceId: 'ws-1', chatId: 'task-A' } });

        await waitFor(() => expect(screen.getByTestId('canvas-embed-error')).toBeTruthy());
        expect(screen.queryByTestId('canvas-embed-open-in-panel')).toBeNull();
    });
});
