/**
 * Tests for running a local project's chats in remote sandboxes: the
 * "Run chats on" picker, the remote composer, the landing rows, the remote
 * chat pane, and the remote-chat route.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import type { RemoteProjectChat } from '@plusplusoneplusplus/coc-shared/coc';

const serversList = vi.fn();
const request = vi.fn();
// The registry is read over RPC now; answer it from the same fake list.
vi.mock('../../../../src/react/utils/serverRegistry', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../../../src/react/utils/serverRegistry')>()),
    fetchRemoteServers: () => serversList(),
}));
vi.mock('../../../../src/react/api/cocClient', () => ({
    getSpaCocClient: () => ({ servers: { list: serversList }, request }),
    getCocClientFor: () => ({ request }),
    getSpaCocClientErrorMessage: (err: unknown, fallback: string) => (err instanceof Error ? err.message : fallback),
}));
vi.mock('../../../../src/react/features/chat/ChatDetail', async () => {
    const { useContext } = await import('react');
    const { WorkspaceOwnerContext } = await import('../../../../src/react/repos/workspaceOwnerContext');
    return {
        ChatDetail: (props: { taskId: string; workspaceId: string; sourceBaseUrl?: string; sourceSelectionId?: string; onOpenProcess?: (id: string) => void }) => {
            // The owner context is what routes the chat's file previews and explorer reads.
            const owner = useContext(WorkspaceOwnerContext);
            return (
                <div data-testid="chat-detail" data-task={props.taskId} data-ws={props.workspaceId} data-base={props.sourceBaseUrl} data-sel={props.sourceSelectionId}
                    data-owner-ws={owner?.workspaceId} data-owner-base={owner?.baseUrl} data-owner-sel={owner?.selectionId}>
                    <button onClick={() => props.onOpenProcess?.('queue_restart')}>Open restarted chat</button>
                </div>
            );
        },
    };
});

import {
    RemoteChatPane,
    RemoteChatRows,
    RemoteComposer,
    RunOnPicker,
    SandboxSetupEditor,
    SANDBOX_RESULT_MS,
    applyOutcome,
    summarizeApply,
    summarizePullRequests,
    parseCopyPatterns,
    remoteChatLabel,
    remoteChatNote,
} from '../../../../src/react/features/projects-shell/RemoteProjectChats';
import { buildProjectSections, parseShellRoute, remoteChatHash } from '../../../../src/react/features/projects-shell/projectsModel';

const project = buildProjectSections([{ id: 'group-a', name: 'A', virtual: true }])[0].projects[0];

function chat(over: Partial<RemoteProjectChat> = {}): RemoteProjectChat {
    return {
        id: 'rc1', projectId: 'group-a', serverId: 'srv', serverLabel: 'Build box', sandboxId: 'sb1',
        workspaceId: 'sandbox-sb1', title: 'Fix login', state: 'started', processId: 'queue_1',
        createdAt: '2026-12-11T00:00:00Z', updatedAt: '2026-12-11T00:00:00Z', online: true,
        baseUrl: 'http://remote:4000', branch: 'coc/fix-login-sb1', sandboxStatus: 'ready', chatStatus: over.state && over.state !== 'started' ? undefined : 'running',
        ...over,
    };
}

describe('remote chat routes', () => {
    it('round-trips the remote chat hash', () => {
        expect(parseShellRoute(remoteChatHash('group-a', 'rc1'))).toEqual({ kind: 'remote-chat', selectionId: 'group-a', linkId: 'rc1' });
        expect(parseShellRoute(remoteChatHash('group-a', 'rc1', 'queue_2'))).toEqual({ kind: 'remote-chat', selectionId: 'group-a', linkId: 'rc1', processId: 'queue_2' });
    });
});

describe('remoteChatNote / remoteChatLabel', () => {
    it('shows the current run after an earlier admission failure', () => {
        const completed = chat({ state: 'failed', error: 'old failure', chatStatus: 'completed' });
        expect(remoteChatNote(completed)).toBeNull();
        expect(remoteChatLabel(completed)).toBe('completed');
    });
    it('explains each state', () => {
        expect(remoteChatNote(chat({ state: 'preparing', chatStatus: undefined }))).toBe('Making the sandbox on Build box…');
        expect(remoteChatNote(chat({ state: 'failed', error: 'clone failed', chatStatus: undefined }))).toBe('Could not start: clone failed');
        expect(remoteChatNote(chat({ state: 'uncertain', chatStatus: undefined }))).toMatch(/did not confirm/);
        expect(remoteChatNote(chat({ online: false }))).toBe('Build box is offline.');
        expect(remoteChatNote(chat({ sandboxStatus: 'removed' }))).toBe('The sandbox was deleted. Sending a message brings it back from its pushed branch, if it was pushed.');
        expect(remoteChatNote(chat({ sandboxStatus: 'parked', branch: 'coc/fix-1' }))).toBe('The sandbox is closed; its work is kept on coc/fix-1. Send a message to continue and it comes back.');
        expect(remoteChatNote(chat())).toBeNull();
        // A started thread whose host didn't answer the listing comes without a URL: say so instead of a blank panel.
        expect(remoteChatNote(chat({ online: undefined, baseUrl: undefined }))).toBe("Build box can't be reached right now. The thread shows here once it is back.");
        // A sandbox on this server is read here, with no URL.
        expect(remoteChatNote(chat({ serverId: 'local', online: undefined, baseUrl: undefined }))).toBeNull();
        expect(remoteChatLabel(chat({ state: 'preparing', chatStatus: undefined }))).toBe('preparing');
        expect(remoteChatLabel(chat({ online: false }))).toBe('offline');
        expect(remoteChatLabel(chat())).toBe('running');
    });
});

describe('RunOnPicker', () => {
    beforeEach(() => { serversList.mockReset(); request.mockReset(); });

    it('lists this computer and remote servers, and saves the choice', async () => {
        serversList.mockResolvedValue([{ id: 'srv', label: 'Build box', status: 'online' }, { id: 'old', label: 'Old', status: 'offline' }]);
        request.mockResolvedValue({ id: 'group-a', name: 'A', members: [] });
        const onChanged = vi.fn();
        render(<RunOnPicker project={project} runOn={undefined} onChanged={onChanged} />);
        const select = screen.getByTestId('projects-run-on-select') as HTMLSelectElement;
        await waitFor(() => expect(select.disabled).toBe(false));
        expect([...select.options].map(o => o.textContent)).toEqual(['This computer, in sandboxes', 'This computer, in the project folders', 'Build box', 'Old (offline)']);
        expect(select.value).toBe('');
        fireEvent.change(select, { target: { value: 'srv' } });
        await waitFor(() => expect(onChanged).toHaveBeenCalled());
        expect(request).toHaveBeenCalledWith('/repo-groups/group-a', { method: 'PATCH', body: { runOn: { serverId: 'srv' } } });
    });

    it('clears the choice and keeps an unknown server visible', async () => {
        serversList.mockResolvedValue([]);
        request.mockResolvedValue({});
        render(<RunOnPicker project={project} runOn={{ serverId: 'gone' }} onChanged={() => {}} />);
        const select = screen.getByTestId('projects-run-on-select') as HTMLSelectElement;
        await waitFor(() => expect(select.disabled).toBe(false));
        expect(select.value).toBe('gone');
        expect([...select.options].map(o => o.textContent)).toContain('gone (not connected)');
        fireEvent.change(select, { target: { value: '' } });
        await waitFor(() => expect(request).toHaveBeenCalledWith('/repo-groups/group-a', { method: 'PATCH', body: { runOn: null } }));
    });
});

describe('RunOnPicker with local sandboxes', () => {
    beforeEach(() => { serversList.mockReset(); request.mockReset(); });

    it('shows and saves this computer in sandboxes', async () => {
        serversList.mockResolvedValue([]);
        request.mockResolvedValue({});
        render(<RunOnPicker project={project} runOn={undefined} onChanged={() => {}} />);
        const select = screen.getByTestId('projects-run-on-select') as HTMLSelectElement;
        await waitFor(() => expect(select.disabled).toBe(false));
        fireEvent.change(select, { target: { value: 'local' } });
        await waitFor(() => expect(request).toHaveBeenCalledWith('/repo-groups/group-a', { method: 'PATCH', body: { runOn: { serverId: 'local' } } }));
    });

    it('does not mark local as an unknown server', async () => {
        serversList.mockResolvedValue([]);
        render(<RunOnPicker project={project} runOn={{ serverId: 'local' }} onChanged={() => {}} />);
        const select = screen.getByTestId('projects-run-on-select') as HTMLSelectElement;
        await waitFor(() => expect(select.disabled).toBe(false));
        expect(select.value).toBe('local');
        expect([...select.options].map(o => o.textContent)).not.toContain('local (not connected)');
        expect(screen.getByTestId('projects-run-on')).toHaveTextContent('its own sandbox here');
    });
});

describe('RemoteComposer', () => {
    beforeEach(() => { request.mockReset(); window.location.hash = ''; });

    it('starts a remote chat and opens it', async () => {
        request.mockResolvedValue({ chat: chat({ state: 'preparing', id: 'rc9' }) });
        render(<RemoteComposer project={project} serverId="bb" serverLabel="Build box" />);
        expect(screen.getByText('Build box, in its own new sandbox')).toBeInTheDocument();
        expect(screen.getByTestId('projects-run-on-status').getAttribute('title')).toBe('Build box: Connecting…');
        fireEvent.change(screen.getByTestId('projects-remote-input'), { target: { value: '  fix it  ' } });
        fireEvent.change(screen.getByTestId('projects-remote-mode'), { target: { value: 'ask' } });
        fireEvent.click(screen.getByTestId('projects-remote-send'));
        await waitFor(() => expect(window.location.hash).toBe('#repos/group-a/remote-chats/rc9'));
        expect(request).toHaveBeenCalledWith('/repo-groups/group-a/remote-chats', { method: 'POST', body: { content: 'fix it', mode: 'ask' } });
    });

    it('shows the server error', async () => {
        request.mockRejectedValue(new Error('These repos have no URL: notes'));
        render(<RemoteComposer project={project} serverLabel="Build box" />);
        fireEvent.change(screen.getByTestId('projects-remote-input'), { target: { value: 'go' } });
        fireEvent.click(screen.getByTestId('projects-remote-send'));
        expect(await screen.findByRole('alert')).toHaveTextContent('These repos have no URL: notes');
    });
});

describe('RemoteChatRows', () => {
    it('links each chat with its server badge', () => {
        render(<RemoteChatRows project={project} chats={[chat(), chat({ id: 'rc2', title: 'Other', state: 'preparing' })]} />);
        const rows = screen.getAllByTestId('projects-remote-chat');
        expect(rows).toHaveLength(2);
        expect(rows[0]).toHaveAttribute('href', '#repos/group-a/remote-chats/rc1');
        expect(screen.getAllByTestId('projects-remote-chat-row-location')[0]).toHaveAttribute('aria-label', expect.stringContaining('Runs on Build box'));
        expect(rows[1]).toHaveTextContent('preparing');
    });

    it('renders nothing with no chats', () => {
        const { container } = render(<RemoteChatRows project={project} chats={[]} />);
        expect(container).toBeEmptyDOMElement();
    });
});

describe('RemoteChatPane', () => {
    beforeEach(() => { request.mockReset(); window.location.hash = ''; });

    it.each(['local', 'srv'])('keeps a restart on %s inside the owning project', async serverId => {
        request.mockResolvedValue({ chats: [chat({ serverId, ...(serverId === 'local' ? { baseUrl: undefined } : {}) })] });
        render(<RemoteChatPane project={project} linkId="rc1" />);
        fireEvent.click(await screen.findByText('Open restarted chat'));
        expect(parseShellRoute(window.location.hash)).toEqual({ kind: 'remote-chat', selectionId: 'group-a', linkId: 'rc1', processId: 'queue_restart' });
    });

    it('lets an embedded host keep the restarted chat in its thread panel', async () => {
        request.mockResolvedValue({ chats: [chat()] });
        const onOpenProcess = vi.fn();
        render(<RemoteChatPane project={project} linkId="rc1" embedded onOpenProcess={onOpenProcess} />);
        fireEvent.click(await screen.findByText('Open restarted chat'));
        expect(onOpenProcess).toHaveBeenCalledWith('queue_restart');
        expect(window.location.hash).toBe('');
    });

    it('shows a started chat from the remote server', async () => {
        request.mockResolvedValue({ chats: [chat()] });
        render(<RemoteChatPane project={project} linkId="rc1" />);
        const detail = await screen.findByTestId('chat-detail');
        expect(detail).toHaveAttribute('data-task', 'queue_1');
        expect(detail).toHaveAttribute('data-ws', 'sandbox-sb1');
        expect(detail).toHaveAttribute('data-base', 'http://remote:4000');
        expect(detail).toHaveAttribute('data-sel', 'remote:srv:sandbox-sb1');
        // The sandbox workspace only exists on the remote, so its file previews must be read there.
        expect(detail).toHaveAttribute('data-owner-ws', 'sandbox-sb1');
        expect(detail).toHaveAttribute('data-owner-base', 'http://remote:4000');
        expect(detail).toHaveAttribute('data-owner-sel', 'remote:srv:sandbox-sb1');
        expect(screen.getByTestId('projects-remote-chat-location')).toHaveAttribute('aria-label', expect.stringContaining('In its own sandbox · coc/fix-login-sb1'));
        expect(request).toHaveBeenCalledWith('/repo-groups/group-a/remote-chats');
    });

    it('says the host is unreachable instead of showing a blank panel', async () => {
        // The listing gives no URL (and, over the RPC, no online flag) while the host doesn't answer.
        request.mockResolvedValue({ chats: [chat({ online: undefined, baseUrl: undefined })] });
        render(<RemoteChatPane project={project} linkId="rc1" embedded headerActions={document.createElement('div')} />);
        expect(await screen.findByTestId('projects-remote-note')).toHaveTextContent("Build box can't be reached right now.");
        expect(screen.queryByTestId('chat-detail')).toBeNull();
    });

    it('shows a local sandbox chat from this server, with its actions', async () => {
        request.mockResolvedValue({ chats: [chat({ serverId: 'local', serverLabel: 'This computer', baseUrl: undefined })] });
        render(<RemoteChatPane project={project} linkId="rc1" />);
        const detail = await screen.findByTestId('chat-detail');
        expect(detail).toHaveAttribute('data-task', 'queue_1');
        expect(detail).toHaveAttribute('data-ws', 'sandbox-sb1');
        expect(detail).not.toHaveAttribute('data-base');
        expect(detail).not.toHaveAttribute('data-sel');
        expect(detail).not.toHaveAttribute('data-owner-ws');
        expect(screen.getByTestId('projects-sandbox-actions')).toBeInTheDocument();
    });

    it('shows another chat in the sandbox when given its process id', async () => {
        request.mockResolvedValue({ chats: [chat({ sandboxChats: [{ processId: 'queue_2', status: 'running' }] })] });
        render(<RemoteChatPane project={project} linkId="rc1" processId="queue_2" />);
        expect(await screen.findByTestId('chat-detail')).toHaveAttribute('data-task', 'queue_2');
    });

    it('reads a remote project\'s own sandbox chats through that server, without actions', async () => {
        const remoteProject = { ...project, baseUrl: 'http://devbox:4000', serverId: 'devbox' };
        request.mockResolvedValue({ chats: [chat({ serverId: 'local', serverLabel: 'devbox', baseUrl: undefined })] });
        render(<RemoteChatPane project={remoteProject} linkId="rc1" />);
        const detail = await screen.findByTestId('chat-detail');
        expect(detail).toHaveAttribute('data-base', 'http://devbox:4000');
        expect(detail).toHaveAttribute('data-sel', 'remote:devbox:sandbox-sb1');
        expect(detail).toHaveAttribute('data-owner-base', 'http://devbox:4000');
        expect(screen.queryByTestId('projects-sandbox-actions')).toBeNull();
    });

    it('applies a local sandbox to the project folders and shows each repo result', async () => {
        request.mockImplementation((path: string) => Promise.resolve(path.endsWith('/apply')
            ? { results: [{ name: 'app', outcome: 'applied', folder: 'app', commit: 'abcdef1234' }, { name: 'lib', outcome: 'conflict', folder: 'lib' }] }
            : { chats: [chat({ serverId: 'local', serverLabel: 'This computer', baseUrl: undefined })] }));
        render(<RemoteChatPane project={project} linkId="rc1" />);
        fireEvent.click(await screen.findByTestId('projects-sandbox-more'));
        fireEvent.click(await screen.findByTestId('projects-sandbox-apply'));
        const results = await screen.findByTestId('projects-sandbox-apply-results');
        expect(results).toHaveTextContent('Applied into app (abcdef1)');
        expect(results).toHaveTextContent('lib: conflicts with lib; nothing was changed');
        expect(request).toHaveBeenCalledWith('/repo-groups/group-a/remote-chats/rc1/apply', { method: 'POST', body: { mode: 'squash' } });
    });

    it('offers apply only for sandboxes on this computer', async () => {
        request.mockResolvedValue({ chats: [chat()] });
        render(<RemoteChatPane project={project} linkId="rc1" />);
        await screen.findByTestId('projects-sandbox-actions');
        fireEvent.click(screen.getByTestId('projects-sandbox-more'));
        expect(screen.getByTestId('projects-sandbox-close')).toBeInTheDocument();
        expect(screen.queryByTestId('projects-sandbox-apply')).toBeNull();
    });

    it('shows progress while the sandbox is prepared', async () => {
        request.mockResolvedValue({ chats: [chat({ state: 'preparing', processId: undefined })] });
        render(<RemoteChatPane project={project} linkId="rc1" />);
        expect(await screen.findByTestId('projects-remote-note')).toHaveTextContent('Making the sandbox on Build box…');
        expect(screen.queryByTestId('chat-detail')).toBeNull();
    });

    it('lets a failed chat be removed from the project, staying on the project and refreshing its lists', async () => {
        request.mockImplementation((_path: string, opts?: { method?: string }) =>
            Promise.resolve(opts?.method === 'DELETE' ? undefined : { chats: [chat({ state: 'failed', error: 'no access' })] }));
        render(<RemoteChatPane project={project} linkId="rc1" />);
        const changed = vi.fn();
        window.addEventListener('coc:remote-project-chats-changed', changed);
        fireEvent.click(await screen.findByTestId('projects-remote-forget'));
        await waitFor(() => expect(window.location.hash).toBe('#repos/group-a/project'));
        expect(changed).toHaveBeenCalledTimes(1);
        window.removeEventListener('coc:remote-project-chats-changed', changed);
        expect(request).toHaveBeenCalledWith('/repo-groups/group-a/remote-chats/rc1', { method: 'DELETE' });
    });

    it('opens pull requests on the remote and sums up the result, leaving out repos without commits', async () => {
        request.mockImplementation((path: string) => Promise.resolve(path.endsWith('/pr')
            ? { results: [{ name: 'app', outcome: 'created', url: 'https://github.com/o/app/pull/1' }, { name: 'lib', outcome: 'uncommitted' }, { name: 'kit', outcome: 'no-changes' }] }
            : { chats: [chat({ pullRequests: [{ name: 'app', url: 'https://github.com/o/app/pull/1' }] })] }));
        render(<RemoteChatPane project={project} linkId="rc1" />);
        const chip = await screen.findByTestId('projects-sandbox-pr-link');
        expect(chip).toHaveAttribute('href', 'https://github.com/o/app/pull/1');
        expect(chip).toHaveTextContent('app #1');
        expect(screen.getByTestId('projects-sandbox-pr')).toHaveTextContent('Update PRs');
        fireEvent.click(screen.getByTestId('projects-sandbox-pr'));
        const results = await screen.findByTestId('projects-sandbox-pr-results');
        expect(results).toHaveTextContent('Opened 1 pull request · lib has uncommitted changes; ask the chat to commit them');
        expect(results).not.toHaveTextContent('kit');
        // Something needs the user, so the line stays until dismissed.
        fireEvent.click(screen.getByTestId('projects-sandbox-result-dismiss'));
        expect(screen.queryByTestId('projects-sandbox-pr-results')).toBeNull();
        expect(request).toHaveBeenCalledWith('/sandboxes/sb1/pr', { method: 'POST', body: {} });
    });

    it('closing resolves the thread and parks the sandbox, keeping the chat in the project', async () => {
        request.mockImplementation((path: string) => Promise.resolve(path.endsWith('/park')
            ? { sandbox: { id: 'sb1', status: 'parked' } }
            : path.endsWith('/close-check') ? { running: [], waiting: [], repos: [] }
            : path.endsWith('/threads') ? { threadMarks: {} } : { chats: [chat({ chatStatus: 'completed' })] }));
        window.location.hash = '#repos/group-a/remote/rc1';
        render(<RemoteChatPane project={project} linkId="rc1" />);
        fireEvent.click(await screen.findByTestId('projects-sandbox-more'));
        fireEvent.click(await screen.findByTestId('projects-sandbox-close'));
        await waitFor(() => expect(request).toHaveBeenCalledWith('/repo-groups/group-a/threads', { method: 'POST', body: { threadId: 'sandbox:rc1', resolved: true } }));
        expect(request).toHaveBeenCalledWith('/sandboxes/sb1/park', { method: 'POST', body: {} });
        expect(screen.queryByTestId('sandbox-close-details')).toBeNull();
        expect(request).not.toHaveBeenCalledWith('/repo-groups/group-a/remote-chats/rc1', { method: 'DELETE' });
        expect(request).not.toHaveBeenCalledWith(expect.stringMatching(/^\/sandboxes\/sb1/), { method: 'DELETE' });
        expect(window.location.hash).toBe('#repos/group-a/remote/rc1');
    });

    it('asks first when the sandbox still has work running or outside a PR, and stops the chats on confirm', async () => {
        request.mockImplementation((path: string) => Promise.resolve(path.endsWith('/park')
            ? { sandbox: { id: 'sb1', status: 'parked' } }
            : path.endsWith('/close-check') ? {
                running: [{ processId: 'queue_1', title: 'Fix login', status: 'running' }],
                waiting: [{ processId: 'queue_2', title: 'Pick a name', questions: 1 }],
                repos: [{ name: 'app', uncommitted: true, unpushedCommits: 2 }],
            }
            : path.endsWith('/threads') ? { threadMarks: {} } : { chats: [chat()] }));
        render(<RemoteChatPane project={project} linkId="rc1" />);
        fireEvent.click(await screen.findByTestId('projects-sandbox-more'));
        fireEvent.click(await screen.findByTestId('projects-sandbox-close'));
        const dialog = await screen.findByTestId('sandbox-close-details');
        expect(dialog).toHaveTextContent('Still running: 1 chat');
        expect(dialog).toHaveTextContent('"Fix login" (running)');
        expect(dialog).toHaveTextContent('"Pick a name" (1 question)');
        expect(dialog).toHaveTextContent('app: uncommitted changes');
        expect(dialog).toHaveTextContent('app: 2 commits not pushed');
        expect(request).not.toHaveBeenCalledWith('/sandboxes/sb1/park', expect.anything());

        // Cancel leaves everything as it was.
        fireEvent.click(screen.getByTestId('sandbox-close-cancel'));
        await waitFor(() => expect(screen.queryByTestId('sandbox-close-details')).toBeNull());
        expect(request).not.toHaveBeenCalledWith('/sandboxes/sb1/park', expect.anything());

        fireEvent.click(screen.getByTestId('projects-sandbox-more'));
        fireEvent.click(await screen.findByTestId('projects-sandbox-close'));
        fireEvent.click(await screen.findByTestId('sandbox-close-confirm'));
        await waitFor(() => expect(request).toHaveBeenCalledWith('/sandboxes/sb1/park', { method: 'POST', body: { stopChats: true } }));
        await waitFor(() => expect(request).toHaveBeenCalledWith('/repo-groups/group-a/threads', { method: 'POST', body: { threadId: 'sandbox:rc1', resolved: true } }));
    });

    it('falls back to the listing on hosts without the close check', async () => {
        request.mockImplementation((path: string) => path.endsWith('/close-check')
            ? Promise.reject(new Error('404'))
            : Promise.resolve({ chats: [chat({ chatStatus: 'running' })] }));
        render(<RemoteChatPane project={project} linkId="rc1" />);
        fireEvent.click(await screen.findByTestId('projects-sandbox-more'));
        fireEvent.click(await screen.findByTestId('projects-sandbox-close'));
        expect(await screen.findByTestId('sandbox-close-running')).toHaveTextContent('"Fix login" (running)');
    });

    it('adds a repo the sandbox has not checked out from the ⋯ menu', async () => {
        request.mockImplementation((path: string) => Promise.resolve(path.endsWith('/repos')
            ? { repo: { name: 'kit', url: 'u', path: '/sb/kit', readOnly: false } }
            : { chats: [chat({ availableRepos: ['kit'] })] }));
        render(<RemoteChatPane project={project} linkId="rc1" />);
        fireEvent.click(await screen.findByTestId('projects-sandbox-more'));
        fireEvent.click(await screen.findByTestId('projects-sandbox-add-kit'));
        expect(await screen.findByTestId('projects-sandbox-add-results')).toHaveTextContent('Added kit');
        expect(request).toHaveBeenCalledWith('/sandboxes/sb1/repos', { method: 'POST', body: { repo: 'kit' } });
    });

    it('hides sandbox actions until the chat runs', async () => {
        request.mockResolvedValue({ chats: [chat({ state: 'preparing', processId: undefined })] });
        render(<RemoteChatPane project={project} linkId="rc1" />);
        await screen.findByTestId('projects-remote-note');
        expect(screen.queryByTestId('projects-sandbox-actions')).toBeNull();
    });

    it('says when the link is gone', async () => {
        request.mockResolvedValue({ chats: [] });
        render(<RemoteChatPane project={project} linkId="rc1" />);
        expect(await screen.findByText('This remote chat is not linked to the project any more.')).toBeInTheDocument();
    });
});

describe('RemoteChatPane in the thread panel header', () => {
    beforeEach(() => { request.mockReset(); window.location.hash = ''; });
    afterEach(() => { vi.unstubAllGlobals(); });

    /** The panel header row with its actions slot, `width` px wide. */
    function headerSlot(width: number): HTMLDivElement {
        const row = document.createElement('div');
        row.getBoundingClientRect = () => ({ width } as DOMRect);
        const slot = document.createElement('div');
        slot.dataset.testid = 'header-slot';
        row.appendChild(slot);
        document.body.appendChild(row);
        return slot;
    }

    it('puts the sandbox actions into the header row instead of a second row, without repeating the location', async () => {
        request.mockResolvedValue({ chats: [chat({ pullRequests: [{ name: 'app', url: 'https://github.com/o/app/pull/1' }] })] });
        const slot = headerSlot(800);
        render(<RemoteChatPane project={project} linkId="rc1" embedded headerActions={slot} />);
        await screen.findByTestId('chat-detail');
        expect(slot).toContainElement(screen.getByTestId('projects-sandbox-pr'));
        expect(slot).toContainElement(screen.getByTestId('projects-sandbox-pr-link'));
        expect(slot).toContainElement(screen.getByTestId('projects-sandbox-more'));
        expect(screen.queryByTestId('projects-remote-chat-location')).toBeNull();
        slot.parentElement?.remove();
    });

    it('folds Create PRs and the PR chips into the ⋯ menu when the header is narrow', async () => {
        vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
        request.mockResolvedValue({ chats: [chat({ pullRequests: [{ name: 'app', url: 'https://github.com/o/app/pull/1' }] })] });
        const slot = headerSlot(320);
        render(<RemoteChatPane project={project} linkId="rc1" embedded headerActions={slot} />);
        await screen.findByTestId('chat-detail');
        await waitFor(() => expect(screen.queryByTestId('projects-sandbox-pr')).toBeNull());
        expect(screen.queryByTestId('projects-sandbox-pr-link')).toBeNull();
        const open = vi.fn();
        vi.stubGlobal('open', open);
        fireEvent.click(screen.getByTestId('projects-sandbox-more'));
        expect(screen.getByTestId('projects-sandbox-pr')).toHaveTextContent('Update PRs');
        fireEvent.click(screen.getByTestId('projects-sandbox-pr-link'));
        expect(open).toHaveBeenCalledWith('https://github.com/o/app/pull/1', '_blank', 'noopener,noreferrer');
        slot.parentElement?.remove();
    });

    it('puts Remove from project into the header row for a failed chat', async () => {
        request.mockResolvedValue({ chats: [chat({ state: 'failed', error: 'no access' })] });
        const slot = headerSlot(800);
        render(<RemoteChatPane project={project} linkId="rc1" embedded headerActions={slot} />);
        expect(slot).toContainElement(await screen.findByTestId('projects-remote-forget'));
        expect(screen.queryByTestId('projects-remote-chat-location')).toBeNull();
        slot.parentElement?.remove();
    });
});

