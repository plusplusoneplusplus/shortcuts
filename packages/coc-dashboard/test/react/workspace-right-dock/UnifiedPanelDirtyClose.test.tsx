/**
 * Unsaved-edit close guard in the unified panel (AC-05).
 *
 * "Switching tabs or chats must never discard drafts" and "closing dirty files
 * resolves unsaved edits first" are two halves of one rule, so these cases
 * cover both against the real buffer: the Explorer's `PreviewPane` with a
 * textarea standing in for Monaco and `explorerApi` standing in for the server.
 *
 * The outcomes pinned here are the ones a user would notice going wrong — a
 * close that silently ate an edit, a Save that reported success after a failed
 * write, and a draft that vanished because its tab was hidden.
 *
 * Notes and canvases autosave, so their unsaved window is a pending debounce
 * rather than a buffer. Their views are stubbed here: the stub stashes the two
 * seams the real `NoteEditor` and `CanvasPanel` publish (`onDirtyChange` and
 * `onRegisterSave`), so a test drives the dirty state and the save outcome from
 * outside while the panel's guard runs for real. The seams themselves are
 * covered where they live — `test/server/spa/notes/NoteEditorHostSeams.test.tsx`
 * and `test/server/spa/client/canvas/CanvasPanel.test.tsx`.
 *
 * @vitest-environment jsdom
 */
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const mockExplorerApi = vi.hoisted(() => ({
    readBlob: vi.fn(),
    writeBlob: vi.fn(),
    readTrustedBlob: vi.fn(),
    searchFiles: vi.fn(async () => ({ results: [] as { path: string }[] })),
}));
vi.mock('../../../src/react/features/repo-detail/explorer/explorerApi', () => ({
    explorerApi: mockExplorerApi,
}));
// Monaco never loads in jsdom; the textarea stands in for the edit buffer.
vi.mock('../../../src/react/shared/file-viewer/MonacoFileEditor', () => ({
    MonacoFileEditor: ({ value, onChange }: any) => (
        <textarea
            data-testid="mock-monaco-textarea"
            value={value}
            onChange={e => onChange?.(e.target.value)}
        />
    ),
    getMonacoLanguage: () => 'plaintext',
}));
let reportTerminalSessions: (sessions: readonly {
    id: string;
    serverSessionId?: string;
    status: 'running' | 'exited';
}[]) => void = () => {};
vi.mock('../../../src/react/features/terminal/TerminalView', () => ({
    TerminalView: ({ onSessionsChange }: {
        onSessionsChange?: (sessions: readonly {
            id: string;
            serverSessionId?: string;
            status: 'running' | 'exited';
        }[]) => void;
    }) => {
        reportTerminalSessions = sessions => onSessionsChange?.(sessions);
        return <div data-testid="mock-terminal" />;
    },
}));
vi.mock('../../../src/react/features/repo-detail/explorer/ExplorerPanel', () => ({
    ExplorerPanel: () => <div data-testid="mock-explorer" />,
}));
vi.mock('../../../src/react/features/notes/NotesView', () => ({
    NotesView: () => <div data-testid="mock-notes" />,
}));
// The two autosaving views, reduced to their host seams (see the header).
type HostSeams = {
    dirty?: (dirty: boolean) => void;
    register?: (save: (() => Promise<boolean>) | null) => void;
};
let noteSeams: HostSeams = {};
let canvasSeams: HostSeams = {};
vi.mock('../../../src/react/features/notes/editor/NoteEditor', () => ({
    NoteEditor: ({ onDirtyChange, onRegisterSave, notePath }: any) => {
        noteSeams = { dirty: onDirtyChange, register: onRegisterSave };
        return <div data-testid="mock-note-editor">{notePath}</div>;
    },
}));
vi.mock('../../../src/react/features/canvas/CanvasPanel', () => ({
    CanvasPanel: ({ onDirtyChange, onRegisterSave, canvasId }: any) => {
        canvasSeams = { dirty: onDirtyChange, register: onRegisterSave };
        return <div data-testid="mock-canvas-panel">{canvasId}</div>;
    },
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
import { clearUnifiedPanelState, readUnifiedPanelState } from '../../../src/react/features/repo-detail/unified-right-panel/unifiedPanelStore';
import { canvasPageInput } from '../../../src/react/features/repo-detail/unified-right-panel/unifiedBrowserTabs';
import { openUnifiedPanelTab } from '../../../src/react/features/repo-detail/unified-right-panel/unifiedPanelOpen';
import { openPanelWorkspaceResource } from '../../../src/react/features/repo-detail/unified-right-panel/unifiedPanelWorkspaceResources';
import { useSplitGitPanel } from '../../../src/react/features/repo-detail/unified-right-panel/useSplitGitPanel';
import type { WorkspaceDockController } from '../../../src/react/features/repo-detail/useWorkspaceDock';
import { recordsClient } from '../../helpers/canvas-rpc';

const WS = 'ws-1';
const CHAT = 'chat-1';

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

function openFile(opts: { path: string; chatId?: string | null } = { path: 'src/a.ts' }) {
    return openUnifiedPanelTab(WS, {
        kind: 'file',
        ownerWorkspaceId: WS,
        chatId: opts.chatId === undefined ? CHAT : opts.chatId,
        resourceId: opts.path,
        label: opts.path.split('/').pop() ?? opts.path,
    });
}

function openCanvas(canvasId = 'canvas-1') {
    return openUnifiedPanelTab(WS, canvasPageInput({ id: canvasId, title: 'Plan canvas' }, {
        ownerWorkspaceId: WS, chatId: CHAT, browserChatId: CHAT,
    }));
}

/** Open a dirty file tab and hand back its id and its ✕. */
async function dirtyFileTab(path = 'src/a.ts') {
    const tabId = openFile({ path });
    render(<UnifiedRightPanel workspaceId={WS} chatId={CHAT} dock={dockStub()} />);
    const editor = await screen.findByTestId('mock-monaco-textarea');
    fireEvent.change(editor, { target: { value: 'edited' } });
    await waitFor(() => expect(screen.getByTestId(`unified-panel-tab-dirty-${tabId}`)).toBeTruthy());
    return { tabId, closeButton: screen.getByTestId(`unified-panel-tab-close-${tabId}`) };
}

beforeEach(() => {
    vi.clearAllMocks();
    mockExplorerApi.searchFiles.mockResolvedValue({ results: [] });
    mockExplorerApi.readBlob.mockResolvedValue({ content: 'hello', encoding: 'utf-8', mimeType: 'text/plain', revision: 'r1' });
    mockExplorerApi.writeBlob.mockResolvedValue({ success: true, revision: 'r2' });
    localStorage.clear();
    clearUnifiedPanelState();
});
afterEach(() => {
    cleanup();
    clearUnifiedPanelState();
    noteSeams = {};
    canvasSeams = {};
});

function pressClose(modifiers: KeyboardEventInit = { ctrlKey: true }) {
    const event = new KeyboardEvent('keydown', { key: 'w', bubbles: true, cancelable: true, ...modifiers });
    act(() => { document.activeElement!.dispatchEvent(event); });
    return event;
}

function exposePanels() {
    for (const panel of screen.getAllByTestId('unified-right-panel')) {
        Object.defineProperty(panel, 'offsetParent', { get: () => panel.style.display === 'none' ? null : document.body });
    }
}

describe('file view close shortcut focus', () => {
    it.each([{ ctrlKey: true }, { metaKey: true }])('closes rendered Markdown after clicking its text (%o)', async modifiers => {
        const backgroundId = openFile({ path: 'background.ts' });
        const tabId = openFile({ path: 'AGENTS.md' });
        render(<><textarea aria-label="Chat composer" /><UnifiedRightPanel workspaceId={WS} chatId={CHAT} dock={dockStub()} /></>);
        exposePanels();
        const markdown = await screen.findByTestId('preview-markdown');
        await userEvent.click(screen.getByRole('textbox', { name: 'Chat composer' }));
        expect(pressClose(modifiers).defaultPrevented).toBe(false);
        await userEvent.click(markdown);
        expect(pressClose(modifiers).defaultPrevented).toBe(true);
        expect(screen.queryByTestId(`unified-panel-tab-${tabId}`)).toBeNull();
        expect(screen.getByTestId(`unified-panel-tab-${backgroundId}`)).toBeTruthy();
        expect(mockExplorerApi.writeBlob).not.toHaveBeenCalled();
    });

    it('preserves a dirty Markdown buffer when closing from rendered view', async () => {
        const tabId = openFile({ path: 'AGENTS.md' });
        render(<UnifiedRightPanel workspaceId={WS} chatId={CHAT} dock={dockStub()} />);
        exposePanels();
        await screen.findByTestId('preview-markdown');
        await userEvent.click(screen.getByRole('button', { name: 'Raw', exact: true }));
        const editor = await screen.findByTestId('mock-monaco-textarea');
        await userEvent.click(editor);
        expect(document.activeElement).toBe(editor);
        fireEvent.change(editor, { target: { value: 'unsaved Markdown' } });
        await userEvent.click(screen.getByRole('button', { name: 'Rendered', exact: true }));
        await userEvent.click(await screen.findByTestId('preview-markdown'));
        expect(pressClose().defaultPrevented).toBe(true);
        fireEvent.click(screen.getByTestId('explorer-close-cancel-btn'));
        expect(screen.getByTestId('preview-markdown').textContent).toContain('unsaved Markdown');
        expect(mockExplorerApi.writeBlob).not.toHaveBeenCalled();
        await userEvent.click(screen.getByTestId('preview-markdown'));
        expect(pressClose({ metaKey: true }).defaultPrevented).toBe(true);
        mockExplorerApi.writeBlob.mockRejectedValueOnce(new Error('save failed'));
        fireEvent.click(screen.getByTestId('explorer-close-save-btn'));
        await screen.findByTestId('explorer-close-tabs-error');
        expect(screen.getByTestId(`unified-panel-tab-${tabId}`)).toBeTruthy();
        fireEvent.click(screen.getByTestId('explorer-close-save-btn'));
        await waitFor(() => expect(screen.queryByTestId(`unified-panel-tab-${tabId}`)).toBeNull());
        expect(mockExplorerApi.writeBlob).toHaveBeenNthCalledWith(1, WS, 'AGENTS.md', 'unsaved Markdown', undefined, 'r1');
        expect(mockExplorerApi.writeBlob).toHaveBeenLastCalledWith(WS, 'AGENTS.md', 'unsaved Markdown', undefined, 'r1');
    });

    it('targets only the focused workspace and yields to the composer or a collapsed panel', async () => {
        const first = openFile({ path: 'AGENTS.md' });
        const second = openUnifiedPanelTab('ws-2', {
            kind: 'file', ownerWorkspaceId: 'member-2', ownerRoutingRef: null,
            chatId: CHAT, resourceId: 'AGENTS.md', label: 'AGENTS.md',
        });
        const panels = (isOpen: boolean) => <>
            <textarea aria-label="Chat composer" />
            <UnifiedRightPanel workspaceId={WS} chatId={CHAT} dock={dockStub()} />
            <UnifiedRightPanel workspaceId="ws-2" chatId={CHAT} dock={dockStub({ isOpen, target: 'member-2' })} />
        </>;
        const rendered = render(panels(true));
        exposePanels();
        await waitFor(() => expect(screen.getAllByTestId('preview-markdown')).toHaveLength(2));
        await userEvent.click(screen.getAllByTestId('preview-markdown')[1]);
        await userEvent.click(screen.getByRole('textbox', { name: 'Chat composer' }));
        expect(pressClose().defaultPrevented).toBe(false);
        expect(screen.getByTestId(`unified-panel-tab-${second}`)).toBeTruthy();
        await userEvent.click(screen.getAllByTestId('preview-markdown')[1]);
        rendered.rerender(panels(false));
        expect(pressClose().defaultPrevented).toBe(false);
        rendered.rerender(panels(true));
        await userEvent.click(screen.getAllByTestId('preview-markdown')[1]);
        expect(pressClose().defaultPrevented).toBe(true);
        expect(screen.queryByTestId(`unified-panel-tab-${second}`)).toBeNull();
        expect(screen.getByTestId(`unified-panel-tab-${first}`)).toBeTruthy();
    });
});

describe('UnifiedRightPanel dirty close guard (AC-05)', () => {
    it('asks before closing a file tab with unsaved edits', async () => {
        const { tabId, closeButton } = await dirtyFileTab();

        fireEvent.click(closeButton);

        expect(screen.getByTestId('explorer-close-tabs-prompt')).toBeTruthy();
        expect(screen.getByTestId('explorer-close-tabs-file').textContent).toBe('src/a.ts');
        // Nothing has happened yet.
        expect(screen.getByTestId(`unified-panel-tab-${tabId}`)).toBeTruthy();
        expect(mockExplorerApi.writeBlob).not.toHaveBeenCalled();
    });

    it.each([{ ctrlKey: true }, { metaKey: true }])('keeps dirty-file confirmation on the close shortcut (%o)', async modifiers => {
        const { tabId } = await dirtyFileTab();
        Object.defineProperty(screen.getByTestId('unified-right-panel'), 'offsetParent', { get: () => document.body });
        const editor = screen.getByTestId('mock-monaco-textarea');
        const press = () => {
            editor.focus();
            const event = new KeyboardEvent('keydown', { key: 'w', bubbles: true, cancelable: true, ...modifiers });
            act(() => { editor.dispatchEvent(event); });
            expect(event.defaultPrevented).toBe(true);
        };
        press();
        expect(screen.getByTestId('explorer-close-tabs-prompt')).toBeTruthy();
        fireEvent.click(screen.getByTestId('explorer-close-cancel-btn'));
        expect(screen.getByTestId(`unified-panel-tab-${tabId}`)).toBeTruthy();
        expect(editor).toHaveValue('edited');
        press();
        fireEvent.click(screen.getByTestId('explorer-close-save-btn'));
        await waitFor(() => expect(mockExplorerApi.writeBlob).toHaveBeenCalledWith(WS, 'src/a.ts', 'edited', undefined, 'r1'));
        await waitFor(() => expect(screen.queryByTestId(`unified-panel-tab-${tabId}`)).toBeNull());
    });

    it('routes middle-click through the unsaved-edit guard without activating the tab', async () => {
        const backgroundTabId = openFile({ path: 'src/background.ts' });
        const activeTabId = openFile({ path: 'src/active.ts' });
        render(<UnifiedRightPanel workspaceId={WS} chatId={CHAT} dock={dockStub()} />);
        fireEvent.change(await screen.findByTestId('mock-monaco-textarea'), { target: { value: 'edited' } });
        await waitFor(() => expect(screen.getByTestId(`unified-panel-tab-dirty-${activeTabId}`)).toBeTruthy());

        fireEvent(
            screen.getByTestId(`unified-panel-tab-${activeTabId}`),
            new MouseEvent('auxclick', { bubbles: true, button: 1 }),
        );

        expect(screen.getByTestId('explorer-close-tabs-prompt')).toBeTruthy();
        expect(screen.getByTestId(`unified-panel-tab-${backgroundTabId}`).getAttribute('aria-selected')).toBe('false');
        expect(screen.getByTestId(`unified-panel-tab-${activeTabId}`).getAttribute('aria-selected')).toBe('true');
        expect(mockExplorerApi.writeBlob).not.toHaveBeenCalled();
    });

    it('processes mixed Close Saved and Close All targets in visible order after cancellations', async () => {
        const dirtyTabId = openFile({ path: 'src/dirty.ts' });
        render(<UnifiedRightPanel workspaceId={WS} chatId={CHAT} dock={dockStub()} />);
        fireEvent.change(await screen.findByTestId('mock-monaco-textarea'), { target: { value: 'edited' } });
        await waitFor(() => expect(screen.getByTestId(`unified-panel-tab-dirty-${dirtyTabId}`)).toBeTruthy());

        const cleanTabId = openFile({ path: 'src/clean.ts' });
        await screen.findByTestId(`unified-panel-tab-${cleanTabId}`);
        fireEvent.click(screen.getByTestId('unified-panel-open-menu'));
        fireEvent.click(screen.getByTestId('unified-panel-open-terminal'));
        const terminalTabId = readUnifiedPanelState(WS).workspaceTabs.find(tab => tab.browserUrl === 'coc://terminal')!.id;
        act(() => {
            reportTerminalSessions([{ id: 't1', serverSessionId: 's-1', status: 'running' }]);
        });

        fireEvent.contextMenu(screen.getByTestId(`unified-panel-tab-${dirtyTabId}`), { clientX: 20, clientY: 30 });
        fireEvent.click(screen.getByTestId('unified-panel-tab-menu-close-other'));
        fireEvent.click(screen.getByTestId('unified-panel-tab-menu-close-saved'));
        expect(screen.getByTestId('unified-panel-close-confirm')).toBeTruthy();
        fireEvent.click(screen.getByTestId('unified-panel-close-confirm-cancel'));

        await waitFor(() => expect(screen.queryByTestId(`unified-panel-tab-${cleanTabId}`)).toBeNull());
        expect(screen.getByTestId(`unified-panel-tab-${terminalTabId}`)).toBeTruthy();
        expect(screen.getByTestId(`unified-panel-tab-${dirtyTabId}`)).toBeTruthy();

        fireEvent.contextMenu(screen.getByTestId(`unified-panel-tab-${dirtyTabId}`), { clientX: 20, clientY: 30 });
        fireEvent.click(screen.getByTestId('unified-panel-tab-menu-close-other'));
        fireEvent.click(screen.getByTestId('unified-panel-tab-menu-close-all'));
        expect(screen.getByTestId('unified-panel-close-confirm')).toBeTruthy();
        fireEvent.click(screen.getByTestId('unified-panel-close-confirm-cancel'));

        await screen.findByTestId('explorer-close-tabs-prompt');
        fireEvent.click(screen.getByTestId('explorer-close-cancel-btn'));
        expect(screen.getByTestId(`unified-panel-tab-${terminalTabId}`)).toBeTruthy();
        expect(screen.getByTestId(`unified-panel-tab-${dirtyTabId}`)).toBeTruthy();
    });

    it('skips queued tabs that stop being visible while a bulk prompt is open', async () => {
        const fileTabId = openFile({ path: 'src/chat-one.ts' });
        const dock = dockStub();
        const { rerender } = render(<UnifiedRightPanel workspaceId={WS} chatId={CHAT} dock={dock} />);
        await screen.findByTestId(`unified-panel-tab-${fileTabId}`);
        fireEvent.click(screen.getByTestId('unified-panel-open-menu'));
        fireEvent.click(screen.getByTestId('unified-panel-open-terminal'));
        act(() => {
            reportTerminalSessions([{ id: 't1', serverSessionId: 's-1', status: 'running' }]);
        });

        fireEvent.contextMenu(screen.getByTestId(`unified-panel-tab-${fileTabId}`), { clientX: 20, clientY: 30 });
        fireEvent.click(screen.getByTestId('unified-panel-tab-menu-close-other'));
        fireEvent.click(screen.getByTestId('unified-panel-tab-menu-close-all'));
        expect(screen.getByTestId('unified-panel-close-confirm')).toBeTruthy();

        rerender(<UnifiedRightPanel workspaceId={WS} chatId="chat-2" dock={dock} />);
        fireEvent.click(screen.getByTestId('unified-panel-close-confirm-cancel'));
        await Promise.resolve();
        rerender(<UnifiedRightPanel workspaceId={WS} chatId={CHAT} dock={dock} />);

        expect(screen.getByTestId(`unified-panel-tab-${fileTabId}`)).toBeTruthy();
    });

    it('cancel leaves the tab and its draft alone', async () => {
        const { tabId, closeButton } = await dirtyFileTab();
        fireEvent.click(closeButton);

        fireEvent.click(screen.getByTestId('explorer-close-cancel-btn'));

        expect(screen.queryByTestId('explorer-close-tabs-prompt')).toBeNull();
        expect(screen.getByTestId(`unified-panel-tab-${tabId}`)).toBeTruthy();
        expect((screen.getByTestId('mock-monaco-textarea') as HTMLTextAreaElement).value).toBe('edited');
        expect(screen.getByTestId(`unified-panel-tab-dirty-${tabId}`)).toBeTruthy();
        expect(mockExplorerApi.writeBlob).not.toHaveBeenCalled();
    });

    it("Don't Save closes the tab without writing", async () => {
        const { tabId, closeButton } = await dirtyFileTab();
        fireEvent.click(closeButton);

        fireEvent.click(screen.getByTestId('explorer-close-dont-save-btn'));

        await waitFor(() => expect(screen.queryByTestId(`unified-panel-tab-${tabId}`)).toBeNull());
        expect(mockExplorerApi.writeBlob).not.toHaveBeenCalled();
        expect(screen.getByTestId('unified-panel-empty')).toBeTruthy();
    });

    it('Save writes the buffer, then closes the tab', async () => {
        const { tabId, closeButton } = await dirtyFileTab();
        fireEvent.click(screen.getByTestId('save-btn'));
        await waitFor(() => expect(screen.queryByTestId(`unified-panel-tab-dirty-${tabId}`)).toBeNull());
        expect(mockExplorerApi.writeBlob).toHaveBeenNthCalledWith(1, WS, 'src/a.ts', 'edited', undefined, 'r1');
        fireEvent.change(screen.getByTestId('mock-monaco-textarea'), { target: { value: 'edited again' } });
        await waitFor(() => expect(screen.getByTestId(`unified-panel-tab-dirty-${tabId}`)).toBeTruthy());
        fireEvent.click(closeButton);

        fireEvent.click(screen.getByTestId('explorer-close-save-btn'));

        await waitFor(() => expect(mockExplorerApi.writeBlob).toHaveBeenNthCalledWith(2, WS, 'src/a.ts', 'edited again', undefined, 'r2'));
        await waitFor(() => expect(screen.queryByTestId(`unified-panel-tab-${tabId}`)).toBeNull());
    });

    it('a failed save keeps the tab, the draft, and the prompt', async () => {
        mockExplorerApi.writeBlob.mockRejectedValueOnce(new Error('disk full'));
        const { tabId, closeButton } = await dirtyFileTab();
        fireEvent.click(closeButton);

        fireEvent.click(screen.getByTestId('explorer-close-save-btn'));

        await screen.findByTestId('explorer-close-tabs-error');
        // The tab survives, and the strip still shows it as unsaved — the write
        // failed, so the buffer is exactly as dirty as it was. (PreviewPane
        // swaps in its own error/retry state, as it does for the Explorer's
        // own tabs; the panel does not second-guess that.)
        expect(screen.getByTestId(`unified-panel-tab-${tabId}`)).toBeTruthy();
        expect(screen.getByTestId(`unified-panel-tab-dirty-${tabId}`)).toBeTruthy();

        // The prompt is a retry, not a dead end.
        fireEvent.click(screen.getByTestId('explorer-close-save-btn'));
        await waitFor(() => expect(screen.queryByTestId(`unified-panel-tab-${tabId}`)).toBeNull());
        expect(mockExplorerApi.writeBlob).toHaveBeenCalledTimes(2);
        expect(mockExplorerApi.writeBlob).toHaveBeenNthCalledWith(1, WS, 'src/a.ts', 'edited', undefined, 'r1');
        expect(mockExplorerApi.writeBlob).toHaveBeenNthCalledWith(2, WS, 'src/a.ts', 'edited', undefined, 'r1');
    });

    it('closes a clean file tab with no prompt', async () => {
        const tabId = openFile({ path: 'src/a.ts' });
        render(<UnifiedRightPanel workspaceId={WS} chatId={CHAT} dock={dockStub()} />);
        await screen.findByTestId('mock-monaco-textarea');

        fireEvent.click(screen.getByTestId(`unified-panel-tab-close-${tabId}`));

        expect(screen.queryByTestId('explorer-close-tabs-prompt')).toBeNull();
        expect(screen.queryByTestId(`unified-panel-tab-${tabId}`)).toBeNull();
    });

    it('keeps a draft alive while its tab is hidden behind another', async () => {
        // The guard only matters if the draft is still there to guard. Switching
        // to another tab hides the buffer with display:none rather than
        // unmounting it, so the edit — and the strip's dirty marker — survive.
        const fileTab = openFile({ path: 'src/a.ts' });
        render(<UnifiedRightPanel workspaceId={WS} chatId={CHAT} dock={dockStub()} />);
        fireEvent.change(await screen.findByTestId('mock-monaco-textarea'), { target: { value: 'edited' } });

        fireEvent.click(screen.getByTestId('unified-panel-open-menu'));
        fireEvent.click(screen.getByTestId('unified-panel-open-notes'));
        await screen.findByTestId('mock-notes');
        expect(screen.getByTestId(`unified-panel-view-${fileTab}`).getAttribute('data-active')).toBe('false');
        expect(screen.getByTestId(`unified-panel-tab-dirty-${fileTab}`)).toBeTruthy();

        fireEvent.click(screen.getByTestId(`unified-panel-tab-${fileTab}`));

        expect((screen.getByTestId('mock-monaco-textarea') as HTMLTextAreaElement).value).toBe('edited');
        // And its ✕ still asks, from the other side of the switch.
        fireEvent.click(screen.getByTestId(`unified-panel-tab-close-${fileTab}`));
        expect(screen.getByTestId('explorer-close-tabs-prompt')).toBeTruthy();
    });

    it('asks before closing a note whose autosave has not landed, and saves on request', async () => {
        const tabId = openUnifiedPanelTab(WS, {
            kind: 'note',
            ownerWorkspaceId: WS,
            chatId: null,
            resourceId: 'auto||docs/plan.md',
            label: 'plan.md',
        });
        render(<UnifiedRightPanel workspaceId={WS} chatId={CHAT} dock={dockStub()} />);
        await screen.findByTestId('mock-note-editor');

        const save = vi.fn(async () => true);
        act(() => { noteSeams.register?.(save); noteSeams.dirty?.(true); });
        expect(screen.getByTestId(`unified-panel-tab-dirty-${tabId}`)).toBeTruthy();

        fireEvent.click(screen.getByTestId(`unified-panel-tab-close-${tabId}`));
        expect(screen.getByTestId('explorer-close-tabs-prompt')).toBeTruthy();
        // The prompt names the note, not its opaque descriptor identity.
        expect(screen.getByTestId('explorer-close-tabs-file').textContent).toContain('docs/plan.md');

        fireEvent.click(screen.getByTestId('explorer-close-save-btn'));

        await waitFor(() => expect(screen.queryByTestId(`unified-panel-tab-${tabId}`)).toBeNull());
        expect(save).toHaveBeenCalledTimes(1);
    });

    it("Don't Save closes a dirty canvas without flushing its draft", async () => {
        const tabId = openCanvas();
        render(<UnifiedRightPanel workspaceId={WS} chatId={CHAT} dock={dockStub()} />);
        await screen.findByTestId('mock-canvas-panel');

        const save = vi.fn(async () => true);
        act(() => { canvasSeams.register?.(save); canvasSeams.dirty?.(true); });

        fireEvent.click(screen.getByTestId(`unified-panel-tab-close-${tabId}`));
        fireEvent.click(screen.getByTestId('explorer-close-dont-save-btn'));

        await waitFor(() => expect(screen.queryByTestId(`unified-panel-tab-${tabId}`)).toBeNull());
        expect(save).not.toHaveBeenCalled();
    });

    it('a canvas whose save is refused keeps its tab, its dirty mark, and a retry', async () => {
        const tabId = openCanvas();
        render(<UnifiedRightPanel workspaceId={WS} chatId={CHAT} dock={dockStub()} />);
        await screen.findByTestId('mock-canvas-panel');

        const save = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
        act(() => { canvasSeams.register?.(save); canvasSeams.dirty?.(true); });

        fireEvent.click(screen.getByTestId(`unified-panel-tab-close-${tabId}`));
        fireEvent.click(screen.getByTestId('explorer-close-save-btn'));

        await screen.findByTestId('explorer-close-tabs-error');
        expect(screen.getByTestId(`unified-panel-tab-${tabId}`)).toBeTruthy();
        expect(screen.getByTestId(`unified-panel-tab-dirty-${tabId}`)).toBeTruthy();

        fireEvent.click(screen.getByTestId('explorer-close-save-btn'));
        await waitFor(() => expect(screen.queryByTestId(`unified-panel-tab-${tabId}`)).toBeNull());
        expect(save).toHaveBeenCalledTimes(2);
    });

    it('asks before closing the Git tab while its working-tree diff is dirty; Save writes, then closes', async () => {
        const tabId = openPanelWorkspaceResource('git', { workspaceId: WS, routingRef: null, chatId: CHAT });
        // The detail reports through `useSplitGitPanel`, exactly as `RepoGitTab`
        // forwards its edited working-tree diff's dirty/save seams.
        let detail: ReturnType<typeof useSplitGitPanel> | null = null;
        function GitDetailProbe() {
            detail = useSplitGitPanel({ scopeWorkspaceId: WS, enabled: true });
            return null;
        }
        render(<>
            <UnifiedRightPanel workspaceId={WS} chatId={CHAT} dock={dockStub()} />
            <GitDetailProbe />
        </>);
        await screen.findByTestId('unified-git-tab');

        const save = vi.fn(async () => true);
        act(() => { detail!.onDetailRegisterSave?.(save); detail!.onDetailDirtyChange?.(true); });
        expect(screen.getByTestId(`unified-panel-tab-dirty-${tabId}`)).toBeTruthy();

        fireEvent.click(screen.getByTestId(`unified-panel-tab-close-${tabId}`));
        expect(screen.getByTestId('explorer-close-tabs-prompt')).toBeTruthy();
        fireEvent.click(screen.getByTestId('explorer-close-cancel-btn'));
        expect(screen.getByTestId(`unified-panel-tab-${tabId}`)).toBeTruthy();
        expect(save).not.toHaveBeenCalled();

        fireEvent.click(screen.getByTestId(`unified-panel-tab-close-${tabId}`));
        fireEvent.click(screen.getByTestId('explorer-close-save-btn'));
        await waitFor(() => expect(screen.queryByTestId(`unified-panel-tab-${tabId}`)).toBeNull());
        expect(save).toHaveBeenCalledTimes(1);
    });

    it("Don't Save closes a dirty Git tab without writing; a failed save keeps it", async () => {
        const tabId = openPanelWorkspaceResource('git', { workspaceId: WS, routingRef: null, chatId: CHAT });
        let detail: ReturnType<typeof useSplitGitPanel> | null = null;
        function GitDetailProbe() {
            detail = useSplitGitPanel({ scopeWorkspaceId: WS, enabled: true });
            return null;
        }
        render(<>
            <UnifiedRightPanel workspaceId={WS} chatId={CHAT} dock={dockStub()} />
            <GitDetailProbe />
        </>);
        await screen.findByTestId('unified-git-tab');
        const save = vi.fn(async () => false);
        act(() => { detail!.onDetailRegisterSave?.(save); detail!.onDetailDirtyChange?.(true); });

        fireEvent.click(screen.getByTestId(`unified-panel-tab-close-${tabId}`));
        fireEvent.click(screen.getByTestId('explorer-close-save-btn'));
        await screen.findByTestId('explorer-close-tabs-error');
        expect(screen.getByTestId(`unified-panel-tab-dirty-${tabId}`)).toBeTruthy();

        fireEvent.click(screen.getByTestId('explorer-close-dont-save-btn'));
        await waitFor(() => expect(screen.queryByTestId(`unified-panel-tab-${tabId}`)).toBeNull());
        expect(save).toHaveBeenCalledTimes(1);
    });

    it('closes a clean canvas tab with no prompt', async () => {
        const tabId = openCanvas();
        render(<UnifiedRightPanel workspaceId={WS} chatId={CHAT} dock={dockStub()} />);
        await screen.findByTestId('mock-canvas-panel');
        act(() => { canvasSeams.register?.(vi.fn(async () => true)); });

        fireEvent.click(screen.getByTestId(`unified-panel-tab-close-${tabId}`));

        expect(screen.queryByTestId('explorer-close-tabs-prompt')).toBeNull();
        expect(screen.queryByTestId(`unified-panel-tab-${tabId}`)).toBeNull();
    });

    it('drops a pending prompt whose tab went away with a chat switch', async () => {
        const { tabId, closeButton } = await dirtyFileTab();
        fireEvent.click(closeButton);
        expect(screen.getByTestId('explorer-close-tabs-prompt')).toBeTruthy();

        cleanup();
        // The same panel, now showing another chat: the file tab is chat-owned,
        // so it is not in this scope and there is nothing left to ask about.
        render(<UnifiedRightPanel workspaceId={WS} chatId="chat-2" dock={dockStub()} />);

        expect(screen.queryByTestId('explorer-close-tabs-prompt')).toBeNull();
        expect(screen.queryByTestId(`unified-panel-tab-${tabId}`)).toBeNull();
    });
});
