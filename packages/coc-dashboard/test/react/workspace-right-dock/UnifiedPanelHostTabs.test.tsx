/**
 * Host tabs: the Projects view mounts the unified panel with Threads and
 * Context as its first two tabs. They show the host's content in place of the
 * resource view, give way to any resource opened or revealed, survive chat
 * switches, and the host (not the panel) owns visibility.
 *
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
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
    TerminalView: ({ onSessionsChange, openRequest, workspaceId, routingRef, isActive }: {
        openRequest?: number; workspaceId: string; routingRef?: string | null; isActive?: boolean;
        onSessionsChange?: (sessions: readonly {
            id: string;
            serverSessionId?: string;
            status: 'running' | 'exited';
        }[]) => void;
    }) => {
        reportTerminalSessions = sessions => onSessionsChange?.(sessions);
        return <div data-testid="mock-terminal" data-request={openRequest} data-owner={workspaceId} data-route={routingRef} data-active={String(isActive)} />;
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
import { openUnifiedPanelTab } from '../../../src/react/features/repo-detail/unified-right-panel/unifiedPanelOpen';
import { chatCommitPanelTarget, openPanelGitCommit } from '../../../src/react/features/repo-detail/unified-right-panel/panelGitCommit';
import { UnifiedPanelHostProvider } from '../../../src/react/features/repo-detail/unified-right-panel/unifiedPanelHost';
import { TurnArtifactCards } from '../../../src/react/shared/ArtifactCard';
import {
    clearUnifiedTreeState,
    writeUnifiedTreeState,
} from '../../../src/react/features/repo-detail/unified-right-panel/unifiedPanelTree';
import type { WorkspaceDockController } from '../../../src/react/features/repo-detail/useWorkspaceDock';
import {
    openWorkspaceDock,
    subscribeWorkspaceDockReveal,
    workspaceDockOpenStorageKey,
} from '../../../src/react/features/repo-detail/WorkspaceDockToggle';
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

function openFile(path: string, chatId: string | null = CHAT) {
    return openUnifiedPanelTab(WS, {
        kind: 'file',
        ownerWorkspaceId: WS,
        chatId,
        resourceId: path,
        label: path.split('/').pop() ?? path,
    });
}

function renderPanel(chatId: string | null = CHAT, onHide = vi.fn()) {
    const hostTabs = [
        { id: 'threads', label: 'Threads', content: <div data-testid="host-threads">threads</div> },
        { id: 'context', label: 'Context', content: <div data-testid="host-context">context</div> },
    ];
    const ui = (chat: string | null) => <UnifiedRightPanel workspaceId={WS} chatId={chat} dock={dockStub()} hostTabs={hostTabs} onHide={onHide} />;
    const view = render(ui(chatId));
    return { ...view, onHide, setChat: (chat: string | null) => view.rerender(ui(chat)) };
}

function dockOpenBit(): string | null {
    return localStorage.getItem(workspaceDockOpenStorageKey(WS));
}

beforeEach(() => {
    vi.clearAllMocks();
    mockExplorerApi.searchFiles.mockResolvedValue({ results: [] });
    mockExplorerApi.readBlob.mockResolvedValue({ content: 'hello', encoding: 'utf-8', mimeType: 'text/plain' });
    localStorage.clear();
    clearUnifiedPanelState();
    clearUnifiedTreeState();
    writeUnifiedTreeState(WS, { open: false, width: 220 });
});
afterEach(() => {
    cleanup();
    clearUnifiedPanelState();
    clearUnifiedTreeState();
});

/** Whether a host tab's content is on screen (it stays mounted, hidden, once visited). */
function hostShown(id: string): boolean {
    const node = screen.queryByTestId(`unified-panel-host-content-${id}`);
    return !!node && node.style.display !== 'none';
}