describe('summarizePullRequests / summarizeApply', () => {
    it('counts opened and updated PRs and never mentions repos without commits', () => {
        expect(summarizePullRequests([
            { name: 'a', outcome: 'created' }, { name: 'b', outcome: 'existing' }, { name: 'c', outcome: 'existing' }, { name: 'd', outcome: 'no-changes' },
        ])).toEqual({ done: 'Opened 1 pull request · Updated 2 pull requests', problems: [] });
        expect(summarizePullRequests([{ name: 'd', outcome: 'no-changes' }])).toEqual({ done: 'No changes to open a pull request for yet', problems: [] });
        expect(summarizePullRequests([{ name: 'a', outcome: 'failed', error: 'boom' }, { name: 'd', outcome: 'no-changes' }])).toEqual({ done: null, problems: ['a failed: boom'] });
    });

    it('sums up applying', () => {
        expect(summarizeApply([{ name: 'a', outcome: 'applied', folder: 'app' }, { name: 'b', outcome: 'no-changes' }])).toEqual({ done: 'Applied into app', problems: [] });
        expect(summarizeApply([{ name: 'a', outcome: 'applied' }, { name: 'b', outcome: 'applied' }]).done).toBe('Applied to 2 folders');
        expect(summarizeApply([{ name: 'b', outcome: 'no-changes' }])).toEqual({ done: 'No changes to apply yet', problems: [] });
    });
});

