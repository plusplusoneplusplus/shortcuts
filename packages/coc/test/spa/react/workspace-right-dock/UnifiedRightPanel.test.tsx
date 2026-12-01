/**
 * UnifiedRightPanel — the AC-01 shell: one right-side column, one tab strip,
 * one visible view.
 *
 * These cases pin the behavior the shell owns rather than the model: exactly
 * one panel beside the chat, keep-alive across tab switches and a collapse,
 * lazy mounting so a restored descriptor never spawns a session, the empty
 * state that creates nothing, and the persisted width/resize handle.
 *
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('../../../../src/server/spa/client/react/features/repo-detail/unified-right-panel/UnifiedWorkResourceTab', () => ({
    UnifiedWorkResourceTab: ({ tab }: { tab: { kind: string; ownerWorkspaceId: string; ownerRoutingRef?: string | null } }) => (
        <input aria-label={`${tab.kind} draft`} data-owner={tab.ownerRoutingRef ?? tab.ownerWorkspaceId} defaultValue="" />
    ),
}));

// Mock the reused heavy views by source path so Monaco / xterm / API clients
// never load here, and so mount and unmount are observable.
vi.mock('../../../../src/server/spa/client/react/features/terminal/TerminalView', () => ({
    TerminalView: ({ workspaceId }: { workspaceId: string }) => (
        <div data-testid="mock-terminal">terminal:{workspaceId}</div>
    ),
}));
vi.mock('../../../../src/server/spa/client/react/features/repo-detail/explorer/ExplorerPanel', () => ({
    ExplorerPanel: ({ workspaceId, deepLink, revealRequest }: {
        workspaceId: string; deepLink?: boolean; revealRequest?: { path: string; directory?: boolean };
    }) => (
        <div data-testid="mock-explorer" data-reveal-path={revealRequest?.path} data-reveal-directory={revealRequest?.directory}>
            explorer:{workspaceId}:{String(deepLink)}
        </div>
    ),
}));
vi.mock('../../../../src/server/spa/client/react/features/repo-detail/explorer/ContentSearchPanel', () => ({
    ContentSearchPanel: ({
        workspaceId,
        onOpenMatch,
    }: {
        workspaceId: string;
        onOpenMatch: (path: string, line: number) => void;
    }) => (
        <div data-testid="mock-content-search">
            search:{workspaceId}
            <button type="button" data-testid="mock-search-result" onClick={() => onOpenMatch('src/match.ts', 12)}>
                Open result
            </button>
        </div>
    ),
}));
vi.mock('../../../../src/server/spa/client/react/features/notes/NotesView', () => ({
    NotesView: ({ workspaceId }: { workspaceId: string }) => (
        <div data-testid="mock-notes">notes:{workspaceId}</div>
    ),
}));

// The "+" menu searches on the server and lists the chat's canvases; both are
// stubbed here so the shell cases exercise the seam, not the network.
const searchFiles = vi.fn(async () => ({ results: [] as { path: string }[] }));
// `readBlob` is here because a file tab now renders the Explorer's real buffer;
// the file view's own behavior is pinned in UnifiedPanelResourceTabs.test.tsx.
vi.mock('../../../../src/server/spa/client/react/features/repo-detail/explorer/explorerApi', () => ({
    explorerApi: {
        searchFiles: (...args: unknown[]) => searchFiles(...(args as [])),
        readBlob: async () => ({ content: '', encoding: 'utf-8', mimeType: 'text/plain' }),
        writeBlob: async () => ({ success: true }),
        readTrustedBlob: async () => ({ content: '', encoding: 'utf-8', mimeType: 'text/plain' }),
    },
}));
vi.mock('../../../../src/server/spa/client/react/shared/file-viewer/MonacoFileEditor', () => ({
    MonacoFileEditor: () => <div data-testid="mock-monaco" />,
    getMonacoLanguage: () => 'plaintext',
}));
vi.mock('../../../../src/server/spa/client/react/repos/cloneRegistry', () => ({
    getCocClientForWorkspace: () => ({
        canvases: { list: async () => [], create: async () => ({ id: 'c1', title: 'c' }) },
        workspaces: { gitInfo: async () => ({ remoteUrl: 'https://github.com/example/repo.git' }) },
    }),
    resolveCloneRoute: () => ({ kind: 'local' }),
    lookupCloneBaseUrl: () => null,
    subscribeCloneBaseUrl: () => () => {},
}));
const todoEventOwners = vi.hoisted(() => vi.fn());
vi.mock('../../../../src/server/spa/client/react/features/repo-detail/unified-right-panel/sentinelTodoChats', async importOriginal => ({
    ...(await importOriginal<object>()),
    useSentinelTodoEvents: todoEventOwners,
}));

// `PreviewPane` opens a language document for every live repo file; this suite
// is about panel behaviour, not language support.
vi.mock('../../../../src/server/spa/client/react/features/language-servers/languageServerClient',
    async () => await import('../language-servers/inertTransportMock'));


import { UnifiedRightPanel } from '../../../../src/server/spa/client/react/features/repo-detail/unified-right-panel/UnifiedRightPanel';
import { isBrowserDemoChatInView, resetBrowserDemosForTest, subscribeBrowserDemos } from '../../../../src/server/spa/client/react/shared/file-path/browser-demo';
import { OPEN_BROWSER_URL_EVENT, type BrowserDemoState } from '../../../../src/server/spa/client/react/shared/file-path/browser-bridge';
import { WorkspaceSettingsProvider } from '../../../../src/server/spa/client/react/features/repo-settings/WorkspaceSettingsHost';
import { openPanelWorkspaceResource } from '../../../../src/server/spa/client/react/features/repo-detail/unified-right-panel/unifiedPanelWorkspaceResources';
import { _resetRuntimeConfig, applyRuntimeConfigPatch } from '../../../../src/server/spa/client/react/utils/config';
import {
    inheritDraftPanelTabs,
} from '../../../../src/server/spa/client/react/features/repo-detail/unified-right-panel/unifiedPanelOpen';
import {
    clearUnifiedPanelState,
    readUnifiedPanelState,
    writeUnifiedPanelState,
} from '../../../../src/server/spa/client/react/features/repo-detail/unified-right-panel/unifiedPanelStore';
import { canvasPageInput, notesPageInput } from '../../../../src/server/spa/client/react/features/repo-detail/unified-right-panel/unifiedBrowserTabs';
import {
    EMPTY_UNIFIED_PANEL,
    activateTab,
    openTab,
    unifiedTabId,
} from '../../../../src/server/spa/client/react/features/repo-detail/unified-right-panel/unifiedPanelTabsModel';
import {
    clearUnifiedTreeState,
    writeUnifiedTreeState,
} from '../../../../src/server/spa/client/react/features/repo-detail/unified-right-panel/unifiedPanelTree';
import type { WorkspaceDockController } from '../../../../src/server/spa/client/react/features/repo-detail/useWorkspaceDock';
import {
    openWorkspaceDock,
    workspaceDockOpenStorageKey,
} from '../../../../src/server/spa/client/react/features/repo-detail/WorkspaceDockToggle';

import { publishSentinelTodoChat, clearSentinelTodoChats } from '../../../../src/server/spa/client/react/features/repo-detail/unified-right-panel/sentinelTodoChats';

const WS = 'ws-1';
/** The web tab showing `coc://terminal` for `owner`; its id is minted when it opens. */
const terminalTabId = (owner = WS) => readUnifiedPanelState(WS).workspaceTabs
    .find(tab => tab.browserUrl === 'coc://terminal' && tab.ownerWorkspaceId === owner)!.id;

/**
 * A dock controller stub. The real one is exercised by
 * useWorkspaceDock.test; the panel only reads open/width/target from it.
 */
function dockStub(overrides: Partial<WorkspaceDockController> = {}): WorkspaceDockController {
    return {
        isOpen: true,
        toggleOpen: vi.fn(),
        mode: 'explorer',
        selectMode: vi.fn(),
        target: WS,
        setTarget: vi.fn(),
        targets: [],
        width: 420,
        maxWidth: 900,
        isDragging: false,
        handleMouseDown: vi.fn(),
        handleTouchStart: vi.fn(),
        ...overrides,
    };
}

function renderPanel(props: Partial<React.ComponentProps<typeof UnifiedRightPanel>> = {}) {
    const dock = props.dock ?? dockStub();
    return render(<UnifiedRightPanel workspaceId={WS} dock={dock} {...props} />);
}

/** Open a workspace resource through the "+" menu, as a user would. */
async function openViaMenu(testId: string) {
    await act(async () => { fireEvent.click(screen.getByTestId('unified-panel-open-menu')); });
    await act(async () => { fireEvent.click(screen.getByTestId(testId)); });
}

