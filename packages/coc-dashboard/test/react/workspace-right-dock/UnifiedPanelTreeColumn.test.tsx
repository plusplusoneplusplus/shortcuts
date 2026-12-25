import '../language-servers/fileIdentityMock';
/**
 * The unified panel's file-tree column (AC-01c) — the tree rendered as a
 * panel-level column on the right edge rather than as a tab.
 *
 * What these cases pin is the shell's side of the contract: the column is there
 * for every kind of active tab and for no tabs at all, it survives a tab switch
 * without remounting, it never squeezes the active view below its minimum, and a
 * panel dragged too narrow hides it without discarding the user's open bit. The
 * state module's own rules (clamping maths, the codec) are covered in
 * `unifiedPanelTree.test.tsx`.
 *
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useContext } from 'react';

vi.mock('../../../src/react/features/terminal/TerminalView', () => ({
    TerminalView: ({ workspaceId }: { workspaceId: string }) => (
        <div data-testid="mock-terminal">terminal:{workspaceId}</div>
    ),
}));
// The tree is the real `ExplorerPanel` in sidebar mode; here it is stubbed so
// the case exercises the column, not Monaco and the tree API. `onOpenFile` is
// surfaced as a button so a file click is a real user event.
vi.mock('../../../src/react/features/repo-detail/explorer/ExplorerPanel', () => ({
    ExplorerPanel: ({ workspaceId, deepLink, mode, onOpenFile }: {
        workspaceId: string;
        deepLink?: boolean;
        mode?: string;
        onOpenFile?: (
            file: { path: string; name: string; line?: number },
            options: { preview: boolean },
        ) => void;
    }) => (
        <div data-testid="mock-explorer" data-mode={mode}>
            explorer:{workspaceId}:{String(deepLink)}
            <button
                type="button"
                data-testid="mock-explorer-open"
                onClick={() => onOpenFile?.({ path: 'src/app.ts', name: 'app.ts' }, { preview: true })}
            >
                open
            </button>
        </div>
    ),
}));
vi.mock('../../../src/react/features/notes/NotesView', () => ({
    NotesView: ({ workspaceId }: { workspaceId: string }) => (
        <div data-testid="mock-notes">notes:{workspaceId}</div>
    ),
}));
vi.mock('../../../src/react/features/repo-detail/explorer/explorerApi', () => ({
    explorerApi: {
        searchFiles: async () => ({ results: [] as { path: string }[] }),
        readBlob: async () => ({ content: '', encoding: 'utf-8', mimeType: 'text/plain' }),
        writeBlob: async () => ({ success: true }),
        readTrustedBlob: async () => ({ content: '', encoding: 'utf-8', mimeType: 'text/plain' }),
    },
}));
vi.mock('../../../src/react/shared/file-viewer/MonacoFileEditor', () => ({
    MonacoFileEditor: () => <div data-testid="mock-monaco" />,
    getMonacoLanguage: () => 'plaintext',
}));
vi.mock('../../../src/react/repos/cloneRegistry', () => ({
    subscribeCloneBaseUrl: () => () => {},
    getCocClientForWorkspace: () => recordsClient({ listFiles: () => [], createFile: () => ({ id: 'c1', title: 'c' }) }),
    lookupCloneBaseUrl: () => null,
}));
// `PreviewPane` opens a language document for every live repo file; this suite
// is about panel behaviour, not language support.
vi.mock('../../../src/react/features/language-servers/languageServerClient',
    async () => await import('../language-servers/inertTransportMock'));


import { UnifiedRightPanel } from '../../../src/react/features/repo-detail/unified-right-panel/UnifiedRightPanel';
import { clearUnifiedPanelState } from '../../../src/react/features/repo-detail/unified-right-panel/unifiedPanelStore';
import {
    UNIFIED_PANEL_VIEW_MIN_WIDTH,
    UNIFIED_TREE_MIN_PANEL_WIDTH,
    UNIFIED_TREE_MIN_WIDTH,
    clearUnifiedTreeState,
    readUnifiedTreeState,
    writeUnifiedTreeState,
} from '../../../src/react/features/repo-detail/unified-right-panel/unifiedPanelTree';
import type { WorkspaceDockController } from '../../../src/react/features/repo-detail/useWorkspaceDock';
import { recordsClient } from '../../helpers/canvas-rpc';
import { GitNavigatorOpenDetailContext } from '../../../src/react/features/repo-detail/unified-right-panel/gitNavigatorContext';
import { openPanelWorkspaceResource } from '../../../src/react/features/repo-detail/unified-right-panel/unifiedPanelWorkspaceResources';
import { OPEN_PANEL_DIRECTORY_EVENT } from '../../../src/react/features/repo-detail/unified-right-panel/resolveChatFileLink';

const WS = 'ws-1';

function dockStub(overrides: Partial<WorkspaceDockController> = {}): WorkspaceDockController {
    return {
        isOpen: true,
        toggleOpen: vi.fn(),
        mode: 'explorer',
        selectMode: vi.fn(),
        target: WS,
        setTarget: vi.fn(),
        targets: [],
        width: 900,
        maxWidth: 1200,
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

/** The column's rendered width in px, or null when it is not mounted. */
function treeWidth(): number | null {
    const column = screen.queryByTestId('unified-panel-tree');
    const inner = column?.querySelector('[data-tree-width]');
    return inner === null || inner === undefined ? null : Number(inner.getAttribute('data-tree-width'));
}