describe('SandboxActions result line', () => {
    beforeEach(() => { request.mockReset(); window.location.hash = ''; });

    afterEach(() => { vi.useRealTimers(); });

    it('fades on its own when nothing needs the user', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        request.mockImplementation((path: string) => Promise.resolve(path.endsWith('/pr')
            ? { results: [{ name: 'app', outcome: 'created' }, { name: 'kit', outcome: 'no-changes' }] }
            : { chats: [chat()] }));
        render(<RemoteChatPane project={project} linkId="rc1" />);
        fireEvent.click(await screen.findByTestId('projects-sandbox-pr'));
        expect(await screen.findByTestId('projects-sandbox-pr-results')).toHaveTextContent('Opened 1 pull request');
        expect(screen.queryByTestId('projects-sandbox-result-dismiss')).toBeNull();
        act(() => { vi.advanceTimersByTime(SANDBOX_RESULT_MS + 100); });
        expect(screen.queryByTestId('projects-sandbox-pr-results')).toBeNull();
    });
});

describe('applyOutcome', () => {
    it('describes each outcome', () => {
        expect(applyOutcome({ name: 'a', outcome: 'no-changes' })).toBe('no commits, skipped');
        expect(applyOutcome({ name: 'a', outcome: 'folder-dirty', folder: 'app' })).toContain('app has uncommitted changes');
        expect(applyOutcome({ name: 'a', outcome: 'no-folder' })).toContain('no folder');
        expect(applyOutcome({ name: 'a', outcome: 'failed', error: 'boom' })).toBe('failed: boom');
    });
});

