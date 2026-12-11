/**
 * UnifiedRightPanel — `coc://` pages in web tabs: a web tab's address bar
 * shows To-do, Settings and Terminal in place of the page with the owner the
 * "+" menu uses, back/forward step across them, and the "+" menu opens or
 * focuses a web tab at an address. There are no dedicated tabs for them.
 *
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useState } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';

vi.mock('../../../src/react/repos/cloneRegistry', () => ({
    getCocClientForWorkspace: () => ({ canvases: { list: async () => [], create: async () => ({ id: 'c1', title: 'c' }) } }),
    lookupCloneBaseUrl: () => null,
    subscribeCloneBaseUrl: () => () => {},
}));
// The panel's ledger listener; a test fires a change through it.
let emitTodoChange: ((event: { workspaceId: string; processId: string; ledgerRevision: number }) => void) | null = null;
vi.mock('../../../src/react/features/repo-detail/unified-right-panel/sentinelTodoChats', async importOriginal => ({
    ...(await importOriginal<object>()),
    useSentinelTodoEvents: (_owner: unknown, onChange: typeof emitTodoChange) => { emitTodoChange = onChange; },
}));
vi.mock('../../../src/react/features/language-servers/languageServerClient',
    async () => await import('../language-servers/inertTransportMock'));
vi.mock('../../../src/react/features/terminal/TerminalView', () => ({
    TerminalView: ({ workspaceId }: { workspaceId: string }) => <div data-testid="mock-terminal">terminal:{workspaceId}</div>,
}));
vi.mock('../../../src/react/features/repo-detail/explorer/ExplorerPanel', () => ({
    ExplorerPanel: () => <div data-testid="mock-explorer" />,
}));
vi.mock('../../../src/react/features/repo-detail/explorer/explorerApi', () => ({
    explorerApi: {
        searchFiles: async () => ({ results: [] }),
        readBlob: async () => ({ content: '', encoding: 'utf-8', mimeType: 'text/plain' }),
        writeBlob: async () => ({ success: true }),
        readTrustedBlob: async () => ({ content: '', encoding: 'utf-8', mimeType: 'text/plain' }),
    },
}));
vi.mock('../../../src/react/shared/file-viewer/MonacoFileEditor', () => ({
    MonacoFileEditor: () => <div data-testid="mock-monaco" />,
    getMonacoLanguage: () => 'plaintext',
}));
// The To-do view's own selection is pinned in select-request-panel.test.tsx.
vi.mock('../../../src/react/features/notes/NotesView', () => ({
    NotesView: ({ workspaceId, initialNotePath }: { workspaceId: string; initialNotePath?: string | null }) => (
        <div data-testid="mock-notes" data-path={initialNotePath ?? ''}>notes:{workspaceId}</div>
    ),
}));
vi.mock('../../../src/react/features/repo-detail/unified-right-panel/UnifiedGitTab', () => ({
    UnifiedGitTab: ({ reloadNonce = 0 }: { reloadNonce?: number }) => <div data-testid="mock-git" data-reload={reloadNonce} />,
}));
vi.mock('../../../src/react/features/repo-detail/unified-right-panel/UnifiedCanvasTab', () => ({
    UnifiedCanvasTab: ({ canvasId, chatId, workspaceId }: { canvasId: string; chatId: string; workspaceId: string }) => (
        <div data-testid="mock-canvas" data-chat={chatId} data-owner={workspaceId}>{canvasId}</div>
    ),
}));
vi.mock('../../../src/react/features/repo-detail/unified-right-panel/UnifiedTodoTab', () => ({
    UnifiedTodoTab: ({ owner, selectItemRequest, onSelectionChange, reloadNonce = 0 }: {
        owner: { ownerWorkspaceId: string };
        selectItemRequest?: { id: string; nonce: number } | null;
        onSelectionChange?: (id: string | null) => void;
        reloadNonce?: number;
    }) => (
        <div data-testid="mock-todo" data-owner={owner.ownerWorkspaceId} data-reload={reloadNonce} data-request={selectItemRequest ? `${selectItemRequest.id}:${selectItemRequest.nonce}` : ''}>
            <button type="button" onClick={() => onSelectionChange?.(selectItemRequest?.id ?? null)}>apply</button>
            <button type="button" onClick={() => onSelectionChange?.(null)}>clear</button>
        </div>
    ),
}));

vi.mock('../../../src/react/features/chat/RalphWorkflowPaneContainer', () => ({
    RalphWorkflowPaneContainer: ({ sessionId, selectedProcessId }: { sessionId: string; selectedProcessId?: string | null }) => (
        <div data-testid="mock-ralph" data-session={sessionId} data-selected={selectedProcessId ?? ''} />
    ),
}));

import { UnifiedRightPanel } from '../../../src/react/features/repo-detail/unified-right-panel/UnifiedRightPanel';
import { clearGitAddressData, setGitAddressData } from '../../../src/react/features/repo-detail/unified-right-panel/gitAddressSuggestions';
import { WorkspaceSettingsProvider } from '../../../src/react/features/repo-settings/WorkspaceSettingsHost';
import { _resetRuntimeConfig } from '../../../src/react/utils/config';
import { clearUnifiedPanelState, readUnifiedPanelState, writeUnifiedPanelState } from '../../../src/react/features/repo-detail/unified-right-panel/unifiedPanelStore';
import { EMPTY_UNIFIED_PANEL, openTab, unifiedTabId } from '../../../src/react/features/repo-detail/unified-right-panel/unifiedPanelTabsModel';
import { browserOpenInput, gitPageInput, ralphPageInput } from '../../../src/react/features/repo-detail/unified-right-panel/unifiedBrowserTabs';
import { openPanelWorkspaceResource } from '../../../src/react/features/repo-detail/unified-right-panel/unifiedPanelWorkspaceResources';
import { clearUnifiedTreeState } from '../../../src/react/features/repo-detail/unified-right-panel/unifiedPanelTree';
import { clearSentinelTodoChats, publishSentinelTodoChat } from '../../../src/react/features/repo-detail/unified-right-panel/sentinelTodoChats';
import type { WorkspaceDockController } from '../../../src/react/features/repo-detail/useWorkspaceDock';
import {
    clearSentinelTodoExcursion, startSentinelTodoExcursion, visitSentinelTodoExcursionChat,
} from '../../../src/react/features/repo-detail/unified-right-panel/sentinelTodoExcursion';

const WS = 'ws-1';

function dockStub(overrides: Partial<WorkspaceDockController> = {}): WorkspaceDockController {
    return {
        isOpen: true, toggleOpen: vi.fn(), mode: 'explorer', selectMode: vi.fn(), target: WS, setTarget: vi.fn(),
        targets: [], width: 420, maxWidth: 900, isDragging: false, handleMouseDown: vi.fn(), handleTouchStart: vi.fn(),
        ...overrides,
    };
}

function renderPanel({ workspaceId = WS, chatId = 'chat-1', dock = dockStub(), repoGroup }: {
    workspaceId?: string; chatId?: string | null; dock?: WorkspaceDockController;
    repoGroup?: Parameters<typeof UnifiedRightPanel>[0]['repoGroup'];
} = {}) {
    return render(
        <WorkspaceSettingsProvider ownerKey={workspaceId} renderPage={() => <div data-testid="settings-page" />}>
            <UnifiedRightPanel workspaceId={workspaceId} chatId={chatId} dock={dock} repoGroup={repoGroup} />
        </WorkspaceSettingsProvider>,
    );
}

function seed(workspaceId: string, ...inputs: Parameters<typeof openTab>[1][]) {
    writeUnifiedPanelState(workspaceId, inputs.reduce(openTab, EMPTY_UNIFIED_PANEL));
}

const address = () => screen.getByTestId('browser-address') as HTMLInputElement;
function typeAddress(value: string) {
    act(() => {
        fireEvent.change(address(), { target: { value } });
        fireEvent.keyDown(address(), { key: 'Enter' });
    });
}
const tabsOf = (workspaceId: string) => {
    const state = readUnifiedPanelState(workspaceId);
    return [...state.workspaceTabs, ...Object.values(state.chatTabs).flat()];
};
const browserTabs = (workspaceId = WS) => tabsOf(workspaceId).filter(tab => tab.kind === 'browser');
const cocPage = () => screen.queryByTestId('browser-coc-page');
const click = (testId: string) => act(() => { fireEvent.click(screen.getByTestId(testId)); });
const webTab = (owner = WS, url?: string) => browserOpenInput({ ownerWorkspaceId: owner, chatId: 'chat-1' }, url);

beforeEach(() => {
    localStorage.clear();
    clearUnifiedPanelState();
    clearUnifiedTreeState();
    // jsdom has no layout; the panel's visibility checks read offsetParent.
    vi.spyOn(HTMLElement.prototype, 'offsetParent', 'get').mockImplementation(function (this: HTMLElement) { return this.parentElement; });
});

afterEach(() => {
    cleanup();
    clearUnifiedPanelState();
    clearUnifiedTreeState();
    clearSentinelTodoChats();
    clearSentinelTodoExcursion();
    emitTodoChange = null;
    _resetRuntimeConfig();
    vi.restoreAllMocks();
});

describe('UnifiedRightPanel coc:// pages in web tabs', () => {
    it('shows coc://settings in place of the page, in the same tab, with the web toolbar', () => {
        seed(WS, webTab());
        renderPanel();
        typeAddress('COC://Settings/');
        expect(cocPage()).toContainElement(screen.getByTestId('settings-page'));
        expect(address().value).toBe('coc://settings');
        expect(screen.getByTestId('browser-toolbar')).toContainElement(address());
        expect(browserTabs()).toEqual([expect.objectContaining({ browserUrl: 'coc://settings', label: 'Settings' })]);
        expect(tabsOf(WS)).toHaveLength(1);
    });

    it('steps back to the web page and forward to the coc:// page', () => {
        seed(WS, webTab());
        renderPanel();
        typeAddress('coc://terminal');
        typeAddress('coc://settings');
        expect(cocPage()).toContainElement(screen.getByTestId('settings-page'));
        click('browser-back');
        expect(screen.getByTestId('mock-terminal')).toBeTruthy();
        expect(address().value).toBe('coc://terminal');
        click('browser-back');
        expect(cocPage()).toBeNull();
        expect(browserTabs()[0]).toMatchObject({ label: 'New Tab' });
        expect(browserTabs()[0].browserUrl).toBeUndefined();
        expect((screen.getByTestId('browser-back') as HTMLButtonElement).disabled).toBe(true);
        click('browser-forward');
        expect(screen.getByTestId('mock-terminal')).toBeTruthy();
        click('browser-forward');
        expect(address().value).toBe('coc://settings');
        expect((screen.getByTestId('browser-forward') as HTMLButtonElement).disabled).toBe(true);
    });

    it('a web address from a coc:// page leaves it and drops forward steps', () => {
        seed(WS, webTab());
        renderPanel();
        typeAddress('coc://terminal');
        typeAddress('example.com');
        expect(cocPage()).toBeNull();
        expect(browserTabs()[0]).toMatchObject({ browserUrl: 'https://example.com/' });
        click('browser-back');
        expect(screen.getByTestId('mock-terminal')).toBeTruthy();
        click('browser-forward');
        expect(cocPage()).toBeNull();
        expect(address().value).toBe('https://example.com/');
    });

    it('routes Terminal to the web tab owner and Settings to the panel scope in a repo group', () => {
        const group = 'group-g';
        const member = 'ws-member';
        seed(group, webTab(member));
        renderPanel({ workspaceId: group, dock: dockStub({
            target: member, targets: [{ workspaceId: group, label: 'group' }, { workspaceId: member, label: 'api' }],
        }) });
        typeAddress('coc://terminal');
        expect(screen.getByTestId('mock-terminal').textContent).toBe(`terminal:${member}`);
        typeAddress('coc://settings');
        expect(cocPage()).toContainElement(screen.getByTestId('settings-page'));
    });

    it('shows a note deep address and follows it inside the Notes page', () => {
        seed(WS, webTab());
        renderPanel();
        typeAddress('coc://notes/Plans/Release.md');
        expect(screen.getByTestId('mock-notes').getAttribute('data-path')).toBe('Plans/Release.md');
        expect(address().value).toBe('coc://notes/Plans/Release.md');
        expect(browserTabs()[0]).toMatchObject({ browserUrl: 'coc://notes/Plans/Release.md', label: 'Notes' });
        typeAddress('coc://notes/Notes/One.md');
        expect(address().value).toBe('coc://notes/Notes/One.md');
        expect(screen.getByTestId('mock-notes').getAttribute('data-path')).toBe('Notes/One.md');
        expect(browserTabs()).toHaveLength(1);
        click('browser-back');
        expect(cocPage()).toBeNull();
        expect(browserTabs()[0].browserUrl).toBeUndefined();
    });

    // Regression: opening a commit while the Git page already showed the
    // branch range left `coc://git/branch-range` in the address bar.
    it('follows a coc://git address changed from outside the page', () => {
        seed(WS, gitPageInput({ ownerWorkspaceId: WS, chatId: 'chat-1' }, { view: { type: 'branch-range' } }));
        renderPanel();
        expect(screen.getByTestId('mock-git')).toBeTruthy();
        expect(address().value).toBe('coc://git/branch-range');
        act(() => { openPanelWorkspaceResource('git', { workspaceId: WS, routingRef: null, chatId: null }, { view: { type: 'commit', hash: 'abc1234' } }); });
        expect(address().value).toBe('coc://git/abc1234');
        expect(screen.getByTestId('mock-git')).toBeTruthy();
        expect(browserTabs()).toHaveLength(1);
    });

    it('suggests views and commits on focus and opens a picked commit', () => {
        seed(WS, gitPageInput({ ownerWorkspaceId: WS, chatId: 'chat-1' }, { view: { type: 'branch-range' } }));
        const published = {
            commits: [{ hash: 'abc1234abc', shortHash: 'abc1234', subject: 'Fix login redirect' }],
            branchRange: { commitCount: 1, baseRef: 'origin/main' },
        };
        setGitAddressData(WS, published);
        try {
            renderPanel();
            act(() => { address().focus(); });
            expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual([
                'Branch changes1 commit vs origin/main', 'Uncommitted changesStaged, unstaged and untracked', 'Fix login redirectabc1234',
            ]);
            act(() => { fireEvent.change(address(), { target: { value: 'login' } }); });
            expect(screen.getAllByRole('option')).toHaveLength(1);
            act(() => { fireEvent.click(screen.getByText('Fix login redirect')); });
            expect(address().value).toBe('coc://git/abc1234abc');
            expect(browserTabs()[0].browserUrl).toBe('coc://git/abc1234abc');
        } finally {
            clearGitAddressData(WS, published);
        }
    });

    it('shows a group member by name, accepts a typed name, and suggests the other repos', () => {
        const GROUP = 'group-1';
        const groupMembers = [
            { workspaceId: 'member-a', name: 'shortcuts', rootPath: 'repos/shortcuts', stale: false },
            { workspaceId: 'member-b', name: 'tiptap-kit', rootPath: 'repos/tiptap-kit', stale: false },
        ];
        seed(GROUP, gitPageInput({ ownerWorkspaceId: GROUP, chatId: null }, { gitMemberId: 'member-a', view: { type: 'branch-range' } }));
        renderPanel({ workspaceId: GROUP, chatId: null, repoGroup: { id: GROUP, name: 'Group', liveRepoCount: 2, members: groupMembers } });
        expect(address().value).toBe('coc://git/member/shortcuts/branch-range');
        act(() => { address().focus(); });
        expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual(['tiptap-kitrepos/tiptap-kit']);
        typeAddress('coc://git/member/TIPTAP-KIT/working-changes');
        expect(browserTabs(GROUP)[0].browserUrl).toBe('coc://git/member/member-b/working-changes');
        expect(address().value).toBe('coc://git/member/tiptap-kit/working-changes');
    });

    // Regression: Reload on the Git page reached no view, so working changes never re-read.
    it('reloads the Git page in place from the toolbar button and Ctrl+R', () => {
        seed(WS, gitPageInput({ ownerWorkspaceId: WS, chatId: 'chat-1' }, { view: { type: 'working-tree-all' } }));
        renderPanel();
        const page = screen.getByTestId('mock-git');
        expect(page.getAttribute('data-reload')).toBe('0');
        click('browser-reload');
        expect(page.getAttribute('data-reload')).toBe('1');
        fireEvent.keyDown(address(), { key: 'r', ctrlKey: true, metaKey: true });
        expect(screen.getByTestId('mock-git')).toBe(page);
        expect(page.getAttribute('data-reload')).toBe('2');
        expect(address().value).toBe('coc://git/working-changes');
    });

    it('steps back and forward through Git commits and files without remounting the page', () => {
        const openGit = (view: Parameters<typeof openPanelWorkspaceResource>[2]['view']) => act(() => {
            openPanelWorkspaceResource('git', { workspaceId: WS, routingRef: null, chatId: null }, { view });
        });
        seed(WS, gitPageInput({ ownerWorkspaceId: WS, chatId: 'chat-1' }, { view: { type: 'commit', hash: 'aaa1111' } }));
        renderPanel();
        const page = screen.getByTestId('mock-git');
        openGit({ type: 'commit', hash: 'bbb2222' });
        openGit({ type: 'commit-file', hash: 'bbb2222', filePath: 'src/a.ts' });
        // Re-opening the address already shown adds no step.
        openGit({ type: 'commit-file', hash: 'bbb2222', filePath: 'src/a.ts' });
        expect(address().value).toBe('coc://git/bbb2222/src%2Fa.ts');
        click('browser-back');
        expect(address().value).toBe('coc://git/bbb2222');
        expect(browserTabs()[0].browserUrl).toBe('coc://git/bbb2222');
        click('browser-back');
        expect(address().value).toBe('coc://git/aaa1111');
        expect(browserTabs()[0].browserUrl).toBe('coc://git/aaa1111');
        expect((screen.getByTestId('browser-back') as HTMLButtonElement).disabled).toBe(true);
        click('browser-forward');
        click('browser-forward');
        expect(address().value).toBe('coc://git/bbb2222/src%2Fa.ts');
        expect(browserTabs()[0].browserUrl).toBe('coc://git/bbb2222/src%2Fa.ts');
        expect(screen.getByTestId('mock-git')).toBe(page);
        expect(browserTabs()).toHaveLength(1);
    });

    it('shows coc://canvas/<id> in the web tab and steps between canvases', () => {
        seed(WS, webTab());
        renderPanel();
        typeAddress('coc://canvas/plan-1');
        expect(screen.getByTestId('mock-canvas').textContent).toBe('plan-1');
        expect(screen.getByTestId('mock-canvas').getAttribute('data-chat')).toBe('chat-1');
        expect(address().value).toBe('coc://canvas/plan-1');
        expect(browserTabs()[0]).toMatchObject({ browserUrl: 'coc://canvas/plan-1', label: 'Canvas' });
        typeAddress('coc://canvas/other-2');
        expect(screen.getByTestId('mock-canvas').textContent).toBe('other-2');
        click('browser-back');
        expect(address().value).toBe('coc://canvas/plan-1');
        expect(screen.getByTestId('mock-canvas').textContent).toBe('plan-1');
    });

    // Regression: a typed canvas:// link was rejected as an unsupported web URL.
    it('opens a typed canvas://<id> as the coc://canvas page and never as a web page', () => {
        const id = 'compact-git-review-toolbar-interactive-poc-e06be1';
        seed(WS, webTab());
        renderPanel();
        typeAddress(`canvas://${id}`);
        expect(screen.queryByTestId('browser-address-error')).toBeNull();
        expect(screen.getByTestId('mock-canvas').textContent).toBe(id);
        expect(screen.getByTestId('mock-canvas').getAttribute('data-chat')).toBe('chat-1');
        expect(screen.getByTestId('mock-canvas').getAttribute('data-owner')).toBe(WS);
        expect(address().value).toBe(`coc://canvas/${id}`);
        expect(browserTabs()).toHaveLength(1);
        expect(browserTabs()[0]).toMatchObject({ browserUrl: `coc://canvas/${id}`, label: 'Canvas' });
        // The same canvas again replaces its entry instead of stacking a step.
        typeAddress(`coc://canvas/${id}`);
        typeAddress('canvas://other-2');
        click('browser-back');
        expect(screen.getByTestId('mock-canvas').textContent).toBe(id);
        click('browser-back');
        expect(cocPage()).toBeNull();
    });

    it('keeps a typed canvas:// page with the web tab owner in a repo group', () => {
        const group = 'group-g';
        const member = 'ws-member';
        seed(group, webTab(member));
        renderPanel({ workspaceId: group, dock: dockStub({
            target: group, targets: [{ workspaceId: group, label: 'group' }, { workspaceId: member, label: 'api' }],
        }) });
        typeAddress('canvas://plan-1');
        expect(screen.getByTestId('mock-canvas').getAttribute('data-owner')).toBe(member);
        expect(screen.getByTestId('mock-canvas').getAttribute('data-chat')).toBe('chat-1');
    });

    it.each([
        ['canvas://bad id', 'Not a valid canvas:// address'],
        ['canvas://plan-1', 'Open a chat to view a canvas'],
    ])('rejects %j inline without leaving the page', (text, message) => {
        seed(WS, webTab());
        renderPanel({ chatId: text === 'canvas://plan-1' ? null : 'chat-1' });
        typeAddress(text);
        expect(screen.getByTestId('browser-address-error').textContent).toBe(message);
        expect(cocPage()).toBeNull();
        expect(browserTabs()[0].browserUrl).toBeUndefined();
    });

    it('refuses coc://canvas without a chat', () => {
        seed(WS, webTab());
        renderPanel({ chatId: null });
        typeAddress('coc://canvas/plan-1');
        expect(screen.getByTestId('browser-address-error').textContent).toBe('Open a chat to view a canvas');
        expect(cocPage()).toBeNull();
        expect(browserTabs()[0].browserUrl).toBeUndefined();
    });

    it('refuses coc://todo without a Sentinel chat and stays on the page', () => {
        seed(WS, webTab());
        renderPanel();
        typeAddress('coc://todo');
        expect(screen.getByTestId('browser-address-error').textContent).toBe('To-do is only available in a Sentinel chat');
        expect(cocPage()).toBeNull();
        typeAddress('coc://calendar');
        expect(screen.getByTestId('browser-address-error').textContent).toBe('Not supported yet');
        expect(browserTabs()[0].browserUrl).toBeUndefined();
    });

    it('shows the Sentinel To-do, selects the addressed item and follows the selection', () => {
        publishSentinelTodoChat(WS, 'chat-1', { ownerWorkspaceId: WS, processId: 'chat-1', title: 'Sentinel' });
        seed(WS, webTab());
        renderPanel();
        typeAddress('coc://todo/item-7');
        const todo = screen.getByTestId('mock-todo');
        expect(todo.dataset.owner).toBe(WS);
        const [id, nonce] = todo.dataset.request!.split(':');
        expect(id).toBe('item-7');
        act(() => { fireEvent.click(screen.getByText('apply')); });
        expect(address().value).toBe('coc://todo/item-7');
        act(() => { fireEvent.click(screen.getByText('clear')); });
        expect(address().value).toBe('coc://todo');
        expect(browserTabs()[0].browserUrl).toBe('coc://todo');

        // The same page again is a new request, not a new history step.
        typeAddress('coc://todo/item-7');
        expect(screen.getByTestId('mock-todo').dataset.request).not.toBe(`item-7:${nonce}`);
        click('browser-back');
        expect(cocPage()).toBeNull();
    });

    it('Ctrl/Cmd+L on a coc:// page focuses and selects the address', () => {
        seed(WS, webTab());
        renderPanel();
        typeAddress('coc://settings');
        const page = screen.getByTestId('settings-page');
        const event = new KeyboardEvent('keydown', { key: 'l', ctrlKey: true, metaKey: true, bubbles: true, cancelable: true });
        act(() => { page.dispatchEvent(event); });
        expect(event.defaultPrevented).toBe(true);
        expect(document.activeElement).toBe(address());
        expect(address().selectionEnd).toBe('coc://settings'.length);
    });

    it('reloads Settings and To-do from the toolbar without a new history step', () => {
        let mounts = 0;
        function SettingsPage() {
            const [mount] = useState(() => ++mounts);
            return <div data-testid="settings-page">{mount}</div>;
        }
        publishSentinelTodoChat(WS, 'chat-1', { ownerWorkspaceId: WS, processId: 'sentinel-1', title: 'Sentinel' });
        seed(WS, webTab());
        render(
            <WorkspaceSettingsProvider ownerKey={WS} renderPage={() => <SettingsPage />}>
                <UnifiedRightPanel workspaceId={WS} chatId="chat-1" dock={dockStub()} />
            </WorkspaceSettingsProvider>,
        );
        typeAddress('coc://settings');
        expect(screen.getByTestId('settings-page').textContent).toBe('1');
        click('browser-reload');
        expect(screen.getByTestId('settings-page').textContent).toBe('2');
        expect(browserTabs()).toHaveLength(1);
        expect(address().value).toBe('coc://settings');

        typeAddress('coc://todo');
        expect(screen.getByTestId('mock-todo').dataset.reload).toBe('1');
        click('browser-reload');
        expect(screen.getByTestId('mock-todo').dataset.reload).toBe('2');
        expect(address().value).toBe('coc://todo');
        expect(browserTabs().filter(tab => tab.browserUrl === 'coc://todo')).toHaveLength(1);
    });

    it('shows the shared Settings form in whichever tab is active', () => {
        const first = webTab(WS, 'coc://settings');
        seed(WS, first, webTab());
        renderPanel();
        typeAddress('coc://settings');
        const activeView = () => document.querySelector('[data-testid^="unified-panel-view-"][data-active="true"]')!;
        expect(activeView().querySelector('[data-testid="browser-coc-page"]')).toContainElement(screen.getByTestId('settings-page'));
        click(`unified-panel-tab-${unifiedTabId(first)}`);
        expect(activeView().querySelector('[data-testid="browser-coc-page"]')).toContainElement(screen.getByTestId('settings-page'));
        expect(screen.getAllByTestId('settings-page')).toHaveLength(1);
    });

    it('opens a tab restored at a coc:// address on that page', () => {
        seed(WS, webTab(WS, 'coc://terminal'));
        renderPanel();
        expect(screen.getByTestId('mock-terminal').textContent).toBe(`terminal:${WS}`);
        expect(address().value).toBe('coc://terminal');
    });

    it('shows a restored To-do page once its Sentinel chat is known', () => {
        seed(WS, webTab(WS, 'coc://todo'));
        renderPanel();
        expect(screen.getByTestId('browser-address-error').textContent).toBe('To-do is only available in a Sentinel chat');
        act(() => { publishSentinelTodoChat(WS, 'chat-1', { ownerWorkspaceId: WS, processId: 'sentinel-1', title: 'Sentinel' }); });
        expect(screen.getByTestId('mock-todo').dataset.owner).toBe(WS);
        expect(screen.queryByTestId('browser-address-error')).toBeNull();
        expect(address().value).toBe('coc://todo');
    });

    it('opens a new web tab at an address typed in the "+" menu', async () => {
        renderPanel();
        await act(async () => { fireEvent.click(screen.getByTestId('unified-panel-open-menu')); });
        await act(async () => { fireEvent.change(screen.getByTestId('unified-panel-open-menu-search'), { target: { value: 'coc://terminal' } }); });
        await act(async () => { fireEvent.click(screen.getByTestId('unified-panel-open-menu-coc')); });
        expect(browserTabs()).toEqual([expect.objectContaining({ browserUrl: 'coc://terminal', label: 'Terminal' })]);
        expect(screen.getByTestId('mock-terminal')).toBeTruthy();
        expect(screen.queryByTestId('unified-panel-open-menu-search')).toBeNull();
    });

    // Regression: a typed coc://git address opened a plain web tab, so the Git
    // detail (which follows only the workspace's Git page) showed no commit.
    it('opens a coc://git address typed in the "+" menu on the workspace Git page', async () => {
        const gitTabId = unifiedTabId(gitPageInput({ ownerWorkspaceId: WS, ownerRoutingRef: null, chatId: null }));
        const typeInMenu = async (value: string) => {
            await act(async () => { fireEvent.click(screen.getByTestId('unified-panel-open-menu')); });
            await act(async () => { fireEvent.change(screen.getByTestId('unified-panel-open-menu-search'), { target: { value } }); });
            await act(async () => { fireEvent.click(screen.getByTestId('unified-panel-open-menu-coc')); });
        };
        renderPanel();
        await typeInMenu('coc://git/abc1234/src%2Fa.ts');
        expect(browserTabs()).toEqual([expect.objectContaining({ id: gitTabId, browserUrl: 'coc://git/abc1234/src%2Fa.ts' })]);
        expect(screen.queryByTestId('unified-panel-open-menu-search')).toBeNull();

        // A second address moves the same page instead of stacking a tab.
        await typeInMenu('coc://git/def5678');
        expect(browserTabs()).toEqual([expect.objectContaining({ id: gitTabId, browserUrl: 'coc://git/def5678' })]);
    });

    it('opens a canvas:// address typed in the "+" menu as the chat\'s canvas page', async () => {
        renderPanel();
        await act(async () => { fireEvent.click(screen.getByTestId('unified-panel-open-menu')); });
        await act(async () => { fireEvent.change(screen.getByTestId('unified-panel-open-menu-search'), { target: { value: 'canvas://plan-1' } }); });
        await act(async () => { fireEvent.click(screen.getByTestId('unified-panel-open-menu-coc')); });
        expect(browserTabs()).toEqual([expect.objectContaining({ browserUrl: 'coc://canvas/plan-1' })]);
        expect(screen.getByTestId('mock-canvas').textContent).toBe('plan-1');
    });

    it('keeps the menu open with an inline error for an unavailable address', async () => {
        renderPanel();
        await act(async () => { fireEvent.click(screen.getByTestId('unified-panel-open-menu')); });
        await act(async () => { fireEvent.change(screen.getByTestId('unified-panel-open-menu-search'), { target: { value: 'coc://todo' } }); });
        await act(async () => { fireEvent.click(screen.getByTestId('unified-panel-open-menu-coc')); });
        expect(screen.getByTestId('unified-panel-open-menu-coc-error').textContent).toBe('To-do is only available in a Sentinel chat');
        expect(browserTabs()).toHaveLength(0);
    });
});

describe('UnifiedRightPanel Terminal, Settings and To-do entry points', () => {
    const openFromMenu = (action: string) => {
        click('unified-panel-open-menu');
        click(`unified-panel-open-${action}`);
    };
    const activeTab = () => readUnifiedPanelState(WS).activeByScope['chat-1'];

    it.each([['terminal', 'coc://terminal', 'mock-terminal'], ['settings', 'coc://settings', 'settings-page']])(
        'opens %s as a web tab at its coc:// page and focuses that tab on the next open', (action, url, view) => {
            seed(WS, webTab(WS, 'https://example.com/'));
            renderPanel();
            openFromMenu(action);
            const [page] = browserTabs().filter(tab => tab.browserUrl === url);
            expect(page).toMatchObject({ ownerWorkspaceId: WS });
            expect(activeTab()).toBe(page.id);
            expect(cocPage()).toContainElement(screen.getByTestId(view));

            click(`unified-panel-tab-${browserTabs()[0].id}`);
            openFromMenu(action);
            expect(browserTabs().filter(tab => tab.browserUrl === url)).toHaveLength(1);
            expect(activeTab()).toBe(page.id);
        });

    it('opens and focuses the chat\'s To-do page from the menu', () => {
        publishSentinelTodoChat(WS, 'chat-1', { ownerWorkspaceId: WS, processId: 'sentinel-1', title: 'Sentinel' });
        renderPanel();
        openFromMenu('todo');
        openFromMenu('todo');
        expect(browserTabs()).toEqual([expect.objectContaining({ browserUrl: 'coc://todo', browserChatId: 'chat-1' })]);
        expect(screen.getByTestId('mock-todo').dataset.owner).toBe(WS);
    });

    it('opens the To-do page on the first ledger write when the chat shows no tab', () => {
        publishSentinelTodoChat(WS, 'chat-1', { ownerWorkspaceId: WS, processId: 'sentinel-1', title: 'Sentinel' });
        renderPanel();
        act(() => emitTodoChange!({ workspaceId: WS, processId: 'sentinel-1', ledgerRevision: 1 }));
        expect(browserTabs()).toEqual([expect.objectContaining({ browserUrl: 'coc://todo', browserChatId: 'chat-1' })]);
        expect(screen.getByTestId('mock-todo')).toBeTruthy();
        act(() => emitTodoChange!({ workspaceId: WS, processId: 'sentinel-1', ledgerRevision: 1 }));
        expect(browserTabs()).toHaveLength(1);
    });

    it('shows the origin Sentinel\'s ledger in the pinned To-do of a visited chat', () => {
        const origin = { scopeWorkspaceId: WS, chatId: 'chat-s', title: 'Release', href: '#repos/ws-1/chats/chat-s' };
        act(() => {
            startSentinelTodoExcursion({ ...origin, owner: { ownerWorkspaceId: 'origin-ws', processId: 'sentinel-9' }, linkKey: 'i1|ref:x' });
            visitSentinelTodoExcursionChat({ scopeWorkspaceId: WS, chatId: 'chat-1', title: 'Child', href: '#repos/ws-1/chats/chat-1' });
        });
        renderPanel();
        // The visited chat is not a Sentinel chat; the pinned page still resolves.
        expect(screen.getByTestId('mock-todo').dataset.owner).toBe('origin-ws');
        expect(address().value).toBe('coc://todo');
        expect(screen.getByText('To-do · Release')).toBeTruthy();
        // The pinned tab is layered on read, never stored.
        expect(browserTabs()).toHaveLength(0);
    });
});

describe('UnifiedRightPanel — coc://ralph follows the main pane chat', () => {
    it('hands the selected chat to the Ralph page so it can highlight that iteration', () => {
        seed(WS, ralphPageInput({ ownerWorkspaceId: WS, chatId: null }, 'ralph-1'));
        const view = renderPanel({ chatId: 'proc-2' });
        expect(screen.getByTestId('mock-ralph').dataset.selected).toBe('proc-2');
        // The tab is workspace-global: it stays and follows a new main-pane chat.
        view.rerender(
            <WorkspaceSettingsProvider ownerKey={WS} renderPage={() => <div data-testid="settings-page" />}>
                <UnifiedRightPanel workspaceId={WS} chatId="proc-1" dock={dockStub()} />
            </WorkspaceSettingsProvider>,
        );
        expect(screen.getByTestId('mock-ralph').dataset.selected).toBe('proc-1');
    });
});
