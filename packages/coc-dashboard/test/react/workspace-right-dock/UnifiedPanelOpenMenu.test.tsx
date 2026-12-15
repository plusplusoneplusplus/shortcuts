/**
 * UnifiedPanelOpenMenu — the unified panel's searchable "+" menu (AC-03).
 *
 * The cases here pin what the component owns on top of the pure model: search
 * that costs nothing until a key is pressed, a stale response that can never
 * open a file from the repo the user just left, keyboard-only operation, and a
 * visible state for every failure (search error with retry, unavailable repo,
 * failed canvas creation).
 *
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const searchFiles = vi.fn();
const listCanvases = vi.fn();
const createCanvas = vi.fn();
const listExtensions = vi.fn();
const openExtension = vi.fn();
const gitInfo = vi.fn();
const resolveRoute = vi.fn();
const clientFor = vi.fn();

vi.mock('../../../src/react/features/repo-detail/explorer/explorerApi', () => ({
    explorerApi: {
        searchFiles: (...args: unknown[]) => searchFiles(...args),
    },
}));
vi.mock('../../../src/react/repos/cloneRegistry', async () => {
    const { recordsClient } = await import('../../helpers/canvas-rpc');
    return {
    subscribeCloneBaseUrl: () => () => {},
    lookupCloneBaseUrl: () => null,
    resolveCloneRoute: (...args: unknown[]) => resolveRoute(...args),
    getCocClientForWorkspace: (...args: unknown[]) => {
        clientFor(...args);
        // Records go over FileService (ListFiles / CreateFile on the chat's artifacts root).
        // Extensions are listed over ExtensionService and opened with RunCanvas open_extension.
        return recordsClient({
            listFiles: (req: unknown) => listCanvases(req),
            createFile: (req: unknown) => createCanvas(req),
            runCanvas: (req: unknown) => openExtension(req),
        }, {
            workspaces: { gitInfo: (...args: unknown[]) => gitInfo(...args) },
        }, {
            'ExtensionService/ListExtensions': async (req: unknown) => ({ extensions: await listExtensions(req) }),
        });
    },
    };
});

import { UnifiedPanelOpenMenu, anchoredOpenMenuPosition } from '../../../src/react/features/repo-detail/unified-right-panel/UnifiedPanelOpenMenu';
import {
    chatChangesSourceId,
    clearUnifiedChatChanges,
    publishUnifiedChatChanges,
} from '../../../src/react/features/repo-detail/unified-right-panel/unifiedChatChanges';
import { clearUnifiedDiffSources, getUnifiedDiffSource } from '../../../src/react/features/repo-detail/unified-right-panel/unifiedDiffSources';
import type { WhisperDiffOpenContext } from '../../../src/react/features/chat/conversation/tool-calls/WhisperCollapsedGroup';

const WS = 'ws-1';

function renderMenu(props: Partial<React.ComponentProps<typeof UnifiedPanelOpenMenu>> = {}) {
    const handlers = {
        onOpenResource: props.onOpenResource ?? vi.fn(),
        onOpenWorkspaceResource: props.onOpenWorkspaceResource ?? vi.fn(),
        onOpenCocAddress: props.onOpenCocAddress ?? vi.fn(),
        onClose: props.onClose ?? vi.fn(),
    };
    const view = render(
        <UnifiedPanelOpenMenu
            workspaceId={WS}
            chatId={props.chatId === undefined ? 'chat-1' : props.chatId}
            target={props.target ?? WS}
            targetRoutingRef={props.targetRoutingRef}
            targets={props.targets}
            settingsAvailable={props.settingsAvailable}
            gitAvailable={props.gitAvailable}
            anchor={props.anchor}
            {...handlers}
        />,
    );
    return { ...view, ...handlers };
}

/** Type into the search box and let the debounce fire. */
async function search(query: string) {
    fireEvent.change(screen.getByTestId('unified-panel-open-menu-search'), { target: { value: query } });
    await vi.advanceTimersByTimeAsync(60);
}

beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    searchFiles.mockReset().mockResolvedValue({ results: [] });
    listCanvases.mockReset().mockResolvedValue([]);
    createCanvas.mockReset();
    listExtensions.mockReset().mockResolvedValue([]);
    openExtension.mockReset();
    gitInfo.mockReset().mockResolvedValue({ remoteUrl: 'https://github.com/example/repo.git' });
    resolveRoute.mockReset().mockReturnValue({ kind: 'local' });
    clientFor.mockReset();
    clearUnifiedChatChanges();
    clearUnifiedDiffSources();
    delete (window as { cocDesktop?: unknown }).cocDesktop;
});

afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    delete (window as { cocDesktop?: unknown }).cocDesktop;
});

describe('opening costs nothing', () => {
    it('issues no file search until something is typed', async () => {
        renderMenu();
        await vi.advanceTimersByTimeAsync(200);
        expect(searchFiles).not.toHaveBeenCalled();
        // The actions are still there to be used without a query.
        expect(screen.getByTestId('unified-panel-open-terminal')).toBeTruthy();
    });

    it('debounces typing into a single request', async () => {
        renderMenu();
        const input = screen.getByTestId('unified-panel-open-menu-search');
        fireEvent.change(input, { target: { value: 'a' } });
        fireEvent.change(input, { target: { value: 'ap' } });
        fireEvent.change(input, { target: { value: 'app' } });
        await vi.advanceTimersByTimeAsync(60);
        expect(searchFiles).toHaveBeenCalledTimes(1);
        expect(searchFiles.mock.calls[0][1]).toBe('app');
    });
});