describe('SandboxSetupEditor', () => {
    const members = [
        { workspaceId: 'ws-app', name: 'app', stale: false },
        { workspaceId: 'ws-docs', name: 'docs', stale: false },
    ];
    beforeEach(() => { request.mockReset(); });

    it('saves a setup command and copy list for one repo', async () => {
        request.mockResolvedValue({});
        const onChanged = vi.fn();
        render(<SandboxSetupEditor project={project} members={members} runOn={{ serverId: 'local' }} setup={undefined} onChanged={onChanged} />);
        expect(screen.queryByTestId('projects-sandbox-setup-save')).toBeNull();
        fireEvent.change(screen.getByLabelText('Setup command for app'), { target: { value: ' npm ci ' } });
        fireEvent.change(screen.getByLabelText('Files to copy for app'), { target: { value: '.env*, local-cache  .env*' } });
        fireEvent.click(screen.getByTestId('projects-sandbox-setup-save'));
        await waitFor(() => expect(request).toHaveBeenCalledWith('/repo-groups/group-a', {
            method: 'PATCH', body: { sandboxSetup: { 'ws-app': { command: 'npm ci', copy: ['.env*', 'local-cache'] } } },
        }));
        await waitFor(() => expect(onChanged).toHaveBeenCalled());
    });

    it('clears a repo setup when both fields are emptied', async () => {
        request.mockResolvedValue({});
        render(<SandboxSetupEditor project={project} members={members} runOn={{ serverId: 'local' }}
            setup={{ 'ws-docs': { command: 'make' } }} onChanged={() => {}} />);
        const input = screen.getByLabelText('Setup command for docs') as HTMLInputElement;
        expect(input.value).toBe('make');
        fireEvent.change(input, { target: { value: '' } });
        fireEvent.click(screen.getByTestId('projects-sandbox-setup-save'));
        await waitFor(() => expect(request).toHaveBeenCalledWith('/repo-groups/group-a', {
            method: 'PATCH', body: { sandboxSetup: { 'ws-docs': null } },
        }));
    });

    it('offers no copy list for a remote server', () => {
        render(<SandboxSetupEditor project={project} members={members} runOn={{ serverId: 'srv' }} setup={undefined} onChanged={() => {}} />);
        expect(screen.getAllByTestId('projects-sandbox-setup-command')).toHaveLength(2);
        expect(screen.queryByTestId('projects-sandbox-setup-copy')).toBeNull();
        expect(screen.getByTestId('projects-sandbox-setup')).toHaveTextContent('not copied to a remote server');
    });

    it('splits copy patterns on commas and spaces, without duplicates', () => {
        expect(parseCopyPatterns(' .env*, a/b  ,,c .env* ')).toEqual(['.env*', 'a/b', 'c']);
        expect(parseCopyPatterns('')).toEqual([]);
    });
});

describe('RemoteChatPane setup failures', () => {
    beforeEach(() => { request.mockReset(); window.location.hash = ''; });

    it('warns when a repo setup command failed, with its output', async () => {
        request.mockResolvedValue({ chats: [chat({ serverId: 'local', serverLabel: 'This computer', baseUrl: undefined, setupFailures: [{ name: 'app', output: 'npm ERR! boom' }] })] });
        render(<RemoteChatPane project={project} linkId="rc1" />);
        const warning = await screen.findByTestId('projects-sandbox-setup-failed');
        expect(warning).toHaveTextContent('Setup command failed in app');
        expect(warning).toHaveTextContent('npm ERR! boom');
    });
});