function GitNavigatorStub() {
    const open = useContext(GitNavigatorOpenDetailContext);
    return <button type="button" onClick={() => open?.()}>Select changed file</button>;
}

describe('unified panel file-tree column', () => {
    beforeEach(() => {
        localStorage.clear();
        clearUnifiedPanelState();
        clearUnifiedTreeState();
    });
    afterEach(() => {
        cleanup();
        clearUnifiedPanelState();
        clearUnifiedTreeState();
    });

    it('starts collapsed and keeps the mounted Explorer hidden until opened', () => {
        renderPanel();
        expect(screen.queryByTestId('unified-panel-tree')).toBeNull();
        expect(screen.getByTestId('unified-panel-mode-column').style.display).toBe('none');
        expect(screen.getByTestId('mock-explorer')).toBeTruthy();
    });

    it('collapses and reopens the navigator without closing the panel or remounting Explorer', async () => {
        writeUnifiedTreeState(WS, { open: true, width: 220 });
        renderPanel();
        const explorer = screen.getByTestId('mock-explorer');

        await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Hide Explorer' })); });
        expect(readUnifiedTreeState(WS).open).toBe(false);
        expect(screen.getByTestId('unified-panel-mode-column').style.display).toBe('none');
        expect(screen.getByTestId('unified-panel-empty')).toBeTruthy();

        await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Show Explorer' })); });
        expect(readUnifiedTreeState(WS).open).toBe(true);
        expect(screen.getByTestId('unified-panel-tree').style.display).toBe('');
        expect(screen.getByTestId('mock-explorer')).toBe(explorer);
    });

    it('renders beside the empty state, so closing the last tab leaves the panel open', () => {
        writeUnifiedTreeState(WS, { open: true, width: 220 });
        renderPanel();

        // Tree + "Nothing open" together: the column is panel-level chrome, so
        // an empty tab set is not an empty panel.
        expect(screen.getByTestId('unified-panel-tree')).toBeTruthy();
        expect(screen.getByTestId('unified-panel-empty')).toBeTruthy();
        expect(screen.getByTestId('mock-explorer').getAttribute('data-mode')).toBe('sidebar');
        expect(treeWidth()).toBe(220);
    });

    it('renders for every tab kind and survives a tab switch without remounting', async () => {
        writeUnifiedTreeState(WS, { open: true, width: 220 });
        renderPanel();
        await openViaMenu('unified-panel-open-terminal');

        const tree = screen.getByTestId('mock-explorer');
        expect(screen.getByTestId('mock-terminal')).toBeTruthy();

        await openViaMenu('unified-panel-open-notes');
        // Same DOM node — the column is outside the per-tab view area.
        expect(screen.getByTestId('mock-explorer')).toBe(tree);
        expect(screen.getByTestId('mock-notes')).toBeTruthy();
    });

    it('stays open across a collapse and reopen of the dock', () => {
        writeUnifiedTreeState(WS, { open: true, width: 260 });
        const { rerender } = renderPanel();
        const tree = screen.getByTestId('mock-explorer');

        rerender(<UnifiedRightPanel workspaceId={WS} dock={dockStub({ isOpen: false })} />);
        expect(screen.getByTestId('mock-explorer')).toBe(tree);

        rerender(<UnifiedRightPanel workspaceId={WS} dock={dockStub()} />);
        expect(screen.getByTestId('unified-panel-tree')).toBeTruthy();
        expect(treeWidth()).toBe(260);
    });

    it('points the tree at the dock target and deep-links only for its own workspace', () => {
        writeUnifiedTreeState(WS, { open: true, width: 220 });
        const member = 'ws-member';
        renderPanel({
            dock: dockStub({
                target: member,
                targets: [{ workspaceId: WS, label: 'group' }, { workspaceId: member, label: 'api' }],
            }),
        });
        expect(screen.getByTestId('mock-explorer').textContent).toContain(`explorer:${member}:false`);

        cleanup();
        renderPanel();
        expect(screen.getByTestId('mock-explorer').textContent).toContain(`explorer:${WS}:true`);
    });

    it('never deep-links when the host keeps its page in the hash', () => {
        writeUnifiedTreeState(WS, { open: true, width: 220 });
        renderPanel({ explorerDeepLink: false });
        expect(screen.getByTestId('mock-explorer').textContent).toContain(`explorer:${WS}:false`);
    });

    it('shows the placeholder instead of the tree when there are no files to browse', () => {
        writeUnifiedTreeState(WS, { open: true, width: 220 });
        renderPanel({ filesPlaceholder: 'Attach a repo or folder to browse files.' });
        expect(screen.getByTestId('unified-panel-no-files').textContent).toBe('Attach a repo or folder to browse files.');
        expect(screen.queryByTestId('mock-explorer')).toBeNull();
    });

    it('opens a file picked in the tree as a tab owned by the target repo', async () => {
        writeUnifiedTreeState(WS, { open: true, width: 220 });
        const member = 'ws-member';
        renderPanel({
            dock: dockStub({
                target: member,
                targets: [{ workspaceId: WS, label: 'group' }, { workspaceId: member, label: 'api' }],
            }),
        });

        await act(async () => { fireEvent.click(screen.getByTestId('mock-explorer-open')); });
        const [tab] = screen.getAllByRole('tab');
        expect(screen.getAllByRole('tab')).toHaveLength(1);
        // Scoped to the tab: the panel's toolbar row now names the same file, so
        // a document-wide text query would match twice.
        expect(tab.querySelector('[data-testid^="unified-panel-tab-label-"]')?.textContent).toBe('app.ts');
        // The owning clone is not the panel's own workspace, so the tab is
        // attributed to it on hover rather than by a badge.
        expect(tab.querySelector('[data-testid^="unified-panel-tab-repo-"]')).toBeNull();
        expect(tab.getAttribute('title')).toContain('api: ');
    });

    it('clamps its width so the active view keeps its minimum', () => {
        // A stored width wider than this panel can afford beside a usable view.
        writeUnifiedTreeState(WS, { open: true, width: 400 });
        renderPanel({ dock: dockStub({ width: 500 }) });
        expect(treeWidth()).toBe(500 - UNIFIED_PANEL_VIEW_MIN_WIDTH);
        // The user's request is untouched — a wider panel gets it back.
        expect(readUnifiedTreeState(WS).width).toBe(400);
    });

    it('hides on a panel too narrow for both columns, and returns when it widens', () => {
        writeUnifiedTreeState(WS, { open: true, width: 220 });
        const narrow = dockStub({ width: UNIFIED_TREE_MIN_PANEL_WIDTH - 1 });
        const { rerender } = renderPanel({ dock: narrow });

        // Hidden, not unmounted: the tree keeps its expansion, and the open bit
        // the user set is not flipped by a drag on the panel edge.
        expect(screen.getByTestId('unified-panel-tree').style.display).toBe('none');
        expect(readUnifiedTreeState(WS).open).toBe(true);

        rerender(<UnifiedRightPanel workspaceId={WS} dock={dockStub({ width: UNIFIED_TREE_MIN_PANEL_WIDTH })} />);
        expect(screen.getByTestId('unified-panel-tree').style.display).toBe('');
    });

    it('persists a width dragged on its own handle', () => {
        writeUnifiedTreeState(WS, { open: true, width: 220 });
        renderPanel();

        const handle = screen.getByTestId('unified-panel-tree-resize-handle');
        expect(handle.getAttribute('aria-valuenow')).toBe('220');
        // Right-anchored: dragging left widens the column.
        fireEvent.mouseDown(handle, { clientX: 600 });
        act(() => { fireEvent.mouseMove(document, { clientX: 550 }); });
        act(() => { fireEvent.mouseUp(document); });

        expect(treeWidth()).toBe(270);
        expect(readUnifiedTreeState(WS).width).toBe(270);
    });

    it('shrinks to the minimum after the panel width clamps the resize range', () => {
        writeUnifiedTreeState(WS, { open: true, width: 200 });
        const { rerender } = renderPanel();
        rerender(<UnifiedRightPanel workspaceId={WS} dock={dockStub({ width: UNIFIED_TREE_MIN_PANEL_WIDTH + 4 })} />);

        const handle = screen.getByRole('separator', { name: 'Resize file tree' });
        const current = Number(handle.getAttribute('aria-valuenow'));
        expect(current).toBe(UNIFIED_TREE_MIN_WIDTH + 4);
        expect(handle.getAttribute('aria-valuemax')).toBe(String(current));
        fireEvent.mouseDown(handle, { clientX: 600 });
        expect(document.querySelector('[data-resize-overlay]')).not.toBeNull();
        act(() => {
            fireEvent.mouseMove(document, { clientX: 600 + current - UNIFIED_TREE_MIN_WIDTH + 20 });
        });
        act(() => { fireEvent.mouseUp(document); });

        expect(handle.getAttribute('aria-valuenow')).toBe(String(UNIFIED_TREE_MIN_WIDTH));
        expect(treeWidth()).toBe(UNIFIED_TREE_MIN_WIDTH);
        expect(readUnifiedTreeState(WS).width).toBe(UNIFIED_TREE_MIN_WIDTH);
        expect(document.querySelector('[data-resize-overlay]')).toBeNull();
    });

    it('reacts to a tree state written from outside the panel', () => {
        renderPanel();
        expect(screen.queryByTestId('unified-panel-tree')).toBeNull();

        act(() => { writeUnifiedTreeState(WS, { open: true, width: 220 }); });
        expect(screen.getByTestId('unified-panel-tree')).toBeTruthy();

        act(() => { writeUnifiedTreeState(WS, { open: false, width: 220 }); });
        expect(screen.queryByTestId('unified-panel-tree')).toBeNull();
    });

    it('hides Explorer for Git without changing the file tab preference', async () => {
        writeUnifiedTreeState(WS, { open: true, width: 220 });
        renderPanel({ gitNavigator: <GitNavigatorStub />, dock: dockStub({ width: 900 }) });
        await act(async () => { fireEvent.click(screen.getByTestId('mock-explorer-open')); });
        const fileTab = screen.getByRole('tab', { name: /app.ts/ });
        act(() => { openPanelWorkspaceResource('git', { workspaceId: WS, routingRef: null, chatId: null }); });
        expect(screen.getByTestId('unified-panel-mode-column').style.display).toBe('none');
        expect(readUnifiedTreeState(WS)).toEqual({ open: true, width: 220 });

        fireEvent.click(screen.getByRole('button', { name: 'Show Explorer' }));
        expect(screen.getByTestId('unified-panel-tree').style.display).toBe('');
        fireEvent.click(fileTab);
        expect(screen.getByTestId('unified-panel-tree').style.display).toBe('');
        fireEvent.click(screen.getByRole('tab', { name: /Git/ }));
        expect(screen.getByTestId('unified-panel-mode-column').style.display).toBe('none');
        expect(readUnifiedTreeState(WS)).toEqual({ open: true, width: 220 });
    });

    it.each([[300, false], [300, true], [900, false], [900, true]])(
        'opens Explorer from Threads over Git at %ipx (saved open: %s)', async (width, savedOpen) => {
            writeUnifiedTreeState(WS, { open: savedOpen, width: 220 });
            renderPanel({
                dock: dockStub({ width }),
                gitNavigator: <GitNavigatorStub />,
                hostTabs: [{ id: 'threads', label: 'Threads', content: <div>Thread list</div> }],
            });
            act(() => { openPanelWorkspaceResource('git', { workspaceId: WS, routingRef: null, chatId: null }); });
            fireEvent.click(screen.getByRole('tab', { name: 'Threads' }));
            await openViaMenu('unified-panel-open-explorer');
            expect(screen.getByTestId('unified-panel-tree').style.display).toBe('');
            expect(readUnifiedTreeState(WS).open).toBe(savedOpen);
        },
    );

    it('opens Explorer for a folder link while Git is active', () => {
        act(() => { openPanelWorkspaceResource('git', { workspaceId: WS, routingRef: null, chatId: null }); });
        renderPanel({ dock: dockStub({ setTarget: vi.fn().mockReturnValue(true) }) });
        const detail = { scopeWorkspaceId: WS, chatId: null, ownerWorkspaceId: WS, path: 'src', handled: false };
        act(() => { window.dispatchEvent(new CustomEvent(OPEN_PANEL_DIRECTORY_EVENT, { detail })); });
        expect(detail.handled).toBe(true);
        expect(screen.getByTestId('unified-panel-tree').style.display).toBe('');
        expect(readUnifiedTreeState(WS).open).toBe(false);
    });

    it('uses the full Git tab for detail below 660px and restores both panes above it', () => {
        const gitNavigator = <GitNavigatorStub />;
        act(() => { openPanelWorkspaceResource('git', { workspaceId: WS, routingRef: null, chatId: null }); });
        const { rerender } = renderPanel({ gitNavigator, dock: dockStub({ width: 659 }) });
        const list = screen.getByTestId('unified-panel-git-navigator');
        expect(list.style.display).toBe('');
        fireEvent.click(screen.getByRole('button', { name: 'Select changed file' }));
        expect(list.style.display).toBe('none');
        expect(screen.getByRole('button', { name: 'Back to changes' })).toBeTruthy();
        fireEvent.click(screen.getByRole('button', { name: 'Back to changes' }));
        expect(list.style.display).toBe('');
        fireEvent.click(screen.getByRole('button', { name: 'Select changed file' }));
        rerender(<UnifiedRightPanel workspaceId={WS} dock={dockStub({ width: 660 })} gitNavigator={gitNavigator} />);
        expect(list.style.display).toBe('');
        expect(screen.queryByRole('button', { name: 'Back to changes' })).toBeNull();
        rerender(<UnifiedRightPanel workspaceId={WS} dock={dockStub({ width: 659 })} gitNavigator={gitNavigator} />);
        expect(list.style.display).toBe('none');
    });
});