describe('actions', () => {
    it('omits Settings by default and opens it with its icon when admitted', () => {
        const { unmount } = renderMenu();
        expect(screen.queryByTestId('unified-panel-open-settings')).toBeNull();
        unmount();
        const { onOpenCocAddress, onClose } = renderMenu({ settingsAvailable: true });
        const row = screen.getByTestId('unified-panel-open-settings');
        expect(row.textContent).toContain('Settings');
        expect(row.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
        fireEvent.click(row);
        expect(onOpenCocAddress).toHaveBeenCalledWith({ kind: 'settings' });
        expect(onClose).toHaveBeenCalledOnce();
    });

    it('opens Settings through keyboard filtering and Enter without navigation', async () => {
        const { onOpenCocAddress } = renderMenu({ settingsAvailable: true });
        const hash = location.hash;
        await search('settings');
        fireEvent.keyDown(screen.getByTestId('unified-panel-open-menu-search'), { key: 'Enter' });
        expect(onOpenCocAddress).toHaveBeenCalledWith({ kind: 'settings' });
        expect(location.hash).toBe(hash);
    });
    it('offers Git only when admitted and opens it through the panel callback', () => {
        const { unmount } = renderMenu();
        expect(screen.queryByTestId('unified-panel-open-git')).toBeNull();
        unmount();
        const { onOpenWorkspaceResource, onClose } = renderMenu({ gitAvailable: true });
        const row = screen.getByTestId('unified-panel-open-git');
        expect(row.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
        fireEvent.click(row);
        expect(onOpenWorkspaceResource).toHaveBeenCalledWith('git');
        expect(onClose).toHaveBeenCalledOnce();
    });

    it('opens Terminal as the coc://terminal page', async () => {
        const { onOpenCocAddress, onOpenWorkspaceResource, onClose } = renderMenu();
        fireEvent.click(screen.getByTestId('unified-panel-open-terminal'));
        expect(onOpenCocAddress).toHaveBeenCalledWith({ kind: 'terminal' });
        expect(onOpenWorkspaceResource).not.toHaveBeenCalled();
        expect(onClose).toHaveBeenCalledOnce();
    });

    it('keeps the menu open with an inline error when a page is unavailable', () => {
        const { onClose } = renderMenu({ onOpenCocAddress: vi.fn(() => 'Settings is not available for this workspace'), settingsAvailable: true });
        fireEvent.click(screen.getByTestId('unified-panel-open-settings'));
        expect(screen.getByText('Settings is not available for this workspace')).toBeTruthy();
        expect(onClose).not.toHaveBeenCalled();
    });

    it('hides Explorer for a repo group root and keeps Terminal and Notes', () => {
        renderMenu({ target: 'group-acme' });
        expect(screen.queryByTestId('unified-panel-open-explorer')).toBeNull();
        expect(screen.getByTestId('unified-panel-open-terminal')).toBeTruthy();
        expect(screen.getByTestId('unified-panel-open-notes')).toBeTruthy();
    });

    it('explains that a canvas needs a chat instead of creating an unowned one', async () => {
        const { onOpenResource } = renderMenu({ chatId: null });
        const canvas = screen.getByTestId('unified-panel-open-canvas') as HTMLButtonElement;
        expect(canvas.disabled).toBe(true);
        expect(canvas.textContent).toMatch(/chat/i);
        // The label stays whole; only the reason may truncate, with the full text as a tooltip.
        const label = canvas.querySelector('[data-testid="unified-panel-open-label"]')!;
        expect(label.className).toContain('flex-none');
        expect(label.className).not.toContain('truncate');
        expect(canvas.getAttribute('title')).toMatch(/chat/i);
        fireEvent.click(canvas);
        expect(createCanvas).not.toHaveBeenCalled();
        expect(onOpenResource).not.toHaveBeenCalled();
    });

    it('creates a blank chat-linked canvas and opens it', async () => {
        // The server answers a Markdown artifact, which opens as an artifact page.
        createCanvas.mockResolvedValue({ id: 'c-new', title: 'Untitled artifact', type: 'markdown' });
        const { onOpenResource, onClose } = renderMenu();
        fireEvent.click(screen.getByTestId('unified-panel-open-canvas'));
        await waitFor(() => expect(onOpenResource).toHaveBeenCalled());
        expect(createCanvas).toHaveBeenCalledWith(expect.objectContaining({ root: expect.objectContaining({ id: WS, name: 'chat-1' }), format: 'markdown' }));
        expect(onOpenResource.mock.calls[0][0]).toMatchObject({
            kind: 'browser', browserUrl: 'coc://artifact/c-new', browserChatId: 'chat-1', chatId: 'chat-1', ownerWorkspaceId: WS,
        });
        expect(onClose).toHaveBeenCalled();
    });

    it('keeps the menu open with a visible error when canvas creation fails', async () => {
        createCanvas.mockRejectedValue(new Error('nope'));
        const { onClose } = renderMenu();
        fireEvent.click(screen.getByTestId('unified-panel-open-canvas'));
        await waitFor(() => expect(screen.getByTestId('unified-panel-open-menu-create-error')).toBeTruthy());
        expect(onClose).not.toHaveBeenCalled();
    });

    it('offers the canvases already linked to the chat', async () => {
        listCanvases.mockResolvedValue([{ id: 'c1', title: 'Design notes', type: 'kusto' }]);
        const { onOpenResource, onClose } = renderMenu();
        await waitFor(() => expect(screen.getByTestId('unified-panel-open-menu-canvas-c1')).toBeTruthy());
        expect(listCanvases).toHaveBeenCalledWith(expect.objectContaining({ root: expect.objectContaining({ id: WS, name: 'chat-1' }) }));
        fireEvent.click(screen.getByTestId('unified-panel-open-menu-canvas-c1'));
        expect(onOpenResource).toHaveBeenCalledWith(expect.objectContaining({ kind: 'browser', browserUrl: 'coc://canvas/c1' }));
        expect(onClose).toHaveBeenCalled();
    });
});

describe('provider web pages', () => {
    it.each([
        ['work-items', 'https://github.com/example/repo/issues'],
        ['pull-requests', 'https://github.com/example/repo/pulls'],
    ] as const)('opens %s in a desktop browser tab for the selected clone', async (kind, url) => {
        (window as { cocDesktop?: unknown }).cocDesktop = { browser: {} };
        resolveRoute.mockReturnValue({ kind: 'remote', baseUrl: 'https://server.example.test' });
        const { onOpenResource, onOpenWorkspaceResource, onClose } = renderMenu({
            target: 'member', targetRoutingRef: 'remote:host:member',
            targets: [{ workspaceId: 'member', label: 'Member' }],
        });
        const row = screen.getByTestId(`unified-panel-open-${kind}`) as HTMLButtonElement;
        await waitFor(() => expect(row.disabled).toBe(false));
        expect(clientFor).toHaveBeenCalledWith('remote:host:member');
        expect(gitInfo).toHaveBeenCalledWith('member');
        fireEvent.click(row);
        expect(onOpenResource).toHaveBeenCalledWith(expect.objectContaining({
            kind: 'browser', browserUrl: url, ownerWorkspaceId: 'member',
            ownerRoutingRef: 'remote:host:member', repoLabel: 'Member', chatId: 'chat-1',
        }));
        expect(onOpenWorkspaceResource).not.toHaveBeenCalled();
        expect(onClose).toHaveBeenCalledOnce();
    });

    it('opens the Azure Boards page in a web dashboard from the user gesture', async () => {
        gitInfo.mockResolvedValue({ remoteUrl: 'git@ssh.dev.azure.com:v3/org/project/repo' });
        const open = vi.spyOn(window, 'open').mockImplementation(() => null);
        const { onOpenResource, onClose } = renderMenu({ targetRoutingRef: null });
        const row = screen.getByTestId('unified-panel-open-work-items') as HTMLButtonElement;
        await waitFor(() => expect(row.disabled).toBe(false));
        fireEvent.click(row);
        expect(open).toHaveBeenCalledWith('https://dev.azure.com/org/project/_workitems', '_blank', 'noopener,noreferrer');
        await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
        expect(clientFor).toHaveBeenCalledWith(null);
        expect(onOpenResource).not.toHaveBeenCalled();
    });

    it('opens the web action with the keyboard after filtering', async () => {
        (window as { cocDesktop?: unknown }).cocDesktop = { browser: {} };
        const { onOpenResource } = renderMenu();
        await waitFor(() => expect((screen.getByTestId('unified-panel-open-pull-requests') as HTMLButtonElement).disabled).toBe(false));
        await search('pull requests');
        fireEvent.keyDown(screen.getByTestId('unified-panel-open-menu-search'), { key: 'Enter' });
        expect(onOpenResource).toHaveBeenCalledWith(expect.objectContaining({
            kind: 'browser', browserUrl: 'https://github.com/example/repo/pulls',
        }));
    });

    it('keeps CoC tools accessible when the selected repo has no supported remote', async () => {
        gitInfo.mockResolvedValue({ remoteUrl: null });
        const { onOpenWorkspaceResource } = renderMenu();
        await waitFor(() => expect(screen.getByTestId('unified-panel-open-menu-web-error').textContent).toMatch(/No supported/));
        expect((screen.getByTestId('unified-panel-open-work-items') as HTMLButtonElement).disabled).toBe(true);
        fireEvent.click(screen.getByTestId('unified-panel-open-coc-work-items'));
        expect(onOpenWorkspaceResource).toHaveBeenCalledWith('work-items');
    });

    it('reports read failures and retries without opening a wrong page', async () => {
        gitInfo.mockRejectedValueOnce(new Error('offline'));
        const { onOpenResource } = renderMenu();
        await waitFor(() => expect(screen.getByTestId('unified-panel-open-menu-web-error').textContent).toMatch(/Could not read/));
        expect(onOpenResource).not.toHaveBeenCalled();
        fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
        await waitFor(() => expect((screen.getByTestId('unified-panel-open-work-items') as HTMLButtonElement).disabled).toBe(false));
        expect(gitInfo).toHaveBeenCalledTimes(2);
    });

    it('does not fall back to the local server for an unresolved remote', async () => {
        resolveRoute.mockReturnValue({ kind: 'unresolved-remote' });
        renderMenu({ target: 'member', targetRoutingRef: 'remote:missing:member', chatId: null });
        await waitFor(() => expect(screen.getByTestId('unified-panel-open-menu-web-error').textContent).toMatch(/unavailable/));
        expect(gitInfo).not.toHaveBeenCalled();
        expect(clientFor).not.toHaveBeenCalledWith('remote:missing:member');
    });

    it('disables provider pages for group roots but keeps CoC work items available', async () => {
        const { onOpenWorkspaceResource } = renderMenu({ target: 'group-acme', chatId: null });
        expect((screen.getByTestId('unified-panel-open-work-items') as HTMLButtonElement).disabled).toBe(true);
        expect(screen.getByTestId('unified-panel-open-work-items').textContent).toMatch(/Select a repository/);
        fireEvent.click(screen.getByTestId('unified-panel-open-coc-work-items'));
        expect(onOpenWorkspaceResource).toHaveBeenCalledWith('work-items');
        await act(async () => {});
        expect(gitInfo).not.toHaveBeenCalled();
    });

    it('ignores a late response from a different target or clone', async () => {
        let finish: (value: { remoteUrl: string }) => void = () => {};
        gitInfo.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
        const { rerender, onOpenResource } = renderMenu({ target: 'member', targetRoutingRef: 'remote:first:member' });
        await waitFor(() => expect(gitInfo).toHaveBeenCalledTimes(1));
        rerender(<UnifiedPanelOpenMenu workspaceId={WS} chatId="chat-1" target="member"
            targetRoutingRef="remote:second:member" onOpenResource={onOpenResource}
            onOpenWorkspaceResource={vi.fn()} onOpenCocAddress={vi.fn()} onClose={vi.fn()} />);
        await waitFor(() => expect(gitInfo).toHaveBeenCalledTimes(2));
        await act(async () => { finish({ remoteUrl: 'https://github.com/wrong/repo' }); });
        (window as { cocDesktop?: unknown }).cocDesktop = { browser: {} };
        await waitFor(() => expect((screen.getByTestId('unified-panel-open-work-items') as HTMLButtonElement).disabled).toBe(false));
        fireEvent.click(screen.getByTestId('unified-panel-open-work-items'));
        expect(onOpenResource).toHaveBeenCalledWith(expect.objectContaining({
            browserUrl: 'https://github.com/example/repo/issues', ownerRoutingRef: 'remote:second:member',
        }));
    });

    it('does not reuse an automatic clone result for an explicitly local owner', async () => {
        resolveRoute.mockImplementation((owner: string | null) => owner === null
            ? { kind: 'local' } : { kind: 'remote', baseUrl: 'https://remote.example.test' });
        let finish: (value: { remoteUrl: string }) => void = () => {};
        gitInfo.mockResolvedValueOnce({ remoteUrl: 'https://github.com/remote/repo' })
            .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
        const { rerender, onOpenResource } = renderMenu();
        await waitFor(() => expect((screen.getByTestId('unified-panel-open-work-items') as HTMLButtonElement).disabled).toBe(false));
        rerender(<UnifiedPanelOpenMenu workspaceId={WS} chatId="chat-1" target={WS}
            targetRoutingRef={null} onOpenResource={onOpenResource}
            onOpenWorkspaceResource={vi.fn()} onOpenCocAddress={vi.fn()} onClose={vi.fn()} />);
        expect((screen.getByTestId('unified-panel-open-work-items') as HTMLButtonElement).disabled).toBe(true);
        await waitFor(() => expect(gitInfo).toHaveBeenCalledTimes(2));
        await act(async () => { finish({ remoteUrl: 'https://github.com/local/repo' }); });
        (window as { cocDesktop?: unknown }).cocDesktop = { browser: {} };
        await waitFor(() => expect((screen.getByTestId('unified-panel-open-work-items') as HTMLButtonElement).disabled).toBe(false));
        fireEvent.click(screen.getByTestId('unified-panel-open-work-items'));
        expect(onOpenResource).toHaveBeenCalledWith(expect.objectContaining({
            browserUrl: 'https://github.com/local/repo/issues', ownerRoutingRef: null,
        }));
    });

    it('rejects a response if its remote endpoint changes during the read', async () => {
        resolveRoute.mockReturnValueOnce({ kind: 'remote', baseUrl: 'https://first.example.test' })
            .mockReturnValueOnce({ kind: 'remote', baseUrl: 'https://second.example.test' });
        const { onOpenResource } = renderMenu({ targetRoutingRef: 'remote:host:ws-1' });
        await waitFor(() => expect(screen.getByTestId('unified-panel-open-menu-web-error').textContent).toMatch(/connection changed/));
        expect(onOpenResource).not.toHaveBeenCalled();
    });

    it('rechecks the remote endpoint before opening a resolved page', async () => {
        resolveRoute.mockReturnValue({ kind: 'remote', baseUrl: 'https://first.example.test' });
        (window as { cocDesktop?: unknown }).cocDesktop = { browser: {} };
        const { onOpenResource } = renderMenu({ targetRoutingRef: 'remote:host:ws-1' });
        await waitFor(() => expect((screen.getByTestId('unified-panel-open-work-items') as HTMLButtonElement).disabled).toBe(false));
        resolveRoute.mockReturnValue({ kind: 'remote', baseUrl: 'https://second.example.test' });
        fireEvent.click(screen.getByTestId('unified-panel-open-work-items'));
        expect(screen.getByTestId('unified-panel-open-menu-web-error').textContent).toMatch(/connection changed/);
        expect(onOpenResource).not.toHaveBeenCalled();
    });

    it('reports a failed system browser handoff without closing the menu', async () => {
        vi.spyOn(window, 'open').mockImplementation(() => { throw new Error('blocked'); });
        const { onClose } = renderMenu();
        await waitFor(() => expect((screen.getByTestId('unified-panel-open-work-items') as HTMLButtonElement).disabled).toBe(false));
        fireEvent.click(screen.getByTestId('unified-panel-open-work-items'));
        await waitFor(() => expect(screen.getByTestId('unified-panel-open-menu-web-error').textContent).toMatch(/Could not open/));
        expect(onClose).not.toHaveBeenCalled();
    });
});

describe('file search', () => {
    it('opens the selected result as a tab on the searched repo', async () => {
        searchFiles.mockResolvedValue({ results: [{ path: 'src/app.ts', indices: [4, 5] }] });
        const { onOpenResource, onClose } = renderMenu();
        await search('app');
        fireEvent.click(await screen.findByTestId('unified-panel-open-menu-file-0'));
        expect(onOpenResource).toHaveBeenCalledWith(expect.objectContaining({
            kind: 'file', resourceId: 'src/app.ts', label: 'app.ts', ownerWorkspaceId: WS,
        }));
        expect(onClose).toHaveBeenCalled();
    });

    it('shows a no-results state for a query that matches nothing', async () => {
        renderMenu();
        await search('zzzz');
        expect(await screen.findByTestId('unified-panel-open-menu-no-results')).toBeTruthy();
    });

    it('surfaces a failed search with a retry that re-issues it', async () => {
        searchFiles.mockRejectedValueOnce(new Error('offline'));
        renderMenu();
        await search('app');
        const error = await screen.findByTestId('unified-panel-open-menu-error');
        expect(error).toBeTruthy();

        searchFiles.mockResolvedValue({ results: [{ path: 'src/app.ts' }] });
        fireEvent.click(screen.getByTestId('unified-panel-open-menu-retry'));
        expect(await screen.findByTestId('unified-panel-open-menu-file-0')).toBeTruthy();
    });

    it('drops a result that arrives after the repo picker moved on', async () => {
        // The first repo's search resolves only after the target has changed —
        // applying it would list files the user could open in the wrong repo.
        let resolveStale: ((value: unknown) => void) | null = null;
        searchFiles.mockImplementationOnce(() => new Promise(resolve => { resolveStale = resolve; }));
        const targets = [
            { workspaceId: 'ws-a', label: 'alpha' },
            { workspaceId: 'ws-b', label: 'beta' },
        ];
        const { rerender, onOpenResource } = renderMenu({ target: 'ws-a', targets });
        await search('app');

        searchFiles.mockResolvedValue({ results: [{ path: 'b/only.ts' }] });
        rerender(
            <UnifiedPanelOpenMenu
                workspaceId={WS}
                chatId="chat-1"
                target="ws-b"
                targets={targets}
                onOpenResource={onOpenResource}
                onOpenWorkspaceResource={vi.fn()}
                onOpenCocAddress={vi.fn()}
                onClose={vi.fn()}
            />,
        );
        await vi.advanceTimersByTimeAsync(60);
        resolveStale?.({ results: [{ path: 'a/stale.ts' }] });
        await vi.advanceTimersByTimeAsync(10);

        const rows = screen.getAllByTestId(/unified-panel-open-menu-file-/);
        expect(rows.map(row => row.getAttribute('title'))).toEqual(['b/only.ts']);
    });

    it('routes an opened file to the picked repo, not the panel workspace', async () => {
        searchFiles.mockResolvedValue({ results: [{ path: 'src/app.ts' }] });
        const { onOpenResource } = renderMenu({
            target: 'ws-member',
            targetRoutingRef: 'remote:server-b:ws-member',
            targets: [
                { workspaceId: WS, label: 'root' },
                { workspaceId: 'ws-member', label: 'member' },
            ],
        });
        await search('app');
        fireEvent.click(await screen.findByTestId('unified-panel-open-menu-file-0'));
        expect(onOpenResource).toHaveBeenCalledWith(expect.objectContaining({
            ownerWorkspaceId: 'ws-member', repoLabel: 'member',
        }));
        expect(searchFiles).toHaveBeenCalledWith(
            'ws-member',
            'app',
            expect.anything(),
            'remote:server-b:ws-member',
        );
    });

    it('disables search and the repo-bound actions when the target is unavailable', async () => {
        renderMenu({
            target: 'ws-gone',
            targets: [
                { workspaceId: WS, label: 'root' },
                { workspaceId: 'ws-gone', label: 'gone', disabled: true },
            ],
        });
        expect((screen.getByTestId('unified-panel-open-menu-search') as HTMLInputElement).disabled).toBe(true);
        expect((screen.getByTestId('unified-panel-open-terminal') as HTMLButtonElement).disabled).toBe(true);
        expect((screen.getByTestId('unified-panel-open-notes') as HTMLButtonElement).disabled).toBe(false);
        expect(searchFiles).not.toHaveBeenCalled();
    });
});

describe('keyboard', () => {
    it('opens a searched file with arrows and Enter alone', async () => {
        searchFiles.mockResolvedValue({ results: [{ path: 'src/a.ts' }, { path: 'src/b.ts' }] });
        const { onOpenResource } = renderMenu();
        await search('src');
        await screen.findByTestId('unified-panel-open-menu-file-1');

        const input = screen.getByTestId('unified-panel-open-menu-search');
        fireEvent.keyDown(input, { key: 'ArrowDown' });
        fireEvent.keyDown(input, { key: 'Enter' });
        expect(onOpenResource).toHaveBeenCalledWith(expect.objectContaining({ resourceId: 'src/b.ts' }));
    });

    it('never parks the cursor on a disabled action', async () => {
        const { onOpenResource, onOpenCocAddress } = renderMenu({ chatId: null });
        const input = screen.getByTestId('unified-panel-open-menu-search');
        // The provider rows and Canvas are disabled, so the cursor skips them.
        for (let i = 0; i < 6; i++) fireEvent.keyDown(input, { key: 'ArrowDown' });
        fireEvent.keyDown(input, { key: 'Enter' });
        expect(onOpenCocAddress).toHaveBeenCalledWith({ kind: 'terminal' });
        expect(onOpenResource).not.toHaveBeenCalled();
    });

    it('closes on Escape', () => {
        const { onClose } = renderMenu();
        fireEvent.keyDown(screen.getByTestId('unified-panel-open-menu-search'), { key: 'Escape' });
        expect(onClose).toHaveBeenCalled();
    });

    it('focuses the search box on open so typing works immediately', async () => {
        renderMenu();
        await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('unified-panel-open-menu-search')));
    });
});