describe('UnifiedRightPanel', () => {
    it.each([
        { workspaceId: 'ws-2', routingRef: 'remote:server-a:ws-2' },
        { workspaceId: WS, routingRef: 'remote:server-b:ws-1' },
    ])('pauses an equal-ID recording on workspace/server departure: %j', async next => {
        const listeners: Array<(state: BrowserDemoState) => void> = [];
        const command = vi.fn().mockResolvedValue({ ok: true, drafts: [] });
        (window as { cocDesktop?: unknown }).cocDesktop = { browser: { onNewTab: () => () => {}, demo: {
            command, onState: (callback: (state: BrowserDemoState) => void) => { listeners.push(callback); return () => {}; },
        } } };
        const owner = { workspaceId: WS, routingRef: 'remote:server-a:ws-1', processId: 'chat-1' };
        subscribeBrowserDemos(() => {});
        const dock = dockStub();
        const view = renderPanel({ routingRef: owner.routingRef, chatId: 'queue_chat-1', dock });
        act(() => listeners.forEach(listener => listener({ id: 'demo', owner, status: 'recording',
            stepCount: 0, tabCount: 1, viewIds: [], incomplete: false })));
        expect(isBrowserDemoChatInView(owner)).toBe(true);
        expect(command).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'pause' }));
        view.rerender(<UnifiedRightPanel {...next} chatId="queue_chat-1" dock={dock} />);
        expect(isBrowserDemoChatInView(owner)).toBe(false);
        await waitFor(() => expect(command).toHaveBeenCalledWith({ action: 'pause', id: 'demo', reason: 'scope' }));
    });

    it('uses the selected member owner, not the group scope or dock target, for recording visibility', async () => {
        const owner = { workspaceId: WS, routingRef: 'remote:server-a:ws-1', processId: 'chat-1' };
        const props = { workspaceId: 'group-g', routingRef: 'remote:server-a:group-g', chatId: 'old-group-chat', dock: dockStub() };
        const view = renderPanel({ ...props, viewingChatOwner: owner });
        expect(isBrowserDemoChatInView(owner)).toBe(true);
        expect(isBrowserDemoChatInView({ ...owner, workspaceId: 'group-g', routingRef: props.routingRef })).toBe(false);
        view.rerender(<UnifiedRightPanel {...props} viewingChatOwner={{ ...owner, workspaceId: 'ws-2', routingRef: 'remote:server-a:ws-2' }} />);
        expect(isBrowserDemoChatInView(owner)).toBe(false);
        view.rerender(<UnifiedRightPanel {...props} viewingChatOwner={null} />);
        expect(isBrowserDemoChatInView({ workspaceId: 'group-g', routingRef: props.routingRef, processId: 'old-group-chat' })).toBe(false);
    });

    it.each(['group-web', 'remote:server-a:group-web', WS])(
        'hides browser repo names only for group panels (%s) without changing owners', workspaceId => {
            let state = EMPTY_UNIFIED_PANEL;
            for (const owner of ['one', 'two']) {
                state = openTab(state, {
                    kind: 'browser', ownerWorkspaceId: owner, ownerRoutingRef: `remote:server-a:${owner}`,
                    resourceId: 'page', label: 'Same page', repoLabel: `Repo ${owner}`,
                });
            }
            writeUnifiedPanelState(workspaceId, state);
            renderPanel({ workspaceId });
            const tabs = readUnifiedPanelState(workspaceId).workspaceTabs;
            expect(tabs).toHaveLength(2);
            expect(new Set(tabs.map(tab => tab.id)).size).toBe(2);
            for (const tab of tabs) {
                const node = screen.getByTestId(`unified-panel-tab-${tab.id}`);
                expect(node.getAttribute('title')).toBe(workspaceId === WS ? `Same page — ${tab.repoLabel}` : 'Same page');
            }
            fireEvent.click(screen.getByTestId(`unified-panel-tab-${tabs[0].id}`));
            const selected = readUnifiedPanelState(workspaceId);
            expect(selected.activeByScope['@workspace']).toBe(tabs[0].id);
            expect(selected.workspaceTabs).toEqual(tabs);
        },
    );

    it.each([null, 'remote:server-a:group-g'])('keeps a member Sentinel owner on the group server (%s)', routingRef => {
        publishSentinelTodoChat('group-g', 'chat-s', { ownerWorkspaceId: WS, processId: 'chat-s', title: 'Sentinel' });
        try {
            renderPanel({ workspaceId: 'group-g', chatId: 'chat-s', routingRef });
            expect(todoEventOwners).toHaveBeenLastCalledWith({
                ownerWorkspaceId: WS, processId: 'chat-s',
                ownerRoutingRef: routingRef === null ? null : 'remote:server-a:ws-1',
            }, expect.any(Function));
        } finally {
            cleanup();
            clearSentinelTodoChats();
            todoEventOwners.mockClear();
        }
    });

    it('claims directory clicks for its selected chat and opens Explorer without a file tab', () => {
        const dock = dockStub({ setTarget: vi.fn(() => true) });
        renderPanel({ chatId: 'chat-1', dock });
        const detail = { scopeWorkspaceId: WS, chatId: 'chat-1', ownerWorkspaceId: WS,
            ownerRoutingRef: null, path: 'src', handled: false };
        act(() => window.dispatchEvent(new CustomEvent('coc-open-panel-directory', { detail })));
        expect(detail.handled).toBe(true);
        expect(dock.setTarget).toHaveBeenCalledWith(WS);
        // Already open in Explorer mode: selecting it again would toggle the panel closed.
        expect(dock.selectMode).not.toHaveBeenCalled();
        expect(screen.getByTestId('mock-explorer')).toHaveAttribute('data-reveal-path', 'src');
        expect(screen.getByTestId('mock-explorer')).toHaveAttribute('data-reveal-directory', 'true');
        expect(readUnifiedPanelState(WS).chatTabs['chat-1']).toBeUndefined();
    });

    it('switches a Search-mode panel to Explorer for directory clicks', () => {
        const dock = dockStub({ mode: 'search', setTarget: vi.fn(() => true) });
        renderPanel({ chatId: 'chat-1', dock });
        const detail = { scopeWorkspaceId: WS, chatId: 'chat-1', ownerWorkspaceId: WS,
            ownerRoutingRef: null, path: 'src', handled: false };
        act(() => window.dispatchEvent(new CustomEvent('coc-open-panel-directory', { detail })));
        expect(dock.selectMode).toHaveBeenCalledTimes(1);
        expect(dock.selectMode).toHaveBeenCalledWith('explorer');
    });

    it('ignores directory requests for another chat or clone owner', () => {
        const dock = dockStub({ setTarget: vi.fn(() => true) });
        renderPanel({ chatId: 'chat-1', dock, routingRef: null });
        for (const override of [{ chatId: 'chat-2' }, { ownerRoutingRef: 'remote:server-b:ws-1' }]) {
            const detail = { scopeWorkspaceId: WS, chatId: 'chat-1', ownerWorkspaceId: WS,
                ownerRoutingRef: null as string | null, path: 'src', handled: false, ...override };
            act(() => window.dispatchEvent(new CustomEvent('coc-open-panel-directory', { detail })));
            expect(detail.handled).toBe(false);
        }
        expect(dock.setTarget).not.toHaveBeenCalled();
    });
    beforeEach(() => {
        localStorage.clear();
        clearUnifiedPanelState();
        clearUnifiedTreeState();
    });
    afterEach(() => {
        cleanup();
        resetBrowserDemosForTest();
        clearUnifiedPanelState();
        clearUnifiedTreeState();
        delete (window as { cocDesktop?: unknown }).cocDesktop;
    });

    describe('grouped resource tab shell', () => {
        afterEach(() => {
            _resetRuntimeConfig();
            delete (window as { __DASHBOARD_CONFIG__?: unknown }).__DASHBOARD_CONFIG__;
        });

        function seedCanvasBurst() {
            let state = openTab(EMPTY_UNIFIED_PANEL, notesPageInput({ ownerWorkspaceId: WS, chatId: 'chat-a', browserChatId: null }));
            state = openTab(state, {
                kind: 'file', ownerWorkspaceId: WS, chatId: 'chat-a', resourceId: 'src/a.ts', label: 'a.ts',
            });
            for (let index = 1; index <= 5; index++) {
                state = openTab(state, canvasPageInput({ id: `canvas-${index}`, title: `Canvas ${index}` }, {
                    ownerWorkspaceId: WS, chatId: 'chat-a', browserChatId: 'chat-a',
                }));
            }
            writeUnifiedPanelState(WS, state);
            return state;
        }

        it.each([
            { nested: true, groups: false }, { nested: true, groups: true },
            { nested: false, groups: false }, { nested: false, groups: true },
        ])('ignores stale category bootstrap and live flags without changing tabs or groups (%j)', async ({ nested, groups }) => {
            const flags = { panelTabCategoriesEnabled: true, panelTabGroupsEnabled: groups, panelTabReorderingEnabled: false };
            Object.defineProperty(window, '__DASHBOARD_CONFIG__', {
                configurable: true,
                value: { apiBasePath: '/api', wsPath: '/ws', ...(nested ? { features: flags } : flags) },
            });
            const seeded = seedCanvasBurst();
            const activeId = seeded.activeByScope['chat-a'];
            const file = { kind: 'file' as const, ownerWorkspaceId: 'member-repo',
                ownerRoutingRef: 'remote:server-a:member-repo', chatId: 'chat-a',
                resourceId: 'src/b.ts', label: 'b.ts' };
            const state = activateTab(openTab(seeded, file), 'chat-a', activeId);
            writeUnifiedPanelState(WS, state);
            const otherScope = openTab(EMPTY_UNIFIED_PANEL, { ...file, chatId: 'chat-b' });
            writeUnifiedPanelState('ws-2', otherScope);
            renderPanel({ chatId: 'chat-a' });
            await waitFor(() => expect(screen.getByTestId(`unified-panel-view-${activeId}`)).toBeTruthy());
            const view = screen.getByTestId(`unified-panel-view-${activeId}`);
            const tabIds = () => screen.getAllByRole('tab').map(node => node.getAttribute('data-tab-id'));
            const renderedIds = tabIds();
            expect(screen.getAllByRole('tab').filter(node => node.getAttribute('data-kind') === 'file')).toHaveLength(2);
            expect(screen.getAllByRole('tab').filter(node => node.querySelector('[data-icon="canvas-palette"]'))).toHaveLength(groups ? 3 : 1);
            expect(screen.queryByTestId('unified-panel-category-canvas')).toBeNull();
            if (groups) {
                expect(screen.getByRole('button', { name: 'Canvas, 5 tabs' })).toBeTruthy();
                expect(screen.getByTestId('unified-panel-group-overflow-canvas')).toHaveTextContent('+2');
            } else {
                expect(screen.getByTestId('unified-panel-tab-section-divider')).toBeTruthy();
                expect(screen.getByTestId('unified-panel-canvas-stack')).toHaveTextContent('Canvases 5');
            }

            for (const enabled of [false, true]) {
                act(() => { applyRuntimeConfigPatch({ panelTabCategoriesEnabled: enabled }); });
                expect(tabIds()).toEqual(renderedIds);
                expect(screen.getByTestId(`unified-panel-view-${activeId}`)).toBe(view);
                expect(readUnifiedPanelState(WS)).toBe(state);
                expect(readUnifiedPanelState('ws-2')).toBe(otherScope);
            }
            fireEvent.click(screen.getByTestId(`unified-panel-tab-${unifiedTabId(file)}`));
            expect(screen.getByTestId(`unified-panel-tab-${unifiedTabId(file)}`)).toHaveAttribute('aria-selected', 'true');
            expect(readUnifiedPanelState(WS).chatTabs).toBe(state.chatTabs);
            expect(readUnifiedPanelState('ws-2')).toBe(otherScope);
        });

        it('renders grouped tabs by default and replaces the active canvas header count chip with group overflow', async () => {
            // No flag set: the shipped default groups the strip.
            const state = seedCanvasBurst();
            const activeId = state.activeByScope['chat-a'];
            renderPanel({ chatId: 'chat-a' });

            expect(screen.getByRole('button', { name: 'Tools, 1 tabs' })).toHaveAttribute('aria-expanded', 'true');
            expect(screen.getByRole('button', { name: 'Files, 1 tabs' })).toHaveAttribute('aria-expanded', 'true');
            expect(screen.getByRole('button', { name: 'Canvas, 5 tabs' })).toHaveAttribute('aria-expanded', 'true');
            expect(screen.getByTestId('unified-panel-group-overflow-canvas')).toHaveTextContent('+2');
            expect(screen.queryByTestId('unified-panel-canvas-stack')).toBeNull();
            expect(screen.getByTestId(`unified-panel-tab-${activeId}`)).toHaveAttribute('aria-selected', 'true');
            await waitFor(() => expect(screen.getByTestId(`unified-panel-view-${activeId}`)).toBeTruthy());
            expect(readUnifiedPanelState(WS)).toBe(state);
        });

        it('reacts to live grouping config changes without replacing the active view or saved tab state', async () => {
            applyRuntimeConfigPatch({ panelTabGroupsEnabled: false });
            const state = seedCanvasBurst();
            const activeId = state.activeByScope['chat-a'];
            renderPanel({ chatId: 'chat-a' });
            await waitFor(() => expect(screen.getByTestId('unified-panel-canvas-stack')).toHaveTextContent('Canvases 5'));
            const view = screen.getByTestId(`unified-panel-view-${activeId}`);
            expect(screen.queryByTestId('unified-panel-group-canvas')).toBeNull();

            act(() => { applyRuntimeConfigPatch({ panelTabGroupsEnabled: true }); });
            expect(screen.getByRole('button', { name: 'Canvas, 5 tabs' })).toBeTruthy();
            expect(screen.getByTestId('unified-panel-group-overflow-canvas')).toHaveTextContent('+2');
            expect(screen.queryByTestId('unified-panel-canvas-stack')).toBeNull();
            expect(screen.getByTestId(`unified-panel-view-${activeId}`)).toBe(view);
            expect(readUnifiedPanelState(WS)).toBe(state);

            act(() => { applyRuntimeConfigPatch({ panelTabGroupsEnabled: false }); });
            expect(screen.queryByTestId('unified-panel-group-canvas')).toBeNull();
            expect(screen.getByTestId('unified-panel-canvas-stack')).toHaveTextContent('Canvases 5');
            expect(screen.getByTestId(`unified-panel-view-${activeId}`)).toBe(view);
            expect(readUnifiedPanelState(WS)).toBe(state);
        });

        it('persists folds across chat switches and remounts while keeping panel workspaces isolated', async () => {
            applyRuntimeConfigPatch({ panelTabGroupsEnabled: true });
            function seedFiles(workspaceId: string) {
                let state = EMPTY_UNIFIED_PANEL;
                for (const chatId of ['chat-a', 'chat-b']) {
                    for (const resourceId of ['src/first.ts', 'src/second.ts']) {
                        state = openTab(state, {
                            kind: 'file', ownerWorkspaceId: workspaceId, chatId, resourceId, label: resourceId,
                        });
                    }
                }
                writeUnifiedPanelState(workspaceId, state);
                return state;
            }
            const firstState = seedFiles(WS);
            const otherState = seedFiles('other-workspace');
            const { rerender, unmount } = renderPanel({ chatId: 'chat-a' });
            fireEvent.click(screen.getByRole('button', { name: 'Files, 2 tabs' }));
            expect(screen.getByRole('button', { name: 'Files, 2 tabs' })).toHaveAttribute('aria-expanded', 'false');
            expect(screen.getAllByRole('tab')).toHaveLength(1);
            expect(screen.getByTestId(`unified-panel-tab-${firstState.activeByScope['chat-a']}`)).toHaveAttribute('aria-selected', 'true');

            rerender(<UnifiedRightPanel workspaceId={WS} chatId="chat-b" dock={dockStub()} />);
            expect(screen.getByRole('button', { name: 'Files, 2 tabs' })).toHaveAttribute('aria-expanded', 'false');
            expect(screen.getAllByRole('tab')).toHaveLength(1);
            expect(screen.getByTestId(`unified-panel-tab-${firstState.activeByScope['chat-b']}`)).toHaveAttribute('aria-selected', 'true');

            rerender(<UnifiedRightPanel workspaceId="other-workspace" chatId="chat-b"
                dock={dockStub({ target: 'other-workspace' })} />);
            expect(screen.getByRole('button', { name: 'Files, 2 tabs' })).toHaveAttribute('aria-expanded', 'true');
            expect(screen.getAllByRole('tab')).toHaveLength(2);
            expect(readUnifiedPanelState('other-workspace')).toBe(otherState);
            unmount();
            renderPanel({ chatId: 'chat-a' });
            expect(screen.getByRole('button', { name: 'Files, 2 tabs' })).toHaveAttribute('aria-expanded', 'false');
            expect(screen.getAllByRole('tab')).toHaveLength(1);
            await waitFor(() => expect(readUnifiedPanelState(WS)).toBe(firstState));
        });

        it('retains fold preferences while live grouping is disabled and re-enabled', () => {
            applyRuntimeConfigPatch({ panelTabGroupsEnabled: true });
            seedCanvasBurst();
            renderPanel({ chatId: 'chat-a' });
            fireEvent.click(screen.getByRole('button', { name: 'Canvas, 5 tabs' }));
            expect(screen.getByRole('button', { name: 'Canvas, 5 tabs' })).toHaveAttribute('aria-expanded', 'false');

            act(() => { applyRuntimeConfigPatch({ panelTabGroupsEnabled: false }); });
            expect(screen.queryByTestId('unified-panel-group-canvas')).toBeNull();
            act(() => { applyRuntimeConfigPatch({ panelTabGroupsEnabled: true }); });
            expect(screen.getByRole('button', { name: 'Canvas, 5 tabs' })).toHaveAttribute('aria-expanded', 'false');
            expect(screen.queryByTestId('unified-panel-group-overflow-canvas')).toBeNull();
            expect(screen.getAllByRole('tab').filter(node => node.querySelector('[data-icon="canvas-palette"]'))).toHaveLength(1);
        });

        it.each(['Alt+ArrowRight', 'Move right menu'] as const)(
            'restores focus to group overflow when %s moves a nonactive tab beyond the cap',
            async gesture => {
                applyRuntimeConfigPatch({ panelTabGroupsEnabled: true });
                let state = EMPTY_UNIFIED_PANEL;
                for (let index = 1; index <= 5; index++) {
                    state = openTab(state, {
                        kind: 'file', ownerWorkspaceId: WS, chatId: 'chat-a',
                        resourceId: `src/file-${index}.ts`, label: `file-${index}.ts`,
                    });
                }
                writeUnifiedPanelState(WS, state);
                const files = state.chatTabs['chat-a'];
                renderPanel({ chatId: 'chat-a' });
                const origin = screen.getByTestId(`unified-panel-tab-${files[1].id}`);
                origin.focus();
                expect(document.activeElement).toBe(origin);
                if (gesture === 'Alt+ArrowRight') {
                    fireEvent.keyDown(origin, { key: 'ArrowRight', altKey: true });
                } else {
                    fireEvent.contextMenu(origin);
                    fireEvent.click(screen.getByRole('menuitem', { name: 'Move right' }));
                }

                await waitFor(() => {
                    expect(screen.queryByTestId(`unified-panel-tab-${files[1].id}`)).toBeNull();
                    expect(document.activeElement).toBe(screen.getByTestId('unified-panel-group-overflow-files'));
                });
                expect(readUnifiedPanelState(WS).orderByScope?.['chat-a']).toEqual([
                    files[0].id, files[2].id, files[1].id, files[3].id, files[4].id,
                ]);
                expect(screen.getByTestId(`unified-panel-tab-${files[4].id}`)).toHaveAttribute('aria-selected', 'true');
            },
        );
    });

    it('keeps closed work-resource drafts inside their hosting panel scope', async () => {
        const rendered = renderPanel({ dock: dockStub({ target: 'member-a' }) });
        await openViaMenu('unified-panel-open-coc-work-items');
        const first = screen.getByRole('textbox', { name: 'work-items draft' });
        fireEvent.change(first, { target: { value: 'scope one' } });
        rendered.rerender(<UnifiedRightPanel workspaceId="another-group" dock={dockStub({ target: 'member-a' })} />);
        await openViaMenu('unified-panel-open-coc-work-items');
        const second = screen.getByRole('textbox', { name: 'work-items draft' });
        expect(second).not.toBe(first);
        expect(second).toHaveValue('');
    });

    it.each(['work-items', 'pull-requests'] as const)('opens/focuses one member-owned %s tool and retains drafts through close and target changes', async kind => {
        const view = (target: string, chatId: string) => <UnifiedRightPanel workspaceId={WS}
            routingRef="remote:server-a:ws-1" chatId={chatId} dock={dockStub({ target })} />;
        const rendered = render(view('member-a', 'chat-1'));
        await openViaMenu(`unified-panel-open-coc-${kind}`);
        const input = screen.getByRole('textbox', { name: `${kind} draft` });
        expect(input).toHaveAttribute('data-owner', 'remote:server-a:member-a');
        fireEvent.change(input, { target: { value: 'pending' } });
        const first = readUnifiedPanelState(WS).workspaceTabs[0];
        await openViaMenu(`unified-panel-open-coc-${kind}`);
        expect(readUnifiedPanelState(WS).workspaceTabs).toHaveLength(1);
        rendered.rerender(view('member-b', 'chat-2'));
        await openViaMenu(`unified-panel-open-coc-${kind}`);
        expect(readUnifiedPanelState(WS).workspaceTabs).toHaveLength(2);
        fireEvent.click(screen.getByTestId(`unified-panel-tab-${first.id}`));
        expect(screen.getByRole('textbox', { name: `${kind} draft` })).toBe(input);
        expect(input).toHaveValue('pending');
        fireEvent.click(screen.getByTestId(`unified-panel-tab-close-${first.id}`));
        rendered.rerender(view('member-a', 'chat-2'));
        await openViaMenu(`unified-panel-open-coc-${kind}`);
        expect(screen.getByRole('textbox', { name: `${kind} draft` })).toBe(input);
        expect(input).toHaveValue('pending');
    });

    it.each([null, 'remote:server-a:ws-1'])('opens, focuses and closes Settings on its panel owner, not the dock target (%s)', async routingRef => {
        const ownerKey = routingRef ?? WS;
        const view = (target: string, chatId: string) => (
            <WorkspaceSettingsProvider ownerKey={ownerKey}
                renderPage={() => <input aria-label="Settings draft" defaultValue="" />}>
                <UnifiedRightPanel workspaceId={WS} routingRef={routingRef} chatId={chatId}
                    dock={dockStub({ target })} />
            </WorkspaceSettingsProvider>
        );
        const rendered = render(view('member-a', 'chat-1'));
        await openViaMenu('unified-panel-open-settings');
        const input = screen.getByRole('textbox', { name: 'Settings draft' });
        fireEvent.change(input, { target: { value: 'pending' } });
        const first = readUnifiedPanelState(WS).workspaceTabs[0];
        expect(first).toMatchObject({ kind: 'browser', browserUrl: 'coc://settings', ownerWorkspaceId: WS, ownerRoutingRef: routingRef, chatId: null });
        rendered.rerender(view('member-b', 'chat-2'));
        await openViaMenu('unified-panel-open-settings');
        expect(readUnifiedPanelState(WS).workspaceTabs).toHaveLength(1);
        expect(readUnifiedPanelState(WS).activeByScope['chat-2']).toBe(first.id);
        expect(screen.getByRole('textbox', { name: 'Settings draft' })).toBe(input);
        expect(input).toHaveValue('pending');
        fireEvent.click(screen.getByTestId(`unified-panel-tab-close-${first.id}`));
        expect(readUnifiedPanelState(WS).workspaceTabs).toHaveLength(0);
        await openViaMenu('unified-panel-open-settings');
        expect(screen.getByRole('textbox', { name: 'Settings draft' })).toBe(input);
        expect(input).toHaveValue('pending');
    });

    it('always offers Notes and Settings, whatever the runtime config carries', async () => {
        applyRuntimeConfigPatch({ panelSettingsEnabled: false, notesEnabled: false } as Record<string, unknown>);
        render(<WorkspaceSettingsProvider ownerKey={WS} renderPage={() => null}>
            <UnifiedRightPanel workspaceId={WS} dock={dockStub()} />
        </WorkspaceSettingsProvider>);
        await act(async () => { fireEvent.click(screen.getByTestId('unified-panel-open-menu')); });
        expect(screen.getByTestId('unified-panel-open-notes')).toBeTruthy();
        expect(screen.getByTestId('unified-panel-open-settings')).toBeTruthy();
        _resetRuntimeConfig();
    });

    it('lets an outside link open and refocus the same Settings tab with its pending draft', async () => {
        render(<WorkspaceSettingsProvider ownerKey={WS} renderPage={() => <input aria-label="Shared settings" />}>
            <UnifiedRightPanel workspaceId={WS} routingRef={null} chatId="chat-1" dock={dockStub()} />
        </WorkspaceSettingsProvider>);
        act(() => { openPanelWorkspaceResource('settings', { workspaceId: WS, routingRef: null, chatId: 'chat-1' }); });
        const input = screen.getByRole('textbox', { name: 'Shared settings' });
        fireEvent.change(input, { target: { value: 'pending' } });
        expect(screen.getByTestId('panel-settings-host')).toContainElement(input);
        await openViaMenu('unified-panel-open-notes');
        const settingsId = readUnifiedPanelState(WS).workspaceTabs.find(tab => tab.browserUrl === 'coc://settings')!.id;
        expect(readUnifiedPanelState(WS).activeByScope['chat-1']).not.toBe(settingsId);
        act(() => { openPanelWorkspaceResource('settings', { workspaceId: WS, routingRef: null, chatId: 'chat-1' }); });
        expect(readUnifiedPanelState(WS).activeByScope['chat-1']).toBe(settingsId);
        expect(screen.getByRole('textbox', { name: 'Shared settings' })).toBe(input);
        expect(input).toHaveValue('pending');
        expect(readUnifiedPanelState(WS).workspaceTabs.filter(tab => tab.browserUrl === 'coc://settings')).toHaveLength(1);
    });

    describe('desktop HTML page tabs', () => {
        let stateListener: ((state: { pageId: string; status: 'loading' | 'loaded' | 'failed'; error?: string }) => void) | undefined;
        const bridge = {
            open: vi.fn(async () => ({ ok: true as const })),
            close: vi.fn(),
            hide: vi.fn(),
            reload: vi.fn(),
            openExternal: vi.fn(),
            setBounds: vi.fn(),
            onState: vi.fn((callback: typeof stateListener) => {
                stateListener = callback;
                return () => { stateListener = undefined; };
            }),
        };
        const filePath = '/workspace/pages/demo.html';
        const tabId = unifiedTabId({
            kind: 'html-page', ownerWorkspaceId: WS, ownerRoutingRef: null,
            chatId: null, resourceId: filePath,
        });
        const openPage = (path = filePath, pageId = 'page-1', scopeWsId = WS, wsId = WS) => {
            const detail = { pageId, filePath: path, wsId, scopeWsId, handled: false };
            act(() => {
                window.dispatchEvent(new CustomEvent('coc-open-html-page', { detail }));
            });
            return detail;
        };

        beforeEach(() => {
            localStorage.clear();
            clearUnifiedPanelState();
            clearUnifiedTreeState();
            vi.clearAllMocks();
            stateListener = undefined;
            Object.defineProperty(window, 'cocDesktop', { value: { htmlPage: bridge }, configurable: true });
        });
        afterEach(() => {
            cleanup();
            clearUnifiedPanelState();
            clearUnifiedTreeState();
            delete (window as { cocDesktop?: unknown }).cocDesktop;
        });

        it('opens, deduplicates and focuses a per-file tab with its filename', async () => {
            renderPanel({ chatId: 'chat-1' });
            expect(openPage().handled).toBe(true);
            expect(screen.getByTestId(`unified-panel-tab-${tabId}`).textContent).toContain('demo.html');
            openPage('/workspace/other.htm', 'page-2');
            expect(screen.getAllByRole('tab')).toHaveLength(2);
            openPage();
            expect(screen.getAllByRole('tab')).toHaveLength(2);
            expect(screen.getByTestId(`unified-panel-tab-${tabId}`).getAttribute('aria-selected')).toBe('true');
            expect(bridge.open).toHaveBeenCalledWith('page-1', filePath);
            await waitFor(() => expect(screen.getAllByTestId('html-page-placeholder')).toHaveLength(2));
        });

        it('routes toolbar actions and inline failure fallback to the source viewer', async () => {
            renderPanel({ chatId: 'chat-1' });
            openPage();
            await screen.findByTestId('html-page-placeholder');
            const sourceEvents: CustomEvent[] = [];
            const collect = (event: Event) => sourceEvents.push(event as CustomEvent);
            window.addEventListener('coc-open-source-canvas', collect);
            try {
                await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Reload' })); });
                await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Open in system browser' })); });
                await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'View source' })); });
                expect(bridge.reload).toHaveBeenCalledWith('page-1');
                expect(bridge.openExternal).toHaveBeenCalledWith('page-1');
                expect(sourceEvents[0].detail).toEqual({ filePath, wsId: WS, chatId: 'chat-1', forceSourceViewer: true });

                act(() => stateListener?.({ pageId: 'page-1', status: 'failed', error: 'File not found' }));
                expect(screen.getByRole('alert').textContent).toContain('File not found');
                expect(screen.getByTestId(`unified-panel-tab-error-${tabId}`)).toBeTruthy();
                expect(bridge.hide).toHaveBeenCalledWith('page-1');
                await act(async () => { fireEvent.click(screen.getByRole('alert').querySelector('button')!); });
                expect(sourceEvents).toHaveLength(2);
            } finally {
                window.removeEventListener('coc-open-source-canvas', collect);
            }
        });

        it('tracks geometry, hides on tab switch/collapse/menu, and closes the native view', async () => {
            const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(50, 90, 300, 220));
            try {
                const { rerender } = renderPanel({ chatId: 'chat-1' });
                openPage();
                await waitFor(() => expect(bridge.setBounds).toHaveBeenCalledWith('page-1', { x: 50, y: 90, width: 300, height: 220 }));
                rect.mockReturnValue(new DOMRect(80, 90, 250, 220));
                fireEvent(window, new Event('resize'));
                await waitFor(() => expect(bridge.setBounds).toHaveBeenCalledWith(
                    'page-1', { x: 80, y: 90, width: 250, height: 220 },
                ));
                await openViaMenu('unified-panel-open-terminal');
                expect(bridge.hide).toHaveBeenCalledWith('page-1');
                await act(async () => { fireEvent.click(screen.getByTestId(`unified-panel-tab-${tabId}`)); });
                await act(async () => { fireEvent.click(screen.getByTestId('unified-panel-open-menu')); });
                expect(bridge.hide).toHaveBeenCalledWith('page-1');
                fireEvent.keyDown(document, { key: 'Escape' });
                bridge.hide.mockClear();
                fireEvent.contextMenu(screen.getByTestId(`unified-panel-tab-${tabId}`));
                await waitFor(() => expect(bridge.hide).toHaveBeenCalledWith('page-1'));
                bridge.setBounds.mockClear();
                fireEvent.keyDown(document, { key: 'Escape' });
                await waitFor(() => expect(bridge.setBounds).toHaveBeenCalledWith('page-1', { x: 80, y: 90, width: 250, height: 220 }));
                rerender(<UnifiedRightPanel workspaceId={WS} chatId="chat-1" dock={dockStub({ isOpen: false })} />);
                expect(bridge.hide).toHaveBeenCalledWith('page-1');
                rerender(<UnifiedRightPanel workspaceId={WS} chatId="chat-1" dock={dockStub()} />);
                await act(async () => { fireEvent.click(screen.getByTestId(`unified-panel-tab-close-${tabId}`)); });
                expect(bridge.close).toHaveBeenCalledWith('page-1');
                expect(screen.queryByTestId(`unified-panel-tab-${tabId}`)).toBeNull();
            } finally {
                rect.mockRestore();
            }
        });

        it('does not claim pages for another panel scope', () => {
            renderPanel({ chatId: 'chat-1' });
            expect(openPage(filePath, 'page-1', 'group-other').handled).toBe(false);
            expect(screen.queryAllByRole('tab')).toHaveLength(0);
        });

        it('persists a page tab and reattaches its view by page id after a reload', async () => {
            renderPanel({ chatId: 'chat-1' });
            openPage();
            const stored = localStorage.getItem(`unified-right-panel:${WS}:tabs`)!;
            expect(stored).toContain('html-page');
            expect(stored).toContain('page-1');
            cleanup();
            localStorage.setItem(`unified-right-panel:${WS}:tabs`, stored);
            vi.clearAllMocks();
            renderPanel({ chatId: 'chat-1' });
            expect(readUnifiedPanelState(WS).workspaceTabs[0]).toMatchObject({ kind: 'html-page', htmlPageId: 'page-1', resourceId: filePath });
            expect(screen.getByTestId(`unified-panel-tab-${tabId}`).getAttribute('aria-selected')).toBe('true');
            await waitFor(() => expect(bridge.open).toHaveBeenCalledWith('page-1', filePath));
        });

        it('accepts a group-scoped page owned by a local member repo', () => {
            renderPanel({ workspaceId: 'group-one', chatId: 'chat-1' });
            const detail = openPage('/workspace/member/index.htm', 'group-page', 'group-one', 'member-one');
            expect(detail.handled).toBe(true);
            const tabs = readUnifiedPanelState('group-one').workspaceTabs;
            expect(tabs).toHaveLength(1);
            expect(tabs[0].ownerWorkspaceId).toBe('member-one');
            expect(tabs[0].label).toBe('index.htm');
        });
    });

    describe('browser tabs', () => {
        const browserTabs = () => screen.queryAllByRole('tab').filter(tab => (tab.getAttribute('data-testid') ?? '').includes('browser'));

        it('opens blank and pasted-URL tabs, keeps them across chats, and never persists them', async () => {
            const { rerender } = renderPanel({ chatId: 'chat-1' });
            await openViaMenu('unified-panel-open-browser');
            expect(browserTabs()).toHaveLength(1);
            expect(browserTabs()[0].textContent).toContain('New Tab');
            expect((screen.getByTestId('browser-address') as HTMLInputElement).value).toBe('');

            await act(async () => { fireEvent.click(screen.getByTestId('unified-panel-open-menu')); });
            fireEvent.change(screen.getByTestId('unified-panel-open-menu-search'), { target: { value: 'example.com/docs' } });
            await waitFor(() => expect(screen.getByTestId('unified-panel-open-menu-url')).toBeTruthy());
            await act(async () => { fireEvent.click(screen.getByTestId('unified-panel-open-menu-url')); });
            expect(browserTabs()).toHaveLength(2);
            expect(browserTabs()[1].textContent).toContain('example.com');
            expect(browserTabs()[1].getAttribute('aria-selected')).toBe('true');

            rerender(<UnifiedRightPanel workspaceId={WS} chatId="chat-2" dock={dockStub()} />);
            expect(browserTabs()).toHaveLength(2);
            rerender(<UnifiedRightPanel workspaceId={WS} chatId={null} dock={dockStub()} />);
            expect(browserTabs()).toHaveLength(2);

            const closeId = browserTabs()[0].getAttribute('data-testid')!.replace('unified-panel-tab-', '');
            await act(async () => { fireEvent.click(screen.getByTestId(`unified-panel-tab-close-${closeId}`)); });
            expect(browserTabs()).toHaveLength(1);

            const raw = localStorage.getItem(`unified-right-panel:${WS}:tabs`) ?? '';
            expect(raw).not.toContain('browser');
            expect(raw).not.toContain('example.com');
        });

        it('rejects a malformed or unsupported address inline and follows a valid one', async () => {
            renderPanel({ chatId: 'chat-1' });
            await openViaMenu('unified-panel-open-browser');
            const address = screen.getByTestId('browser-address') as HTMLInputElement;

            fireEvent.change(address, { target: { value: 'what is a monad' } });
            fireEvent.submit(address.form!);
            expect(screen.getByTestId('browser-address-error').textContent).toMatch(/Not a URL/);
            expect(browserTabs()[0].textContent).toContain('New Tab');

            fireEvent.change(address, { target: { value: 'javascript:alert(1)' } });
            fireEvent.submit(address.form!);
            expect(screen.getByTestId('browser-address-error').textContent).toMatch(/not supported/);

            fireEvent.change(address, { target: { value: 'localhost:3000' } });
            expect(screen.queryByTestId('browser-address-error')).toBeNull();
            fireEvent.submit(address.form!);
            expect(address.value).toBe('http://localhost:3000/');
            expect(browserTabs()[0].textContent).toContain('localhost:3000');
            expect(readUnifiedPanelState(WS).workspaceTabs[0].browserUrl).toBe('http://localhost:3000/');
        });

        it.each([{ ctrlKey: true }, { metaKey: true }])('closes a web-hosted browser tab from its controls (%o)', async modifiers => {
            renderPanel();
            Object.defineProperty(screen.getByTestId('unified-right-panel'), 'offsetParent', { get: () => document.body });
            await openViaMenu('unified-panel-open-browser');
            const address = screen.getByTestId('browser-address');
            address.focus();
            const event = new KeyboardEvent('keydown', { key: 'w', ...modifiers, bubbles: true, cancelable: true });
            act(() => address.dispatchEvent(event));
            expect(event.defaultPrevented).toBe(true);
            expect(browserTabs()).toHaveLength(0);
        });

        it('offers the system browser when there is no desktop bridge', async () => {
            const open = vi.spyOn(window, 'open').mockReturnValue(null);
            try {
                renderPanel({ chatId: 'chat-1' });
                await openViaMenu('unified-panel-open-browser');
                await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Browser options' })); });
                expect((screen.getByTestId('browser-open-external') as HTMLButtonElement).disabled).toBe(true);
                await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Browser options' })); });
                const address = screen.getByTestId('browser-address') as HTMLInputElement;
                fireEvent.change(address, { target: { value: 'https://example.com' } });
                fireEvent.submit(address.form!);
                await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Browser options' })); });
                await act(async () => { fireEvent.click(screen.getByTestId('browser-open-external')); });
                expect(open).toHaveBeenCalledWith('https://example.com/', '_blank', 'noopener,noreferrer');
                expect(screen.getByTestId('browser-web-fallback').textContent).toContain('desktop app');
            } finally {
                open.mockRestore();
            }
        });
    });

    describe('desktop browser tabs', () => {
        type Listener<T> = ((payload: T) => void) | undefined;
        let onState: Listener<{
            viewId: string; url: string; title: string; canGoBack: boolean; canGoForward: boolean; loading: boolean; error?: string;
        }>;
        let onCloseRequested: Listener<{ viewId: string }>;
        let onNewTab: Listener<{ openerViewId: string; url: string }>;
        let onDownload: Listener<{ viewId: string; url: string; ok: boolean; error?: string }>;
        const bridge = {
            open: vi.fn(async () => ({ ok: true as const })),
            navigate: vi.fn(async () => ({ ok: true as const })),
            nav: vi.fn(),
            setBounds: vi.fn(),
            hide: vi.fn(),
            close: vi.fn(),
            openExternal: vi.fn(async () => true),
            onCloseRequested: vi.fn((callback: typeof onCloseRequested) => { onCloseRequested = callback; return () => { onCloseRequested = undefined; }; }),
            onState: vi.fn((callback: typeof onState) => { onState = callback; return () => { onState = undefined; }; }),
            onNewTab: vi.fn((callback: typeof onNewTab) => { onNewTab = callback; return () => { onNewTab = undefined; }; }),
            onDownload: vi.fn((callback: typeof onDownload) => { onDownload = callback; return () => { onDownload = undefined; }; }),
        };
        const browserTabs = () => screen.queryAllByRole('tab').filter(tab => (tab.getAttribute('data-testid') ?? '').includes('browser'));
        const viewIdOf = (index = 0) => readUnifiedPanelState(WS).workspaceTabs.filter(tab => tab.kind === 'browser')[index].resourceId;
        const page = (viewId: string, patch: Partial<NonNullable<Parameters<NonNullable<typeof onState>>[0]>> = {}) => ({
            viewId, url: 'https://example.com/', title: '', canGoBack: false, canGoForward: false, loading: false, ...patch,
        });
        const openUrlTab = async (url: string) => {
            await act(async () => { fireEvent.click(screen.getByTestId('unified-panel-open-menu')); });
            fireEvent.change(screen.getByTestId('unified-panel-open-menu-search'), { target: { value: url } });
            await waitFor(() => expect(screen.getByTestId('unified-panel-open-menu-url')).toBeTruthy());
            await act(async () => { fireEvent.click(screen.getByTestId('unified-panel-open-menu-url')); });
            await waitFor(() => expect(bridge.open).toHaveBeenCalled());
        };

        beforeEach(() => {
            vi.clearAllMocks();
            onState = undefined;
            onNewTab = undefined;
            onDownload = undefined;
            onCloseRequested = undefined;
            bridge.onCloseRequested.mockImplementation(callback => {
                onCloseRequested = callback;
                return () => { onCloseRequested = undefined; };
            });
            Object.defineProperty(window, 'cocDesktop', { value: { browser: bridge }, configurable: true });
        });

        it.each([
            ['work-items', 'https://github.com/example/repo/issues'],
            ['pull-requests', 'https://github.com/example/repo/pulls'],
        ] as const)('opens the %s provider page in a member-owned browser tab when no chat is shown', async (kind, url) => {
            renderPanel({ chatId: null, routingRef: 'remote:server-a:ws-1', dock: dockStub({ target: 'member-a' }) });
            await act(async () => { fireEvent.click(screen.getByTestId('unified-panel-open-menu')); });
            const row = screen.getByTestId(`unified-panel-open-${kind}`) as HTMLButtonElement;
            await waitFor(() => expect(row.disabled).toBe(false));
            await act(async () => { fireEvent.click(row); });
            const tab = readUnifiedPanelState(WS).workspaceTabs[0];
            expect(tab).toMatchObject({
                kind: 'browser', ownerWorkspaceId: 'member-a', ownerRoutingRef: 'remote:server-a:member-a', browserUrl: url,
            });
            await waitFor(() => expect(bridge.open).toHaveBeenCalledWith(
                tab.resourceId, url, 'remote:server-a:member-a', undefined,
            ));
        });

        // Regression: a web tab opened by hand in a repo group took the dock target's
        // session, while the shown member chat binds AI browser control to its own
        // owner, so `tabs` from that chat listed nothing.
        it.each([
            { routingRef: undefined, ownerRef: 'member-b' },
            { routingRef: 'remote:server-a:group-g', ownerRef: 'remote:server-a:member-b' },
        ])('opens a hand-opened web tab in the shown member chat\'s browser session (%j)', async ({ routingRef, ownerRef }) => {
            const targets = [{ workspaceId: 'member-a', label: 'Repo A' }, { workspaceId: 'member-b', label: 'Repo B' }];
            const owner = { workspaceId: 'member-b', routingRef: ownerRef, processId: 'chat-b' };
            renderPanel({ workspaceId: 'group-g', routingRef, chatId: 'chat-b', viewingChatOwner: owner, dock: dockStub({ target: 'member-a', targets }) });
            await openUrlTab('example.com');
            const tab = readUnifiedPanelState('group-g').workspaceTabs[0];
            expect(tab).toMatchObject({ kind: 'browser', ownerWorkspaceId: 'member-b', repoLabel: 'Repo B' });
            await waitFor(() => expect(bridge.open).toHaveBeenCalledWith(tab.resourceId, 'https://example.com/', ownerRef, undefined));

            // A web link clicked in the chat opens in the same session.
            const detail = { url: 'https://docs.example.com/', handled: false };
            act(() => { window.dispatchEvent(new CustomEvent(OPEN_BROWSER_URL_EVENT, { detail })); });
            const link = readUnifiedPanelState('group-g').workspaceTabs[1];
            expect(link.ownerWorkspaceId).toBe('member-b');
            await waitFor(() => expect(bridge.open).toHaveBeenCalledWith(link.resourceId, 'https://docs.example.com/', ownerRef, undefined));
        });

        // Regression: with a group-root chat on screen (no member chat), a hand-opened web
        // tab took a member dock target's session, while that chat binds AI browser control
        // to the group itself, so `tabs` from it listed nothing.
        it.each([
            { routingRef: undefined, ownerRef: 'group-g' },
            { routingRef: 'remote:server-a:group-g', ownerRef: 'remote:server-a:group-g' },
        ])('opens a hand-opened web tab in the shown group-root chat\'s browser session (%j)', async ({ routingRef, ownerRef }) => {
            const targets = [{ workspaceId: 'group-g', label: 'Group' }, { workspaceId: 'member-a', label: 'Repo A' }];
            renderPanel({ workspaceId: 'group-g', routingRef, chatId: 'chat-g', dock: dockStub({ target: 'member-a', targets }) });
            await openUrlTab('example.com');
            const tab = readUnifiedPanelState('group-g').workspaceTabs[0];
            expect(tab).toMatchObject({ kind: 'browser', ownerWorkspaceId: 'group-g' });
            expect(tab.repoLabel).toBeUndefined();
            await waitFor(() => expect(bridge.open).toHaveBeenCalledWith(tab.resourceId, 'https://example.com/', ownerRef, undefined));
        });

        it('keeps the dock target as a group web tab\'s owner when no member chat is shown', async () => {
            renderPanel({ workspaceId: 'group-g', chatId: null, viewingChatOwner: null, dock: dockStub({ target: 'member-a', targets: [{ workspaceId: 'member-a', label: 'Repo A' }] }) });
            await openUrlTab('example.com');
            const tab = readUnifiedPanelState('group-g').workspaceTabs[0];
            expect(tab).toMatchObject({ ownerWorkspaceId: 'member-a', repoLabel: 'Repo A' });
            await waitFor(() => expect(bridge.open).toHaveBeenCalledWith(tab.resourceId, 'https://example.com/', 'member-a', undefined));
        });

        it.each([null, 'remote:server-a:group'])('opens history in a fresh tab using the current dock owner and default engine (%s)', async routingRef => {
            const history = {
                query: vi.fn(async () => ({ ok: true, entries: [{ url: 'https://history.test/Case?Q=Value#Hash', title: 'Saved history', lastVisited: 1, visitCount: 2 }], total: 1, recording: true, storageError: null })),
                suggest: vi.fn(async () => ({ ok: true, entries: [], total: 0, recording: true, storageError: null })), delete: vi.fn(), clear: vi.fn(), setRecording: vi.fn(), onChanged: vi.fn(() => vi.fn()),
            };
            Object.defineProperty(window, 'cocDesktop', { value: { browser: { ...bridge, history } }, configurable: true });
            const source = { kind: 'browser' as const, ownerWorkspaceId: 'old-owner', ownerRoutingRef: 'remote:other:old-owner',
                chatId: null, resourceId: 'original', label: 'Original', browserUrl: 'https://original.test/', browserEngine: 'webview2' as const };
            writeUnifiedPanelState(WS, openTab(EMPTY_UNIFIED_PANEL, source));
            renderPanel({ routingRef, dock: dockStub({ target: 'current-owner', targets: [{ workspaceId: 'current-owner', label: 'Current repo' }] }) });
            await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Browser options' })); });
            await act(async () => { fireEvent.click(screen.getByRole('menuitem', { name: 'History' })); });
            await act(async () => { fireEvent.click(await screen.findByText('Saved history')); });
            await waitFor(() => expect(readUnifiedPanelState(WS).workspaceTabs).toHaveLength(2));
            const saved = readUnifiedPanelState(WS).workspaceTabs[1];
            expect(saved).toMatchObject({ ownerWorkspaceId: 'current-owner', ownerRoutingRef: routingRef === null ? null : 'remote:server-a:current-owner',
                browserUrl: 'https://history.test/Case?Q=Value#Hash', repoLabel: 'Current repo' });
            expect(saved.resourceId).not.toBe('original');
            expect(saved.browserEngine).toBeUndefined();
            expect(readUnifiedPanelState('current-owner').workspaceTabs).toHaveLength(0);
            expect(screen.queryByRole('dialog')).toBeNull();
            expect(bridge.navigate).not.toHaveBeenCalled();
        });

        it('closes only the active browser source through the existing lifecycle', async () => {
            writeUnifiedTreeState(WS, { open: false, width: 220 });
            const panel = renderPanel({ chatId: 'chat-1' });
            Object.defineProperty(screen.getByTestId('unified-right-panel'), 'offsetParent', { get: () => document.body });
            await openUrlTab('https://example.com/');
            const first = viewIdOf();
            await openUrlTab('https://other.example.com/');
            const second = viewIdOf(1);
            // Native focus can leave DOM focus on an unrelated editor/composer.
            document.body.focus();
            act(() => onCloseRequested?.({ viewId: first }));
            act(() => onCloseRequested?.({ viewId: 'another-workspace-view' }));
            expect(browserTabs()).toHaveLength(2);
            act(() => onCloseRequested?.({ viewId: second }));
            expect(browserTabs()).toHaveLength(1);
            expect(bridge.close).toHaveBeenCalledExactlyOnceWith(second);
            act(() => onCloseRequested?.({ viewId: second }));
            expect(browserTabs()).toHaveLength(1);
            panel.rerender(<UnifiedRightPanel workspaceId={WS} chatId="chat-1" dock={dockStub({ isOpen: false })} />);
            act(() => onCloseRequested?.({ viewId: first }));
            expect(bridge.close).toHaveBeenCalledTimes(1);
            panel.rerender(<UnifiedRightPanel workspaceId={WS} chatId="chat-1" dock={dockStub()} />);
            act(() => openWorkspaceDock(WS));
            act(() => onCloseRequested?.({ viewId: first }));
            expect(browserTabs()).toHaveLength(0);
            expect(bridge.close).toHaveBeenLastCalledWith(first);
            expect(bridge.hide).toHaveBeenCalledWith(first);
            expect(localStorage.getItem(workspaceDockOpenStorageKey(WS))).toBe('0');
        });

        it('routes HTML guest close only to the matching active preview and safely closes the last tab', async () => {
            Object.defineProperty(window, 'cocDesktop', { value: { browser: {
                ...bridge, sources: ['url', 'file'], openViewExternal: vi.fn(),
            } }, configurable: true });
            writeUnifiedTreeState(WS, { open: false, width: 220 });
            renderPanel();
            const root = screen.getByTestId('unified-right-panel');
            Object.defineProperty(root, 'offsetParent', { configurable: true, get: () => document.body });
            const openPage = (pageId: string) => act(() => {
                window.dispatchEvent(new CustomEvent('coc-open-html-page', { detail: {
                    pageId, filePath: `/workspace/${pageId}.html`, wsId: WS, scopeWsId: WS, handled: false,
                } }));
            });
            openPage('first');
            openPage('second');
            expect(readUnifiedPanelState(WS).workspaceTabs).toHaveLength(2);
            document.body.focus();
            act(() => onCloseRequested?.({ viewId: 'html-page:first' }));
            act(() => onCloseRequested?.({ viewId: 'another-workspace-view' }));
            expect(readUnifiedPanelState(WS).workspaceTabs).toHaveLength(2);
            Object.defineProperty(root, 'offsetParent', { configurable: true, get: () => null });
            act(() => onCloseRequested?.({ viewId: 'html-page:second' }));
            expect(readUnifiedPanelState(WS).workspaceTabs).toHaveLength(2);
            Object.defineProperty(root, 'offsetParent', { configurable: true, get: () => document.body });
            act(() => onCloseRequested?.({ viewId: 'html-page:second' }));
            expect(readUnifiedPanelState(WS).workspaceTabs).toHaveLength(1);
            act(() => onCloseRequested?.({ viewId: 'html-page:second' }));
            expect(readUnifiedPanelState(WS).workspaceTabs).toHaveLength(1);
            act(() => onCloseRequested?.({ viewId: 'html-page:first' }));
            expect(readUnifiedPanelState(WS).workspaceTabs).toHaveLength(0);
            act(() => onCloseRequested?.({ viewId: 'html-page:first' }));
            expect(readUnifiedPanelState(WS).workspaceTabs).toHaveLength(0);
            expect(localStorage.getItem(workspaceDockOpenStorageKey(WS))).toBe('0');
        });

        it.each([{ ctrlKey: true }, { metaKey: true }])('closes the active browser from its editable address bar (%o)', async modifiers => {
            renderPanel();
            Object.defineProperty(screen.getByTestId('unified-right-panel'), 'offsetParent', { get: () => document.body });
            await openUrlTab('https://example.com/');
            const viewId = viewIdOf();
            const address = screen.getByTestId('browser-address');
            address.focus();
            const event = new KeyboardEvent('keydown', { key: 'w', ...modifiers, bubbles: true, cancelable: true });
            act(() => address.dispatchEvent(event));
            expect(event.defaultPrevented).toBe(true);
            expect(browserTabs()).toHaveLength(0);
            expect(bridge.close).toHaveBeenCalledWith(viewId);
        });

        it('targets a remote-owned browser in its group panel without closing another workspace', () => {
            const listeners = new Set<(event: { viewId: string }) => void>();
            bridge.onCloseRequested.mockImplementation(callback => {
                listeners.add(callback!);
                return () => { listeners.delete(callback!); };
            });
            const browserInput = (ownerRoutingRef: string, resourceId: string) => ({
                kind: 'browser' as const, ownerWorkspaceId: 'same-workspace-id', ownerRoutingRef,
                chatId: null, resourceId, label: 'Page', browserUrl: 'https://example.com/',
            });
            writeUnifiedPanelState('group', openTab(EMPTY_UNIFIED_PANEL, browserInput('remote:server-a:repo', 'group-view')));
            writeUnifiedPanelState(WS, openTab(EMPTY_UNIFIED_PANEL, browserInput('remote:server-b:repo', 'workspace-view')));
            renderPanel({ workspaceId: 'group', dock: dockStub({ target: 'another-dock-target' }) });
            renderPanel();
            for (const root of screen.getAllByTestId('unified-right-panel')) {
                Object.defineProperty(root, 'offsetParent', { get: () => document.body });
            }
            act(() => listeners.forEach(listener => listener({ viewId: 'group-view' })));
            expect(readUnifiedPanelState('group').workspaceTabs).toHaveLength(0);
            expect(readUnifiedPanelState(WS).workspaceTabs).toHaveLength(1);
            expect(bridge.close).toHaveBeenCalledExactlyOnceWith('group-view');
            cleanup();
            expect(listeners.size).toBe(0);
        });

        it('rejects native requests when a terminal is the active tab', async () => {
            renderPanel();
            Object.defineProperty(screen.getByTestId('unified-right-panel'), 'offsetParent', { get: () => document.body });
            await openUrlTab('https://example.com/');
            const browserId = viewIdOf();
            await openViaMenu('unified-panel-open-terminal');
            act(() => onCloseRequested?.({ viewId: browserId }));
            // The web page and the coc://terminal tab both stay.
            expect(browserTabs()).toHaveLength(2);
            expect(bridge.close).not.toHaveBeenCalled();
            expect(screen.getByTestId('mock-terminal')).toBeTruthy();
        });

        it('opens a chat web link as a new browser tab and claims the event', async () => {
            renderPanel({ chatId: 'chat-1' });
            const send = (url: string) => {
                const detail = { url, handled: false };
                act(() => { window.dispatchEvent(new CustomEvent('coc-open-browser-url', { detail })); });
                return detail;
            };
            expect(send('https://google.com/search?q=x').handled).toBe(true);
            expect(browserTabs()).toHaveLength(1);
            expect(browserTabs()[0].getAttribute('aria-selected')).toBe('true');
            await waitFor(() => expect(bridge.open).toHaveBeenCalledWith(viewIdOf(), 'https://google.com/search?q=x', WS, undefined));

            // Each click opens its own tab, like the "+" menu does.
            send('https://google.com/search?q=x');
            expect(browserTabs()).toHaveLength(2);

            // Not a web URL, or already taken by another listener: left alone.
            expect(send('javascript:alert(1)').handled).toBe(false);
            const taken = { url: 'https://example.com', handled: true };
            act(() => { window.dispatchEvent(new CustomEvent('coc-open-browser-url', { detail: taken })); });
            expect(browserTabs()).toHaveLength(2);
        });

        it('opens a canvas web link under the canvas owner and only in its own panel scope', async () => {
            renderPanel({ workspaceId: 'group', chatId: 'chat-1', targets: [
                { workspaceId: 'member', label: 'Member repo' } as any,
            ] });
            const owner = { scopeWorkspaceId: 'group', workspaceId: 'member', routingRef: 'remote:server-b:member', chatId: 'chat-1' };
            const send = (detail: { url: string; owner: typeof owner; handled: boolean }) => {
                act(() => { window.dispatchEvent(new CustomEvent('coc-open-browser-url', { detail })); });
                return detail;
            };
            // Another panel's canvas: left for that panel.
            expect(send({ url: 'https://example.com/', owner: { ...owner, scopeWorkspaceId: WS }, handled: false }).handled).toBe(false);
            expect(readUnifiedPanelState('group').workspaceTabs).toHaveLength(0);

            expect(send({ url: 'https://example.com/docs', owner, handled: false }).handled).toBe(true);
            expect(readUnifiedPanelState('group').workspaceTabs).toEqual([expect.objectContaining({
                kind: 'browser', ownerWorkspaceId: 'member', ownerRoutingRef: 'remote:server-b:member',
                repoLabel: 'Member repo', browserUrl: 'https://example.com/docs',
            })]);
            await waitFor(() => expect(bridge.open).toHaveBeenCalledWith(expect.any(String), 'https://example.com/docs', 'remote:server-b:member', undefined));
        });

        it('ignores chat web links without the desktop browser view', () => {
            delete (window as { cocDesktop?: unknown }).cocDesktop;
            renderPanel({ chatId: 'chat-1' });
            const detail = { url: 'https://example.com', handled: false };
            act(() => { window.dispatchEvent(new CustomEvent('coc-open-browser-url', { detail })); });
            expect(detail.handled).toBe(false);
            expect(browserTabs()).toHaveLength(0);
        });

        it('opens a view only once a blank tab has a URL, then navigates the live view', async () => {
            renderPanel({ chatId: 'chat-1' });
            await openViaMenu('unified-panel-open-browser');
            expect(bridge.open).not.toHaveBeenCalled();
            expect((screen.getByTestId('browser-back') as HTMLButtonElement).disabled).toBe(true);

            const address = screen.getByTestId('browser-address') as HTMLInputElement;
            fireEvent.change(address, { target: { value: 'example.com' } });
            fireEvent.submit(address.form!);
            const viewId = viewIdOf();
            await waitFor(() => expect(bridge.open).toHaveBeenCalledWith(viewId, 'https://example.com/', WS, undefined));
            expect(bridge.navigate).not.toHaveBeenCalled();

            fireEvent.change(address, { target: { value: 'https://example.org/next' } });
            fireEvent.submit(address.form!);
            await waitFor(() => expect(bridge.navigate).toHaveBeenCalledWith(viewId, 'https://example.org/next'));
            expect(bridge.open).toHaveBeenCalledTimes(1);
        });

        it('follows redirects, title and history, and drives back/forward/stop/reload', async () => {
            renderPanel({ chatId: 'chat-1' });
            await openUrlTab('https://example.com');
            const viewId = viewIdOf();
            act(() => onState?.(page(viewId, { url: 'https://example.com/login', loading: true, canGoBack: true })));
            expect((screen.getByTestId('browser-address') as HTMLInputElement).value).toBe('https://example.com/login');
            expect((screen.getByTestId('browser-back') as HTMLButtonElement).disabled).toBe(false);
            expect((screen.getByTestId('browser-forward') as HTMLButtonElement).disabled).toBe(true);
            await act(async () => { fireEvent.click(screen.getByTestId('browser-stop')); });
            expect(bridge.nav).toHaveBeenCalledWith(viewId, 'stop');

            act(() => onState?.(page(viewId, {
                url: 'https://example.com/login', title: 'Sign in', canGoBack: true, canGoForward: true,
            })));
            expect(browserTabs()[0].textContent).toContain('Sign in');
            expect(screen.queryByTestId('browser-title')).toBeNull();
            expect(readUnifiedPanelState(WS).workspaceTabs[0].browserUrl).toBe('https://example.com/login');
            await act(async () => { fireEvent.click(screen.getByTestId('browser-back')); });
            await act(async () => { fireEvent.click(screen.getByTestId('browser-forward')); });
            await act(async () => { fireEvent.click(screen.getByTestId('browser-reload')); });
            expect(bridge.nav.mock.calls.map(call => call[1])).toEqual(['stop', 'back', 'forward', 'reload']);
        });

        it('shows a load failure with Retry and hides the view while failed', async () => {
            renderPanel({ chatId: 'chat-1' });
            await openUrlTab('https://example.com');
            const viewId = viewIdOf();
            bridge.hide.mockClear();
            act(() => onState?.(page(viewId, { error: 'ERR_CONNECTION_REFUSED' })));
            expect(screen.getByTestId('browser-load-error').textContent).toContain('ERR_CONNECTION_REFUSED');
            expect(bridge.hide).toHaveBeenCalledWith(viewId);
            await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry' })); });
            expect(bridge.nav).toHaveBeenCalledWith(viewId, 'reload');
            act(() => onState?.(page(viewId, { title: 'Back up' })));
            expect(screen.queryByTestId('browser-load-error')).toBeNull();
        });

        it('keeps the view across chat switches and collapse, and closes it only with the tab', async () => {
            const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(40, 80, 320, 240));
            try {
                const { rerender } = renderPanel({ chatId: 'chat-1' });
                await openUrlTab('https://example.com');
                const viewId = viewIdOf();
                await waitFor(() => expect(bridge.setBounds).toHaveBeenCalledWith(viewId, { x: 40, y: 80, width: 320, height: 240 }));
                bridge.hide.mockClear();
                await act(async () => { fireEvent.click(screen.getByTestId('unified-panel-open-menu')); });
                expect(bridge.hide).toHaveBeenCalledWith(viewId);
                fireEvent.keyDown(document, { key: 'Escape' });

                rerender(<UnifiedRightPanel workspaceId={WS} chatId="chat-2" dock={dockStub()} />);
                rerender(<UnifiedRightPanel workspaceId={WS} chatId="chat-2" dock={dockStub({ isOpen: false })} />);
                expect(bridge.hide).toHaveBeenCalledWith(viewId);
                rerender(<UnifiedRightPanel workspaceId={WS} chatId="chat-1" dock={dockStub()} />);
                expect(bridge.close).not.toHaveBeenCalled();
                // Any remount reopens with the same id and session, which keeps live history.
                expect(new Set(bridge.open.mock.calls.map(call => JSON.stringify(call)))).toEqual(
                    new Set([JSON.stringify([viewId, 'https://example.com/', WS, undefined])]),
                );

                const id = browserTabs()[0].getAttribute('data-testid')!.replace('unified-panel-tab-', '');
                await act(async () => { fireEvent.click(screen.getByTestId(`unified-panel-tab-close-${id}`)); });
                expect(bridge.close).toHaveBeenCalledWith(viewId);
            } finally {
                rect.mockRestore();
            }
        });

        it('opens a page\'s new-window link as another tab with the opener\'s owner', async () => {
            renderPanel({ chatId: 'chat-1' });
            await openUrlTab('https://example.com');
            const viewId = viewIdOf();
            act(() => onNewTab?.({ openerViewId: 'not-a-tab', url: 'https://ignored.example/' }));
            act(() => onNewTab?.({ openerViewId: viewId, url: 'javascript:alert(1)' }));
            expect(browserTabs()).toHaveLength(1);
            act(() => onNewTab?.({ openerViewId: viewId, url: 'https://docs.example.com/page', engine: 'webview2' }));
            expect(browserTabs()).toHaveLength(2);
            expect(browserTabs()[1].getAttribute('aria-selected')).toBe('true');
            const [opener, opened] = readUnifiedPanelState(WS).workspaceTabs;
            expect(opened.browserUrl).toBe('https://docs.example.com/page');
            expect(opened.ownerWorkspaceId).toBe(opener.ownerWorkspaceId);
            expect(opened.browserEngine).toBe('webview2');
            expect(opened.resourceId).not.toBe(opener.resourceId);
            await waitFor(() => expect(bridge.open).toHaveBeenCalledWith(opened.resourceId, 'https://docs.example.com/page', WS, 'webview2'));
        });

        it('opens a popup of a page an AI turn drives unseen as an unselected tab and creates its guest', async () => {
            renderPanel({ chatId: 'chat-1' });
            await openUrlTab('https://example.com');
            const viewId = viewIdOf();
            bridge.open.mockClear();
            act(() => onNewTab?.({ openerViewId: viewId, url: 'https://docs.example.com/popup', engine: 'electron', background: true } as any));
            expect(browserTabs()).toHaveLength(2);
            expect(browserTabs()[0].getAttribute('aria-selected')).toBe('true');
            expect(browserTabs()[1].getAttribute('aria-selected')).toBe('false');
            const opened = readUnifiedPanelState(WS).workspaceTabs[1];
            expect(opened.browserUrl).toBe('https://docs.example.com/popup');
            // The unselected tab never mounts, so the guest is created here for the turn to find.
            await waitFor(() => expect(bridge.open).toHaveBeenCalledWith(opened.resourceId, 'https://docs.example.com/popup', WS, 'electron'));
        });

        it('reports download handoff and opens the current page in the system browser via the bridge', async () => {
            const open = vi.spyOn(window, 'open').mockReturnValue(null);
            try {
                renderPanel({ chatId: 'chat-1' });
                await openUrlTab('https://example.com');
                const viewId = viewIdOf();
                act(() => onDownload?.({ viewId: 'other', url: 'https://example.com/x.zip', ok: true }));
                expect(screen.queryByTestId('browser-notice')).toBeNull();
                act(() => onDownload?.({ viewId, url: 'https://example.com/file.zip', ok: true }));
                expect(screen.getByTestId('browser-notice').textContent).toContain('system browser');
                act(() => onDownload?.({ viewId, url: 'https://example.com/file.zip', ok: false, error: 'no handler' }));
                // Older hosts without managed downloads point to the system browser and never show the raw error.
                expect(screen.getByTestId('browser-notice').textContent).toContain('Use Open in system browser');
                expect(screen.getByTestId('browser-notice').textContent).not.toContain('no handler');

                act(() => onState?.(page(viewId, { url: 'https://example.com/after' })));
                await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Browser options' })); });
                await act(async () => { fireEvent.click(screen.getByTestId('browser-open-external')); });
                await waitFor(() => expect(bridge.openExternal).toHaveBeenCalledWith('https://example.com/after'));
                expect(open).not.toHaveBeenCalled();
                bridge.openExternal.mockResolvedValueOnce(false);
                await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Browser options' })); });
                await act(async () => { fireEvent.click(screen.getByTestId('browser-open-external')); });
                await waitFor(() => expect(screen.getByTestId('browser-notice').textContent).toContain('Could not open your system browser'));
            } finally {
                open.mockRestore();
            }
        });
    });

    it('starts empty, and its empty state creates nothing on its own', async () => {
        localStorage.setItem(workspaceDockOpenStorageKey(WS), '1');
        renderPanel();
        expect(localStorage.getItem(workspaceDockOpenStorageKey(WS))).toBe('0');
        expect(screen.getByTestId('unified-panel-empty')).toBeTruthy();
        // The selected Explorer mode is panel chrome, not a resource tab.
        expect(screen.queryByTestId('mock-terminal')).toBeNull();
        expect(screen.getByTestId('mock-explorer')).toBeTruthy();
        expect(screen.queryByTestId('mock-notes')).toBeNull();
        // The way out of the empty state is an explicit action.
        await act(async () => { fireEvent.click(screen.getByTestId('unified-panel-empty-open')); });
        expect(screen.getByTestId('unified-panel-open-menu-popover')).toBeTruthy();
        expect(screen.queryByTestId('mock-terminal')).toBeNull();
    });

    it('reconciles initial visibility from the selected chat and restores its active tab', () => {
        let state = openTab(EMPTY_UNIFIED_PANEL, {
            kind: 'file', ownerWorkspaceId: WS, chatId: 'chat-a', resourceId: 'src/a.ts', label: 'a.ts',
        });
        state = openTab(state, {
            kind: 'file', ownerWorkspaceId: WS, chatId: 'chat-a', resourceId: 'src/b.ts', label: 'b.ts',
        });
        writeUnifiedPanelState(WS, state);
        localStorage.setItem(workspaceDockOpenStorageKey(WS), '0');

        renderPanel({ chatId: 'chat-a', dock: dockStub({ isOpen: false }) });

        expect(localStorage.getItem(workspaceDockOpenStorageKey(WS))).toBe('1');
        const activeId = unifiedTabId({
            kind: 'file', ownerWorkspaceId: WS, chatId: 'chat-a', resourceId: 'src/b.ts',
        });
        expect(screen.getByTestId(`unified-panel-tab-${activeId}`).getAttribute('aria-selected')).toBe('true');
    });

    it('closes for an empty destination chat and reopens the remembered source chat unchanged', () => {
        let state = openTab(EMPTY_UNIFIED_PANEL, {
            kind: 'file', ownerWorkspaceId: WS, chatId: 'chat-a', resourceId: 'src/a.ts', label: 'a.ts',
        });
        state = openTab(state, canvasPageInput({ id: 'canvas-1', title: 'Canvas' }, {
            ownerWorkspaceId: WS, chatId: 'chat-a', browserChatId: 'chat-a',
        }));
        writeUnifiedPanelState(WS, state);
        const rememberedState = readUnifiedPanelState(WS);

        const { rerender } = renderPanel({ chatId: 'chat-a' });
        expect(localStorage.getItem(workspaceDockOpenStorageKey(WS))).toBe('1');

        rerender(<UnifiedRightPanel workspaceId={WS} chatId="chat-b" dock={dockStub()} />);
        expect(localStorage.getItem(workspaceDockOpenStorageKey(WS))).toBe('0');
        expect(readUnifiedPanelState(WS)).toEqual(rememberedState);

        rerender(<UnifiedRightPanel workspaceId={WS} chatId="chat-a" dock={dockStub({ isOpen: false })} />);
        expect(localStorage.getItem(workspaceDockOpenStorageKey(WS))).toBe('1');
        expect(readUnifiedPanelState(WS)).toEqual(rememberedState);
        const canvasId = rememberedState.workspaceTabs.find(tab => tab.browserUrl === 'coc://canvas/canvas-1')!.id;
        expect(screen.getByTestId(`unified-panel-tab-${canvasId}`).getAttribute('aria-selected')).toBe('true');
    });

    it('counts workspace-owned tabs as visible in every selected chat', () => {
        writeUnifiedPanelState(WS, openTab(EMPTY_UNIFIED_PANEL, {
            kind: 'browser', ownerWorkspaceId: WS, chatId: 'chat-a', resourceId: 'browser-terminal', label: 'Terminal', browserUrl: 'coc://terminal',
        }));
        localStorage.setItem(workspaceDockOpenStorageKey(WS), '0');

        renderPanel({ chatId: 'chat-b', dock: dockStub({ isOpen: false }) });

        expect(localStorage.getItem(workspaceDockOpenStorageKey(WS))).toBe('1');
    });

    it('allows an explicitly opened empty panel to remain open for the current chat', () => {
        localStorage.setItem(workspaceDockOpenStorageKey(WS), '1');
        const { rerender } = renderPanel({ chatId: 'chat-a' });
        expect(localStorage.getItem(workspaceDockOpenStorageKey(WS))).toBe('0');

        openWorkspaceDock(WS);
        rerender(<UnifiedRightPanel workspaceId={WS} chatId="chat-a" dock={dockStub()} />);

        expect(localStorage.getItem(workspaceDockOpenStorageKey(WS))).toBe('1');
        expect(screen.getByTestId('unified-panel-empty')).toBeTruthy();
    });

    it('shows exactly one panel with one visible view per selected tab', async () => {
        renderPanel();
        await openViaMenu('unified-panel-open-terminal');
        await openViaMenu('unified-panel-open-notes');

        expect(screen.getAllByTestId('unified-right-panel')).toHaveLength(1);
        const terminalId = terminalTabId();
        const notesId = unifiedTabId({ kind: 'browser', ownerWorkspaceId: WS, chatId: null, resourceId: 'coc-notes' });
        // Opening activates the new tab; the terminal stays mounted but hidden.
        expect(screen.getByTestId(`unified-panel-view-${notesId}`).getAttribute('data-active')).toBe('true');
        expect(screen.getByTestId(`unified-panel-view-${terminalId}`).getAttribute('data-active')).toBe('false');
        expect(screen.getByTestId('mock-terminal')).toBeTruthy();
    });

    it('keeps a mounted view alive across tab switches and a collapse', async () => {
        const { rerender } = renderPanel();
        await openViaMenu('unified-panel-open-terminal');
        const terminal = screen.getByTestId('mock-terminal');

        await openViaMenu('unified-panel-open-notes');
        // Same DOM node — switching hid it, it did not unmount and respawn.
        expect(screen.getByTestId('mock-terminal')).toBe(terminal);

        rerender(<UnifiedRightPanel workspaceId={WS} dock={dockStub({ isOpen: false })} />);
        expect(screen.getByTestId('unified-right-panel').getAttribute('data-open')).toBe('false');
        // Collapse hides the column (so the tabs leave the a11y tree with it);
        // the tab session and the live view are untouched.
        expect(screen.getAllByRole('tab', { hidden: true })).toHaveLength(2);
        expect(screen.getByTestId('mock-terminal')).toBe(terminal);

        rerender(<UnifiedRightPanel workspaceId={WS} dock={dockStub()} />);
        expect(screen.getByTestId('unified-right-panel').getAttribute('data-open')).toBe('true');
        expect(screen.getAllByRole('tab')).toHaveLength(2);
    });

    it('mounts a restored tab only once it is shown, and never a background one', () => {
        // A reload with two terminals persisted: only the active one attaches.
        let state = openTab(EMPTY_UNIFIED_PANEL, {
            kind: 'browser', ownerWorkspaceId: WS, chatId: null, resourceId: 'browser-terminal', label: 'Terminal', browserUrl: 'coc://terminal',
        });
            state = openTab(state, notesPageInput({ ownerWorkspaceId: WS, chatId: null, browserChatId: null }));
        writeUnifiedPanelState(WS, state);

        renderPanel();
        expect(screen.getAllByRole('tab')).toHaveLength(2);
        // Notes was the last active tab; the terminal descriptor restored as a
        // tab without mounting a session.
        expect(screen.getByTestId('mock-notes')).toBeTruthy();
        expect(screen.queryByTestId('mock-terminal')).toBeNull();
    });

    it('does not mount anything while collapsed', () => {
        const state = openTab(EMPTY_UNIFIED_PANEL, {
            kind: 'browser', ownerWorkspaceId: WS, chatId: null, resourceId: 'browser-terminal', label: 'Terminal', browserUrl: 'coc://terminal',
        });
        writeUnifiedPanelState(WS, state);

        renderPanel({ dock: dockStub({ isOpen: false }) });
        expect(screen.queryByTestId('mock-terminal')).toBeNull();
    });

    it('hides the panel when the last tab is closed, without touching the others', async () => {
        renderPanel();
        await openViaMenu('unified-panel-open-terminal');
        const terminalId = terminalTabId();

        await act(async () => { fireEvent.click(screen.getByTestId(`unified-panel-tab-close-${terminalId}`)); });
        expect(screen.getByTestId('unified-panel-empty')).toBeTruthy();
        expect(screen.queryByTestId('mock-terminal')).toBeNull();
        // Reopening starts a fresh mount rather than resurrecting a stale one.
        await openViaMenu('unified-panel-open-terminal');
        expect(screen.getByTestId('mock-terminal')).toBeTruthy();
    });

    it('reuses the dock controller width and resize handle', () => {
        const dock = dockStub({ width: 500, maxWidth: 800 });
        renderPanel({ dock });
        const body = screen.getByTestId('unified-panel-body');
        expect(body.style.width).toBe('500px');

        const handle = screen.getByTestId('unified-panel-resize-handle');
        expect(handle.getAttribute('aria-valuenow')).toBe('500');
        expect(handle.getAttribute('aria-valuemax')).toBe('800');
        fireEvent.mouseDown(handle);
        expect(dock.handleMouseDown).toHaveBeenCalled();
    });

    it('renders Search and Explorer as keep-alive modes at the same panel width', () => {
        writeUnifiedTreeState(WS, { open: true, width: 220 });
        const { rerender } = renderPanel({ dock: dockStub({ mode: 'explorer', width: 500 }) });
        const explorer = screen.getByTestId('unified-panel-explorer-mode');
        expect(screen.getByTestId('unified-panel-body').style.width).toBe('500px');
        expect(screen.getByTestId('unified-panel-tree').style.display).not.toBe('none');
        expect(screen.queryByTestId('mock-content-search')).toBeNull();

        rerender(<UnifiedRightPanel workspaceId={WS} dock={dockStub({ mode: 'search', width: 620 })} />);
        const search = screen.getByTestId('unified-panel-search-mode');
        expect(screen.getByTestId('unified-panel-body').style.width).toBe('620px');
        expect(search.style.display).not.toBe('none');
        expect(explorer.style.display).toBe('none');

        rerender(<UnifiedRightPanel workspaceId={WS} dock={dockStub({ mode: 'explorer', width: 620 })} />);
        expect(screen.getByTestId('unified-panel-body').style.width).toBe('620px');
        expect(screen.getByTestId('unified-panel-explorer-mode')).toBe(explorer);
        expect(screen.getByTestId('unified-panel-search-mode')).toBe(search);
    });

    it('routes Search to the dock target and opens a result in the existing file tabs', async () => {
        renderPanel({
            chatId: 'chat-1',
            dock: dockStub({ mode: 'search', target: 'ws-member' }),
        });
        expect(screen.getByTestId('mock-content-search').textContent).toContain('search:ws-member');

        await act(async () => { fireEvent.click(screen.getByTestId('mock-search-result')); });

        const fileId = unifiedTabId({
            kind: 'file',
            ownerWorkspaceId: 'ws-member',
            chatId: 'chat-1',
            resourceId: 'src/match.ts',
        });
        expect(await screen.findByTestId(`unified-panel-tab-${fileId}`)).toBeTruthy();
        expect(screen.getByTestId('unified-panel-search-mode')).toBeTruthy();
    });

    it('opens workspace resources against the dock target, with repo attribution', async () => {
        const member = 'ws-member';
        renderPanel({
            dock: dockStub({
                target: member,
                targets: [{ workspaceId: WS, label: 'group' }, { workspaceId: member, label: 'api' }],
            }),
        });
        // The menu's Explorer entry selects and opens the navigator rather than
        // opening a tab; the tree browses the dock target, with deep-linking off
        // for a member repo.
        await openViaMenu('unified-panel-open-explorer');
        expect(screen.getByTestId('unified-panel-tree').style.display).not.toBe('none');
        expect(screen.getByTestId('mock-explorer').textContent).toBe(`explorer:${member}:false`);
        expect(screen.getByTestId('unified-panel-tab-list').querySelectorAll('[role="tab"]')).toHaveLength(0);

        // A tab opened against the member carries the repo attribution. Read it
        // off the tab, not the document: the strip's repo picker shows the same
        // label for the dock target.
        await openViaMenu('unified-panel-open-terminal');
        const terminalId = terminalTabId(member);
        expect(screen.getByTestId(`unified-panel-tab-repo-${terminalId}`).textContent).toBe('api');
        // Notes stays with the panel's own workspace scope.
        await openViaMenu('unified-panel-open-notes');
        expect(screen.getByTestId('mock-notes').textContent).toBe(`notes:${WS}`);
    });

    it('offers no Explorer when the target has no single repository root', async () => {
        renderPanel({ dock: dockStub({ target: 'group-acme' }) });
        await act(async () => { fireEvent.click(screen.getByTestId('unified-panel-open-menu')); });
        expect(screen.getByTestId('unified-panel-open-terminal')).toBeTruthy();
        expect(screen.queryByTestId('unified-panel-open-explorer')).toBeNull();
    });

    it('persists its tabs per workspace across a remount', async () => {
        const { unmount } = renderPanel();
        await openViaMenu('unified-panel-open-terminal');
        unmount();

        renderPanel();
        expect(screen.getAllByRole('tab')).toHaveLength(1);
        expect(screen.getByText('Terminal')).toBeTruthy();

        cleanup();
        // Another workspace has its own set.
        render(<UnifiedRightPanel workspaceId="ws-2" dock={dockStub({ target: 'ws-2' })} />);
        expect(screen.getByTestId('unified-panel-empty')).toBeTruthy();
    });

    it('files chat-owned tabs under the selected chat and keeps workspace tabs visible', async () => {
        const { rerender } = renderPanel({ chatId: 'chat-1' });
        await openViaMenu('unified-panel-open-terminal');
        writeUnifiedPanelState(WS, openTab(
            // A chat-owned file, as AC-04's entry points will open it.
            openTab(EMPTY_UNIFIED_PANEL, { kind: 'browser', ownerWorkspaceId: WS, chatId: 'chat-1', resourceId: 'browser-terminal', label: 'Terminal', browserUrl: 'coc://terminal' }),
            { kind: 'file', ownerWorkspaceId: WS, chatId: 'chat-1', resourceId: 'src/a.ts', label: 'a.ts' },
        ));
        rerender(<UnifiedRightPanel workspaceId={WS} chatId="chat-1" dock={dockStub()} />);
        expect(screen.getAllByRole('tab')).toHaveLength(2);

        // Switching chats drops the chat-owned tab and keeps the workspace one.
        rerender(<UnifiedRightPanel workspaceId={WS} chatId="chat-2" dock={dockStub()} />);
        const labels = screen.getAllByRole('tab').map(node => node.getAttribute('data-kind'));
        expect(labels).toEqual(['browser']);
    });

    it('keeps the draft strip and active body visible when the draft becomes a chat', async () => {
        let state = openTab(EMPTY_UNIFIED_PANEL, {
            kind: 'browser', ownerWorkspaceId: WS, chatId: null, resourceId: 'browser-terminal', label: 'Terminal', browserUrl: 'coc://terminal',
        });
        state = openTab(state, {
            kind: 'file', ownerWorkspaceId: WS, chatId: null, resourceId: 'src/a.ts', label: 'a.ts',
        });
        writeUnifiedPanelState(WS, state);
        const { rerender } = renderPanel({ chatId: null });
        expect(screen.getAllByRole('tab').map(tab => tab.getAttribute('data-kind'))).toEqual(['file', 'browser']);
        expect(await screen.findByTestId('mock-monaco')).toBeTruthy();

        inheritDraftPanelTabs(WS, 'chat-1');
        rerender(<UnifiedRightPanel workspaceId={WS} chatId="chat-1" dock={dockStub()} />);

        expect(screen.getAllByRole('tab').map(tab => tab.getAttribute('data-kind'))).toEqual(['file', 'browser']);
        expect(await screen.findByTestId('mock-monaco')).toBeTruthy();
    });

    it('opens a searched file as a tab of the selected chat', async () => {
        searchFiles.mockResolvedValue({ results: [{ path: 'src/app.ts' }] });
        renderPanel({ chatId: 'chat-1' });
        await act(async () => { fireEvent.click(screen.getByTestId('unified-panel-open-menu')); });
        fireEvent.change(screen.getByTestId('unified-panel-open-menu-search'), { target: { value: 'app' } });
        const result = await screen.findByTestId('unified-panel-open-menu-file-0');
        await act(async () => { fireEvent.click(result); });

        // The menu closes and the file is a chat-scoped tab on the panel.
        expect(screen.queryByTestId('unified-panel-open-menu-popover')).toBeNull();
        const fileId = unifiedTabId({ kind: 'file', ownerWorkspaceId: WS, chatId: 'chat-1', resourceId: 'src/app.ts' });
        expect(screen.getByTestId(`unified-panel-tab-${fileId}`)).toBeTruthy();
    });

    it('hands focus back to the "+" trigger when the menu is dismissed', async () => {
        renderPanel();
        const trigger = screen.getByTestId('unified-panel-open-menu') as HTMLButtonElement;
        trigger.focus();
        await act(async () => { fireEvent.click(trigger); });
        expect(screen.getByTestId('unified-panel-open-menu-popover')).toBeTruthy();

        fireEvent.keyDown(document, { key: 'Escape' });
        expect(screen.queryByTestId('unified-panel-open-menu-popover')).toBeNull();
        expect(document.activeElement).toBe(trigger);
    });

    it('shows an explicit state for a kind it has no view for, instead of a blank panel', () => {
        // Every kind this build knows now renders, so the fallback is for a
        // descriptor from a build that knows one more — it must not blank the panel.
        writeUnifiedPanelState(WS, openTab(EMPTY_UNIFIED_PANEL, {
            kind: 'future-kind' as never, ownerWorkspaceId: WS, chatId: null, resourceId: 'x', label: 'x',
        }));
        renderPanel();
        expect(screen.getByTestId('unified-panel-unsupported')).toBeTruthy();
        expect(screen.queryByTestId('unified-panel-empty')).toBeNull();
    });
});

vi.mock('../../../../src/server/spa/client/react/features/language-servers/fileIdentity', async importOriginal => ({
    ...await importOriginal<object>(),
    resolveOwnedFile: async (_owner: unknown, path: string) => path,
}));