describe('UnifiedRightPanel host tabs (Projects view Threads/Context)', () => {
    it('starts on the first host tab, ahead of the resource tabs', () => {
        openFile('src/a.ts');
        renderPanel();
        expect(screen.getByTestId('unified-panel-host-tab-threads').getAttribute('aria-selected')).toBe('true');
        expect(screen.getByTestId('host-threads')).toBeTruthy();
        expect(screen.getByTestId('unified-panel-content').style.display).toBe('none');
        // No resource tab reads as selected while a host tab is.
        expect(screen.queryAllByRole('tab', { selected: true }).map(tab => tab.dataset.testid))
            .toEqual(['unified-panel-host-tab-threads']);
    });

    it('selects the requested host tab for each new request', () => {
        const id = openFile('src/a.ts');
        const hostTabs = [
            { id: 'threads', label: 'Threads', content: <div data-testid="host-threads">threads</div> },
            { id: 'context', label: 'Context', content: <div data-testid="host-context">context</div> },
        ];
        const ui = (request: { id: string; seq: number } | null) => <UnifiedRightPanel workspaceId={WS} chatId={CHAT} dock={dockStub()} hostTabs={hostTabs} hostActiveRequest={request} />;
        const view = render(ui(null));
        fireEvent.click(screen.getByTestId(`unified-panel-tab-${id}`));
        expect(hostShown('threads')).toBe(false);
        view.rerender(ui({ id: 'threads', seq: 1 }));
        expect(hostShown('threads')).toBe(true);
        // The user can still switch away; only a new request selects it again.
        fireEvent.click(screen.getByTestId('unified-panel-host-tab-context'));
        view.rerender(ui({ id: 'threads', seq: 1 }));
        expect(hostShown('context')).toBe(true);
        view.rerender(ui({ id: 'threads', seq: 2 }));
        expect(hostShown('threads')).toBe(true);
    });

    it('switches between host tabs and to a resource tab and back', () => {
        const id = openFile('src/a.ts');
        renderPanel();
        fireEvent.click(screen.getByTestId('unified-panel-host-tab-context'));
        expect(hostShown('context')).toBe(true);
        expect(hostShown('threads')).toBe(false);
        // Hidden, not unmounted: an open thread and its draft survive the switch.
        expect(screen.getByTestId('host-threads')).toBeTruthy();
        fireEvent.click(screen.getByTestId(`unified-panel-tab-${id}`));
        expect(hostShown('context')).toBe(false);
        expect(screen.getByTestId('unified-panel-content').style.display).toBe('');
        expect(screen.getByTestId(`unified-panel-tab-${id}`).getAttribute('aria-selected')).toBe('true');
        fireEvent.click(screen.getByTestId('unified-panel-host-tab-threads'));
        expect(hostShown('threads')).toBe(true);
    });

    it('renders every tab as a pill beside the host tabs', () => {
        openFile('src/a.ts');
        renderPanel();
        const strip = screen.getByTestId('unified-panel-tab-strip');
        expect(strip.dataset.variant).toBe('pills');
        expect(strip.dataset.hasResources).toBe('true');
        // Names stay reachable when a narrow strip shows the host tabs as icons.
        expect(screen.getByTestId('unified-panel-host-tab-threads').getAttribute('title')).toBe('Threads');
    });

    it('shows the host\'s Git list beside the Git tab only while that tab is selected', () => {
        const fileId = openFile('src/a.ts');
        const gitId = openUnifiedPanelTab(WS, {
            kind: 'browser', ownerWorkspaceId: WS, chatId: null, resourceId: 'coc-git', label: 'Git', browserUrl: 'coc://git',
        });
        render(<UnifiedRightPanel workspaceId={WS} chatId={CHAT} dock={dockStub()}
            hostTabs={[{ id: 'threads', label: 'Threads', content: <div /> }]}
            gitNavigator={<div data-testid="host-git-list" />} />);
        fireEvent.click(screen.getByTestId(`unified-panel-tab-${gitId}`));
        expect(screen.getByTestId('host-git-list')).toBeTruthy();
        expect(screen.getByTestId('unified-panel-git-navigator').style.display).toBe('');
        fireEvent.click(screen.getByTestId(`unified-panel-tab-${fileId}`));
        // Hidden, not unmounted, so the list keeps portaling the Git detail.
        expect(screen.getByTestId('unified-panel-git-navigator').style.display).toBe('none');
    });

    it('leaves the host tab when the Explorer opens from "+"', () => {
        renderPanel();
        expect(hostShown('threads')).toBe(true);
        fireEvent.click(screen.getByTestId('unified-panel-open-menu'));
        fireEvent.click(screen.getByTestId('unified-panel-open-explorer'));
        expect(hostShown('threads')).toBe(false);
        expect(screen.getByTestId('unified-panel-content').style.display).toBe('');
        expect(screen.getByTestId('mock-explorer')).toBeTruthy();
    });

    it.each([
        [WS, WS, false], [WS, WS, true],
        ['group-g1', WS, false], ['group-g1', WS, true],
    ])('shows Explorer at narrow widths for %s / %s (already open: %s)', (scope, target, alreadyOpen) => {
        const openScopedFile = (path: string) => openUnifiedPanelTab(scope, {
            kind: 'file', ownerWorkspaceId: target, chatId: CHAT, resourceId: path, label: path,
        });
        openScopedFile('src/a.ts');
        const fileId = openScopedFile('src/b.ts');
        writeUnifiedTreeState(scope, { open: alreadyOpen, width: 220 });
        render(<UnifiedRightPanel workspaceId={scope} chatId={CHAT} dock={dockStub({ target, width: 300 })}
            hostTabs={[{ id: 'threads', label: 'Threads', content: <div /> }]} />);

        fireEvent.click(screen.getByTestId('unified-panel-open-menu'));
        fireEvent.click(screen.getByTestId('unified-panel-open-explorer'));
        expect(screen.getByTestId('unified-panel-tree').style.display).toBe('');
        expect(screen.getByTestId('mock-explorer')).toBeVisible();
        fireEvent.click(screen.getByTestId(`unified-panel-tab-${fileId}`));
        expect(screen.getByTestId('unified-panel-tree').style.display).toBe('none');
        expect(screen.getByTestId(`unified-panel-tab-${fileId}`)).toHaveAttribute('aria-selected', 'true');
    });

    it.each([
        ['repository', WS, WS],
        ['project member', 'group-g1', WS],
        ['project root', 'group-g1', 'group-g1'],
    ])('selects Git from Threads with existing documents for %s, new and already open', (_name, scope, target) => {
        for (const path of ['src/a.ts', 'src/b.ts']) {
            openUnifiedPanelTab(scope, { kind: 'file', ownerWorkspaceId: target, chatId: CHAT, resourceId: path, label: path });
        }
        render(<UnifiedRightPanel workspaceId={scope} chatId={CHAT} dock={dockStub({ target })}
            hostTabs={[{ id: 'threads', label: 'Threads', content: <div /> }]}
            appDispatch={vi.fn()} />);

        const openGit = () => {
            fireEvent.click(screen.getByTestId('unified-panel-open-menu'));
            fireEvent.click(screen.getByTestId('unified-panel-open-git'));
        };
        openGit();
        let gitTabs = readUnifiedPanelState(scope).workspaceTabs.filter(tab => tab.resourceId === 'coc-git');
        expect(gitTabs).toHaveLength(1);
        expect(screen.getByTestId(`unified-panel-tab-${gitTabs[0].id}`)).toHaveAttribute('aria-selected', 'true');
        fireEvent.click(screen.getByTestId('unified-panel-host-tab-threads'));
        openGit();
        gitTabs = readUnifiedPanelState(scope).workspaceTabs.filter(tab => tab.resourceId === 'coc-git');
        expect(gitTabs).toHaveLength(1);
        expect(screen.getByTestId(`unified-panel-tab-${gitTabs[0].id}`)).toHaveAttribute('aria-selected', 'true');
    });

    it.each([false, true])('keeps Threads in front when a document opens in the background (existing tab: %s)', existing => {
        if (existing) openFile('src/a.ts');
        renderPanel();
        act(() => {
            openUnifiedPanelTab(WS, {
                kind: 'file', ownerWorkspaceId: WS, chatId: CHAT, resourceId: 'src/background.ts', label: 'background.ts',
            }, { activate: false, reveal: false });
        });
        expect(hostShown('threads')).toBe(true);
    });

    it('shows a file opened from a chat link, even one already active', () => {
        renderPanel();
        let id = '';
        act(() => { id = openFile('src/b.ts'); });
        expect(hostShown('threads')).toBe(false);
        expect(screen.getByTestId(`unified-panel-tab-${id}`).getAttribute('aria-selected')).toBe('true');
        fireEvent.click(screen.getByTestId('unified-panel-host-tab-threads'));
        const selected = readUnifiedPanelState(WS).activeByScope[CHAT];
        act(() => { openFile('src/b.ts'); });
        expect(hostShown('threads')).toBe(false);
        expect(readUnifiedPanelState(WS).activeByScope[CHAT]).toBe(selected);
        expect(screen.getByTestId(`unified-panel-tab-${id}`)).toHaveAttribute('aria-selected', 'true');
    });

    it('shows an already selected artifact when its chat card is clicked again', () => {
        renderPanel();
        render(<UnifiedPanelHostProvider host={{ workspaceId: WS, chatId: CHAT }}>
            <TurnArtifactCards artifacts={[{ artifactId: 'plan-1', title: 'Plan', kind: 'markdown', revision: 1 }]}
                content="" workspaceId={WS} chatId={CHAT} />
        </UnifiedPanelHostProvider>);
        fireEvent.click(screen.getByTestId('artifact-card'));
        const [tab] = readUnifiedPanelState(WS).workspaceTabs.filter(item => item.browserUrl === 'coc://artifact/plan-1');
        expect(screen.getByTestId(`unified-panel-tab-${tab.id}`)).toHaveAttribute('aria-selected', 'true');
        fireEvent.click(screen.getByTestId('unified-panel-host-tab-threads'));
        const selected = readUnifiedPanelState(WS).activeByScope[CHAT];
        fireEvent.click(screen.getByTestId('artifact-card'));
        expect(readUnifiedPanelState(WS).activeByScope[CHAT]).toBe(selected);
        expect(readUnifiedPanelState(WS).workspaceTabs.filter(item => item.id === tab.id)).toHaveLength(1);
        expect(screen.getByTestId(`unified-panel-tab-${tab.id}`)).toHaveAttribute('aria-selected', 'true');
    });

    it.each([false, true])('shows a commit link from Threads (Git already selected: %s)', alreadySelected => {
        const target = chatCommitPanelTarget({ workspaceId: WS, chatId: CHAT }, WS)!;
        const hash = 'a'.repeat(40);
        openPanelGitCommit(vi.fn(), target, hash);
        const [git] = readUnifiedPanelState(WS).workspaceTabs;
        if (!alreadySelected) openFile('src/a.ts');
        renderPanel();
        const selected = readUnifiedPanelState(WS).activeByScope[CHAT];
        act(() => { openPanelGitCommit(vi.fn(), target, hash); });
        expect(readUnifiedPanelState(WS).activeByScope[CHAT]).toBe(git.id);
        if (alreadySelected) expect(readUnifiedPanelState(WS).activeByScope[CHAT]).toBe(selected);
        expect(readUnifiedPanelState(WS).workspaceTabs.filter(item => item.id === git.id)).toHaveLength(1);
        expect(screen.getByTestId(`unified-panel-tab-${git.id}`)).toHaveAttribute('aria-selected', 'true');
    });

    it('keeps the host tab across a chat switch and never touches the dock open bit', () => {
        openFile('src/a.ts', 'chat-2');
        localStorage.removeItem(workspaceDockOpenStorageKey(WS));
        const view = renderPanel(CHAT);
        expect(dockOpenBit()).toBeNull();
        view.setChat('chat-2');
        expect(screen.getByTestId('host-threads')).toBeTruthy();
        expect(dockOpenBit()).toBeNull();
    });

    it('falls back to Threads when the last resource tab closes', () => {
        renderPanel();
        let id = '';
        act(() => { id = openFile('src/c.ts'); });
        fireEvent.click(screen.getByTestId(`unified-panel-tab-close-${id}`));
        expect(screen.getByTestId('host-threads')).toBeTruthy();
    });

    it('hides the whole panel from the strip', () => {
        const { onHide } = renderPanel();
        fireEvent.click(screen.getByTestId('unified-panel-hide'));
        expect(onHide).toHaveBeenCalledTimes(1);
    });

    it('notifies reveal subscribers even when the dock is already open', () => {
        const seen = vi.fn();
        const off = subscribeWorkspaceDockReveal(WS, seen);
        openWorkspaceDock(WS);
        openWorkspaceDock(WS);
        off();
        openWorkspaceDock(WS);
        expect(seen).toHaveBeenCalledTimes(2);
    });
});