describe('browser entries', () => {
    it('opens a blank browser tab owned by the target clone', () => {
        const { onOpenResource, onClose } = renderMenu({
            target: 'ws-member',
            targetRoutingRef: 'clone:host-b:ws-member',
            targets: [{ workspaceId: 'ws-member', label: 'member' } as never],
        });
        fireEvent.click(screen.getByTestId('unified-panel-open-browser'));
        expect(onOpenResource).toHaveBeenCalledWith(expect.objectContaining({
            kind: 'browser',
            ownerWorkspaceId: 'ws-member',
            ownerRoutingRef: 'clone:host-b:ws-member',
            chatId: 'chat-1',
            label: 'New Tab',
            repoLabel: 'member',
        }));
        expect(onOpenResource.mock.calls[0][0]).not.toHaveProperty('browserUrl');
        expect(onClose).toHaveBeenCalled();
    });

    it('opens a pasted URL directly with Enter while file search still runs', async () => {
        const { onOpenResource } = renderMenu();
        await search('https://example.com/a');
        expect(searchFiles).toHaveBeenCalled();
        expect(screen.getByTestId('unified-panel-open-menu-url').textContent).toContain('https://example.com/a');
        fireEvent.keyDown(screen.getByTestId('unified-panel-open-menu-search'), { key: 'Enter' });
        expect(onOpenResource).toHaveBeenCalledWith(expect.objectContaining({
            kind: 'browser', browserUrl: 'https://example.com/a', label: 'example.com',
        }));
    });

    it('shows an inline message for an unsupported URL and opens nothing', async () => {
        const { onOpenResource } = renderMenu();
        await search('file:///etc/passwd');
        expect(screen.getByTestId('unified-panel-open-menu-url-error').textContent).toMatch(/not supported/);
        fireEvent.keyDown(screen.getByTestId('unified-panel-open-menu-search'), { key: 'Enter' });
        expect(onOpenResource).not.toHaveBeenCalled();
    });

    it('keeps a matching file as the Enter target for a bare-domain query', async () => {
        searchFiles.mockResolvedValue({ results: [{ path: 'docs/readme.md' }] });
        const { onOpenResource } = renderMenu();
        await search('readme.md');
        await waitFor(() => expect(screen.getByTestId('unified-panel-open-menu-file-0')).toBeTruthy());
        expect(screen.getByTestId('unified-panel-open-menu-url')).toBeTruthy();
        fireEvent.keyDown(screen.getByTestId('unified-panel-open-menu-search'), { key: 'Enter' });
        expect(onOpenResource).toHaveBeenCalledWith(expect.objectContaining({ kind: 'file', resourceId: 'docs/readme.md' }));
    });
});

describe('repo picker', () => {
    it('is not in the menu — it lives on the tab strip', async () => {
        renderMenu({
            target: WS,
            targets: [
                { workspaceId: WS, label: 'root' },
                { workspaceId: 'ws-member', label: 'member' },
            ],
        });
        expect(screen.queryByTestId('unified-panel-open-menu-repo')).toBeNull();
        // With no repo row above it, the search box is the menu's first stop.
        await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('unified-panel-open-menu-search')));
    });
});


/** A whole-chat changes context, as `ChatDetail` would publish one. */
function changesCtx(paths: readonly string[] = ['src/a.ts'], workspaceId = WS): WhisperDiffOpenContext {
    return {
        files: paths.map(path => ({
            path,
            insertions: 2,
            deletions: 1,
            netInsertions: 2,
            netDeletions: 1,
            isCreate: false,
            isDeleted: false,
        })),
        toolCalls: paths.map(path => ({ toolName: 'edit', args: { path, oldString: 'a', newString: 'b' } })),
        commits: [],
        workspaceId,
    };
}

describe('the chat\'s Changes entry', () => {
    it('is absent for a chat that has changed nothing', () => {
        renderMenu();
        expect(screen.queryByTestId('unified-panel-open-changes')).toBeNull();
    });

    it('is absent with no chat selected, even when another chat published changes', () => {
        publishUnifiedChatChanges(WS, 'chat-1', { ctx: changesCtx() });
        renderMenu({ chatId: null });
        expect(screen.queryByTestId('unified-panel-open-changes')).toBeNull();
    });

    it('is absent when the changes belong to a different chat or panel scope', () => {
        publishUnifiedChatChanges(WS, 'chat-other', { ctx: changesCtx() });
        publishUnifiedChatChanges('group-x', 'chat-1', { ctx: changesCtx() });
        renderMenu({ chatId: 'chat-1' });
        expect(screen.queryByTestId('unified-panel-open-changes')).toBeNull();
    });

    it('is listed after New Artifact once the chat has changes', () => {
        publishUnifiedChatChanges(WS, 'chat-1', { ctx: changesCtx() });
        renderMenu();
        const rows = [...screen.getByTestId('unified-panel-open-menu-list').children];
        const labels = rows.map(row => row.getAttribute('data-testid'));
        expect(labels).toEqual([
            'unified-panel-open-terminal',
            'unified-panel-open-explorer',
            'unified-panel-open-work-items',
            'unified-panel-open-pull-requests',
            'unified-panel-open-notes',
            'unified-panel-open-browser',
            'unified-panel-open-canvas',
            'unified-panel-open-changes',
            'unified-panel-open-coc-work-items',
            'unified-panel-open-coc-pull-requests',
        ]);
    });

    it('appears while the menu is open, as soon as the first edit completes', async () => {
        renderMenu();
        expect(screen.queryByTestId('unified-panel-open-changes')).toBeNull();
        await act(async () => {
            publishUnifiedChatChanges(WS, 'chat-1', { ctx: changesCtx() });
        });
        expect(screen.getByTestId('unified-panel-open-changes')).toBeTruthy();
    });

    it('disappears again if the chat withdraws its changes', async () => {
        publishUnifiedChatChanges(WS, 'chat-1', { ctx: changesCtx() });
        renderMenu();
        expect(screen.getByTestId('unified-panel-open-changes')).toBeTruthy();
        await act(async () => {
            publishUnifiedChatChanges(WS, 'chat-1', null);
        });
        expect(screen.queryByTestId('unified-panel-open-changes')).toBeNull();
    });

    it('opens one chat-owned Changes tab on the edited clone and closes the menu', () => {
        publishUnifiedChatChanges(WS, 'chat-1', { ctx: changesCtx(['src/a.ts'], 'ws-member'), workspaceRootPath: '/repo' });
        const { onOpenResource, onClose } = renderMenu();
        fireEvent.click(screen.getByTestId('unified-panel-open-changes'));
        expect(onOpenResource).toHaveBeenCalledWith(expect.objectContaining({
            kind: 'diff',
            label: 'Changes',
            chatId: 'chat-1',
            ownerWorkspaceId: 'ws-member',
            resourceId: chatChangesSourceId('chat-1'),
        }));
        expect(onClose).toHaveBeenCalled();
        // The viewer's source is registered on the way, root path included.
        expect(getUnifiedDiffSource(chatChangesSourceId('chat-1'))?.workspaceRootPath).toBe('/repo');
    });

    it('is reachable from the search box and activates on Enter alone', async () => {
        publishUnifiedChatChanges(WS, 'chat-1', { ctx: changesCtx() });
        const { onOpenResource } = renderMenu();
        await search('chang');
        const input = screen.getByTestId('unified-panel-open-menu-search');
        // The only matching row, so the cursor is already on it.
        fireEvent.keyDown(input, { key: 'Enter' });
        expect(onOpenResource).toHaveBeenCalledWith(expect.objectContaining({ label: 'Changes' }));
    });
});

describe('icon contrast', () => {
    // jsdom computes no Tailwind, so pin the contract instead: the row sets the
    // theme foreground (a <button> otherwise falls back to black `buttontext`,
    // invisible on the dark popover) and the icon span inherits it via
    // currentColor rather than setting a color of its own.
    const FOREGROUND = ['text-[#1f1f1f]', 'dark:text-[#cccccc]'];
    const MONOCHROME = ['terminal', 'work-items', 'pull-requests', 'settings'];

    function expectThemedRow(row: HTMLElement) {
        for (const token of FOREGROUND) expect(row.classList.contains(token)).toBe(true);
        const icon = row.firstElementChild as HTMLElement;
        expect(icon.getAttribute('aria-hidden')).not.toBeNull();
        expect(icon.className).not.toMatch(/(^|\s)(dark:)?text-\[/);
        for (const svg of Array.from(icon.querySelectorAll('svg'))) {
            expect(svg.getAttribute('stroke') ?? svg.getAttribute('fill')).toBe('currentColor');
        }
    }

    it('gives every monochrome action icon the theme foreground, selected or not', () => {
        renderMenu({
            settingsAvailable: true,
        });
        for (const action of MONOCHROME) expectThemedRow(screen.getByTestId(`unified-panel-open-${action}`));
        // Hover moves the cursor; the selected row keeps the foreground too.
        const settings = screen.getByTestId('unified-panel-open-settings');
        fireEvent.mouseEnter(settings);
        expect(settings.className).toContain('bg-[#5b4bdb]/10');
        expectThemedRow(settings);
    });

    it('keeps the foreground on disabled rows of an unavailable picked repo', () => {
        renderMenu({
            target: 'ws-gone',
            targets: [
                { workspaceId: WS, label: 'root' },
                { workspaceId: 'ws-gone', label: 'gone', disabled: true },
            ],
        });
        for (const action of ['terminal', 'work-items', 'pull-requests']) {
            const row = screen.getByTestId(`unified-panel-open-${action}`) as HTMLButtonElement;
            expect(row.disabled).toBe(true);
            expectThemedRow(row);
        }
    });

    it('applies the same foreground to URL, file and canvas rows', async () => {
        searchFiles.mockResolvedValue({ results: [{ path: 'src/app.ts', indices: [] }] });
        listCanvases.mockResolvedValue([{ id: 'c1', title: 'Sketch' }]);
        renderMenu();
        await waitFor(() => expect(screen.getByTestId('unified-panel-open-menu-canvas-c1')).toBeTruthy());
        expectThemedRow(screen.getByTestId('unified-panel-open-menu-canvas-c1'));
        await search('example.com');
        expectThemedRow(await screen.findByTestId('unified-panel-open-menu-url'));
        expectThemedRow(await screen.findByTestId('unified-panel-open-menu-file-0'));
    });
});

describe('Extensions flyout', () => {
    const logTail = { id: 'canvas-extension:ws-1:coc-log-tail', kind: 'EXTENSION_KIND_CANVAS_EXTENSION', name: 'coc-log-tail', description: 'Live CoC logs' };
    const board = { id: 'canvas-extension:ws-1:board', kind: 'EXTENSION_KIND_CANVAS_EXTENSION', name: 'board' };
    const opens = (extensionKey: string) => ({ root: { kind: 'ROOT_KIND_ARTIFACTS', name: 'chat-1' }, openExtension: { extensionKey } });
    const flyout = () => screen.queryByTestId('unified-panel-open-menu-extensions-flyout');

    it('is absent when nothing is discovered or listing fails', async () => {
        renderMenu();
        await waitFor(() => expect(listExtensions).toHaveBeenCalledWith({ kinds: ['EXTENSION_KIND_CANVAS_EXTENSION'], repoId: WS }));
        expect(screen.queryByTestId('unified-panel-open-extensions')).toBeNull();
        cleanup();
        listExtensions.mockRejectedValue(new Error('no route'));
        renderMenu();
        await vi.advanceTimersByTimeAsync(20);
        expect(screen.queryByTestId('unified-panel-open-extensions')).toBeNull();
        expect(screen.getByTestId('unified-panel-open-terminal')).toBeTruthy();
    });

    it('is disabled without a chat', async () => {
        listExtensions.mockResolvedValue([logTail]);
        renderMenu({ chatId: null });
        const entry = await screen.findByTestId('unified-panel-open-extensions') as HTMLButtonElement;
        expect(entry.disabled).toBe(true);
        fireEvent.click(entry);
        fireEvent.mouseEnter(entry);
        expect(flyout()).toBeNull();
    });

    it('shows the extensions beside the main list on hover, without replacing it', async () => {
        listExtensions.mockResolvedValue([logTail, board]);
        renderMenu();
        const entry = await screen.findByTestId('unified-panel-open-extensions');
        expect(entry.getAttribute('aria-haspopup')).toBe('menu');
        expect(entry.getAttribute('aria-expanded')).toBe('false');
        fireEvent.mouseEnter(entry);
        expect(flyout()).toBeTruthy();
        expect(entry.getAttribute('aria-expanded')).toBe('true');
        // The main list stays: no drill-in, no Back row.
        expect(screen.getByTestId('unified-panel-open-terminal')).toBeTruthy();
        expect(screen.queryByTestId('unified-panel-open-menu-back')).toBeNull();
        expect(within(flyout()!).getAllByRole('menuitem').map(row => row.textContent))
            .toEqual(['🧩coc-log-tailLive CoC logs', '🧩board']);
        // Hovering another row closes it.
        fireEvent.mouseEnter(screen.getByTestId('unified-panel-open-terminal'));
        expect(flyout()).toBeNull();
    });

    it('stays open while the rest of the menu loads under it', async () => {
        listExtensions.mockResolvedValue([logTail]);
        let resolveCanvases: (value: unknown[]) => void = () => {};
        listCanvases.mockReturnValue(new Promise(resolve => { resolveCanvases = resolve; }));
        renderMenu();
        fireEvent.mouseEnter(await screen.findByTestId('unified-panel-open-extensions'));
        expect(flyout()).toBeTruthy();
        await act(async () => { resolveCanvases([{ id: 'c-1', title: 'Late canvas' }]); });
        expect(await screen.findByTestId('unified-panel-open-menu-canvas-c-1')).toBeTruthy();
        expect(flyout()).toBeTruthy();
        // Typing replaces the list, so it closes.
        await search('term');
        expect(flyout()).toBeNull();
    });

    it('opens the picked extension as a chat canvas and closes', async () => {
        listExtensions.mockResolvedValue([logTail, board]);
        openExtension.mockResolvedValue({ id: 'rec-1', workspaceId: WS, title: 'CoC logs', type: 'copilot-extension' });
        const { onOpenResource, onClose } = renderMenu();
        fireEvent.click(await screen.findByTestId('unified-panel-open-extensions'));
        fireEvent.click(screen.getByTestId('unified-panel-open-menu-extension-ws-1:coc-log-tail'));
        await waitFor(() => expect(onOpenResource).toHaveBeenCalled());
        expect(openExtension).toHaveBeenCalledWith(opens('ws-1:coc-log-tail'));
        expect(onOpenResource.mock.calls[0][0]).toMatchObject({
            kind: 'browser', browserUrl: 'coc://canvas/rec-1', browserChatId: 'chat-1', chatId: 'chat-1', ownerWorkspaceId: WS, label: 'CoC logs',
        });
        expect(onClose).toHaveBeenCalledOnce();
    });

    it('works from the keyboard: ArrowRight enters, arrows move, ArrowLeft and Escape step back', async () => {
        listExtensions.mockResolvedValue([logTail, board]);
        openExtension.mockResolvedValue({ id: 'rec-2', workspaceId: WS, title: 'Board', type: 'copilot-extension' });
        const { onOpenResource, onClose } = renderMenu();
        await screen.findByTestId('unified-panel-open-extensions');
        const input = screen.getByTestId('unified-panel-open-menu-search');
        await search('extensions');
        fireEvent.keyDown(input, { key: 'ArrowRight' });
        expect(flyout()).toBeTruthy();
        fireEvent.keyDown(input, { key: 'ArrowLeft' });
        expect(flyout()).toBeNull();
        fireEvent.keyDown(input, { key: 'Enter' });
        expect(flyout()).toBeTruthy();
        fireEvent.keyDown(input, { key: 'Escape' });
        expect(flyout()).toBeNull();
        expect(onClose).not.toHaveBeenCalled();
        fireEvent.keyDown(input, { key: 'ArrowRight' });
        fireEvent.keyDown(input, { key: 'ArrowDown' });
        fireEvent.keyDown(input, { key: 'Enter' });
        await waitFor(() => expect(openExtension).toHaveBeenCalledWith(opens('ws-1:board')));
        await waitFor(() => expect(onOpenResource).toHaveBeenCalledWith(expect.objectContaining({ browserUrl: 'coc://canvas/rec-2' })));
    });

    it('reaches an extension straight from the main search box', async () => {
        listExtensions.mockResolvedValue([logTail]);
        renderMenu();
        await screen.findByTestId('unified-panel-open-extensions');
        await search('log');
        expect(screen.getByTestId('unified-panel-open-menu-extension-ws-1:coc-log-tail')).toBeTruthy();
    });

    it('keeps the flyout open with an error when opening fails', async () => {
        listExtensions.mockResolvedValue([logTail]);
        openExtension.mockRejectedValue(new Error('boom'));
        const { onClose } = renderMenu();
        fireEvent.click(await screen.findByTestId('unified-panel-open-extensions'));
        fireEvent.click(screen.getByTestId('unified-panel-open-menu-extension-ws-1:coc-log-tail'));
        await waitFor(() => expect(screen.getByTestId('unified-panel-open-menu-extension-error').textContent)
            .toContain('coc-log-tail'));
        expect(flyout()).toBeTruthy();
        expect(onClose).not.toHaveBeenCalled();
    });
});

describe('anchoring under the "+"', () => {
    const viewport = { width: 1200, height: 800 };
    const plus = { left: 540, right: 572, top: 20, bottom: 52 };

    it('drops down left-aligned under the trigger', () => {
        expect(anchoredOpenMenuPosition(plus, { width: 320, height: 400 }, viewport))
            .toEqual({ left: 540, top: 56, maxHeight: 800 - 52 - 4 - 8 });
    });

    it('shifts left to stay inside the right edge', () => {
        const nearRight = { left: 1100, right: 1132, top: 20, bottom: 52 };
        expect(anchoredOpenMenuPosition(nearRight, { width: 320, height: 200 }, viewport).left).toBe(1200 - 320 - 8);
    });

    it('never starts past the left margin and narrows to a tiny viewport', () => {
        const tiny = { width: 300, height: 800 };
        expect(anchoredOpenMenuPosition({ left: -10, right: 20, top: 0, bottom: 30 }, { width: 320, height: 100 }, tiny).left).toBe(8);
    });

    it('flips above the trigger when there is more room there', () => {
        const low = { left: 100, right: 132, top: 700, bottom: 732 };
        const pos = anchoredOpenMenuPosition(low, { width: 320, height: 300 }, viewport);
        expect(pos.top).toBe(700 - 4 - 300);
        expect(pos.maxHeight).toBe(700 - 4 - 8);
    });

    it('positions the popover as fixed under the given anchor element', () => {
        const anchor = document.createElement('button');
        document.body.appendChild(anchor);
        anchor.getBoundingClientRect = () => ({ left: 540, right: 572, top: 20, bottom: 52, width: 32, height: 32, x: 540, y: 20, toJSON: () => ({}) });
        renderMenu({ anchor });
        const popover = screen.getByTestId('unified-panel-open-menu-popover');
        expect(popover.dataset.anchored).toBe('true');
        expect(popover.className).toContain('fixed');
        expect(popover.style.left).toBe('540px');
        expect(popover.style.top).toBe('56px');
        anchor.remove();
    });

    it('keeps the old top-right spot without an anchor', () => {
        renderMenu();
        const popover = screen.getByTestId('unified-panel-open-menu-popover');
        expect(popover.dataset.anchored).toBeUndefined();
        expect(popover.className).toContain('right-1');
    });
});
