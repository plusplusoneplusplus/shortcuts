import { requestNewChatFocus } from '../../../../src/react/features/chat/newChatFocus';
/**
 * Tests for running a local project's chats in remote sandboxes: the
 * "Run chats on" picker, the remote composer, the landing rows, the remote
 * chat pane, and the remote-chat route.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { create, type MessageInitShape } from '@bufbuild/protobuf';
import {
    SandboxApplyMode, SandboxApplyOutcome, SandboxApplyResultSchema, SandboxPullRequestOutcome, SandboxPullRequestResultSchema,
    SandboxState, SandboxThreadState, type SandboxThread, type SandboxThreadSchema,
} from '@plusplusoneplusplus/coc-api';
import { resetSandboxRpc, sandboxRpc, sandboxThread, ts } from '../../../helpers/sandbox-rpc';
import { projectRpcFake, resetProjectRpc } from '../../../helpers/project-rpc';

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
vi.mock('../../../../src/react/api/rpc', async (importOriginal) => {
    const { withSandboxRpc } = await import('../../../helpers/sandbox-rpc');
    const { withProjectRpc } = await import('../../../helpers/project-rpc');
    return withProjectRpc(withSandboxRpc(await importOriginal()));
});
vi.mock('../../../../src/react/features/chat/ChatDetail', async () => {
    const { useContext } = await import('react');
    const { WorkspaceOwnerContext } = await import('../../../../src/react/repos/workspaceOwnerContext');
    return {
        ChatDetail: (props: { taskId: string; workspaceId: string; sourceBaseUrl?: string; sourceSelectionId?: string; onOpenProcess?: (id: string) => void; workspaceClosed?: boolean }) => {
            // The owner context is what routes the chat's file previews and explorer reads.
            const owner = useContext(WorkspaceOwnerContext);
            return (
                <div data-testid="chat-detail" data-task={props.taskId} data-ws={props.workspaceId} data-closed={String(!!props.workspaceClosed)} data-base={props.sourceBaseUrl} data-sel={props.sourceSelectionId}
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
    NewThreadButton,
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
    runServerLabel,
} from '../../../../src/react/features/projects-shell/RemoteProjectChats';
import { resetRemoteConnectionStoreForTests, setRemoteServerStatuses } from '../../../../src/react/features/remote-shell/remoteConnectionStatus';
import { buildProjectSections, parseShellRoute, remoteChatHash } from '../../../../src/react/features/projects-shell/projectsModel';

const project = buildProjectSections([{ id: 'group-a', name: 'A', virtual: true }])[0].projects[0];

const REMOTE = 'http://remote:4000';

function chat(over: MessageInitShape<typeof SandboxThreadSchema> = {}): SandboxThread {
    return sandboxThread({
        id: 'rc1', projectId: 'group-a', serverId: 'srv', serverLabel: 'Build box', sandboxId: 'sb1',
        workspaceId: 'sandbox-sb1', title: 'Fix login', state: SandboxThreadState.STARTED, chatId: 'queue_1',
        createdAt: ts('2026-12-11T00:00:00Z'), updatedAt: ts('2026-12-11T00:00:00Z'), online: true,
        baseUrl: REMOTE, branch: 'coc/fix-login-sb1', sandboxState: SandboxState.READY,
        chatStatus: over.state !== undefined && over.state !== SandboxThreadState.STARTED ? '' : 'running',
        ...over,
    });
}

const listed = (...threads: SandboxThread[]) => sandboxRpc.listSandboxThreads.mockResolvedValue({ threads });
const prResult = (repo: string, outcome: SandboxPullRequestOutcome, extra: { url?: string; error?: string } = {}) =>
    create(SandboxPullRequestResultSchema, { repo, outcome, ...extra });
const applyResult = (repo: string, outcome: SandboxApplyOutcome, extra: { folder?: string; commit?: string; error?: string } = {}) =>
    create(SandboxApplyResultSchema, { repo, outcome, ...extra });

describe('remote chat routes', () => {
    it('round-trips the remote chat hash', () => {
        expect(parseShellRoute(remoteChatHash('group-a', 'rc1'))).toEqual({ kind: 'remote-chat', selectionId: 'group-a', linkId: 'rc1' });
        expect(parseShellRoute(remoteChatHash('group-a', 'rc1', 'queue_2'))).toEqual({ kind: 'remote-chat', selectionId: 'group-a', linkId: 'rc1', processId: 'queue_2' });
    });
});

describe('remoteChatNote / remoteChatLabel', () => {
    it('shows auto-detected skills skipped during sandbox creation', () => {
        expect(remoteChatNote(chat({ skillSnapshotWarning: 'Skipped unavailable auto-detected skills: /home/skill (EIO).' })))
            .toBe('Skipped unavailable auto-detected skills: /home/skill (EIO).');
        expect(remoteChatNote(chat({ state: SandboxThreadState.PREPARING, skillSnapshotWarning: 'Skipped skill: /home/skill (EIO).' })))
            .toBe('Making the sandbox on Build box… Skipped skill: /home/skill (EIO).');
    });
    it('adds the commits not pushed to the parked sandbox note', () => {
        const parked = chat({ sandboxState: SandboxState.PARKED, branch: 'coc/x', keptBranches: [], unpushedCommits: 1 });
        expect(remoteChatNote(parked)).toBe('The sandbox is closed; its work is kept on coc/x. 1 commit not pushed. Send a message to continue and it comes back.');
    });

    it('shows the current run after an earlier admission failure', () => {
        const completed = chat({ state: SandboxThreadState.FAILED, error: 'old failure', chatStatus: 'completed' });
        expect(remoteChatNote(completed)).toBeNull();
        expect(remoteChatLabel(completed)).toBe('completed');
    });
    it('explains each state', () => {
        expect(remoteChatNote(chat({ state: SandboxThreadState.PREPARING, chatStatus: '' }))).toBe('Making the sandbox on Build box…');
        expect(remoteChatNote(chat({ state: SandboxThreadState.FAILED, error: 'clone failed', chatStatus: '' }))).toBe('Could not start: clone failed');
        expect(remoteChatNote(chat({ state: SandboxThreadState.UNCERTAIN, chatStatus: '' }))).toMatch(/did not confirm/);
        expect(remoteChatNote(chat({ online: false }))).toBe('Build box is offline.');
        expect(remoteChatNote(chat({ sandboxState: SandboxState.REMOVED }))).toBe('The sandbox was deleted. Sending a message brings it back from its pushed branch, if it was pushed.');
        expect(remoteChatNote(chat({ sandboxState: SandboxState.PARKED, branch: 'coc/fix-1' }))).toBe('The sandbox is closed; its work is kept on coc/fix-1. Send a message to continue and it comes back.');
        expect(remoteChatNote(chat({ sandboxState: SandboxState.PARKED, branch: 'coc/fix-1', keptBranches: ['coc/item18b-page-watch'] }))).toBe('The sandbox is closed; its work is kept on coc/item18b-page-watch. Send a message to continue and it comes back.');
        expect(remoteChatNote(chat({ sandboxState: SandboxState.PARKED, branch: 'coc/fix-1', keptBranches: ['coc/fix-1', 'coc/next'] }))).toContain('kept on coc/fix-1, coc/next.');
        expect(remoteChatNote(chat())).toBeNull();
        // A started thread whose host didn't answer the listing comes without a URL: say so instead of a blank panel.
        expect(remoteChatNote(chat({ online: true, baseUrl: '' }))).toBe("Build box can't be reached right now. The thread shows here once it is back.");
        // A sandbox on this server is read here, with no URL.
        expect(remoteChatNote(chat({ serverId: 'local', online: false, baseUrl: '' }))).toBeNull();
        expect(remoteChatLabel(chat({ state: SandboxThreadState.PREPARING, chatStatus: '' }))).toBe('preparing');
        expect(remoteChatLabel(chat({ online: false }))).toBe('offline');
        expect(remoteChatLabel(chat())).toBe('running');
    });
});

describe('RunOnPicker', () => {
    beforeEach(() => { serversList.mockReset(); request.mockReset(); resetProjectRpc(); });

    it('lists this computer and remote servers, and saves the choice', async () => {
        serversList.mockResolvedValue([{ id: 'srv', label: 'Build box', status: 'online' }, { id: 'old', label: 'Old', status: 'offline' }]);
        request.mockResolvedValue({ id: 'group-a', name: 'A', members: [] });
        const onChanged = vi.fn();
        render(<RunOnPicker project={project} runServerId='' onChanged={onChanged} />);
        const select = screen.getByTestId('projects-run-on-select') as HTMLSelectElement;
        await waitFor(() => expect(select.disabled).toBe(false));
        expect([...select.options].map(o => o.textContent)).toEqual(['This computer, in sandboxes', 'This computer, in the project folders', 'Build box', 'Old (offline)']);
        expect(select.value).toBe('');
        fireEvent.change(select, { target: { value: 'srv' } });
        await waitFor(() => expect(onChanged).toHaveBeenCalled());
        expect(projectRpcFake.updateProject).toHaveBeenCalledWith({ project: { id: 'group-a', runServerId: 'srv' }, updateMask: { paths: ['run_server_id'] } }, undefined);
    });

    it('clears the choice and keeps an unknown server visible', async () => {
        serversList.mockResolvedValue([]);
        request.mockResolvedValue({});
        render(<RunOnPicker project={project} runServerId='gone' onChanged={() => {}} />);
        const select = screen.getByTestId('projects-run-on-select') as HTMLSelectElement;
        await waitFor(() => expect(select.disabled).toBe(false));
        expect(select.value).toBe('gone');
        expect([...select.options].map(o => o.textContent)).toContain('gone (not connected)');
        fireEvent.change(select, { target: { value: '' } });
        await waitFor(() => expect(projectRpcFake.updateProject).toHaveBeenCalledWith({ project: { id: 'group-a', runServerId: '' }, updateMask: { paths: ['run_server_id'] } }, undefined));
    });
});

describe('RunOnPicker with local sandboxes', () => {
    beforeEach(() => { serversList.mockReset(); request.mockReset(); resetProjectRpc(); });

    it('shows and saves this computer in sandboxes', async () => {
        serversList.mockResolvedValue([]);
        request.mockResolvedValue({});
        render(<RunOnPicker project={project} runServerId='' onChanged={() => {}} />);
        const select = screen.getByTestId('projects-run-on-select') as HTMLSelectElement;
        await waitFor(() => expect(select.disabled).toBe(false));
        fireEvent.change(select, { target: { value: 'local' } });
        await waitFor(() => expect(projectRpcFake.updateProject).toHaveBeenCalledWith({ project: { id: 'group-a', runServerId: 'local' }, updateMask: { paths: ['run_server_id'] } }, undefined));
    });

    it('does not mark local as an unknown server', async () => {
        serversList.mockResolvedValue([]);
        render(<RunOnPicker project={project} runServerId='local' onChanged={() => {}} />);
        const select = screen.getByTestId('projects-run-on-select') as HTMLSelectElement;
        await waitFor(() => expect(select.disabled).toBe(false));
        expect(select.value).toBe('local');
        expect([...select.options].map(o => o.textContent)).not.toContain('local (not connected)');
        expect(screen.getByTestId('projects-run-on')).toHaveTextContent('its own sandbox here');
    });
});

describe('RemoteComposer', () => {
    beforeEach(() => { request.mockReset(); resetProjectRpc(); resetSandboxRpc(); window.location.hash = ''; });

    it.each([375, 1280])('focuses the sandbox composer only above phone width (%ipx)', width => {
        vi.stubGlobal('innerWidth', width);
        try {
            render(<RemoteComposer project={project} serverLabel="Build box" />);
            act(() => requestNewChatFocus());
            if (width >= 768) expect(screen.getByTestId('projects-remote-input')).toHaveFocus();
            else expect(screen.getByTestId('projects-remote-input')).not.toHaveFocus();
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it('starts a remote chat and opens it', async () => {
        sandboxRpc.createSandboxThread.mockResolvedValue({ thread: chat({ state: SandboxThreadState.PREPARING, id: 'rc9' }) });
        render(<RemoteComposer project={project} serverId="bb" serverLabel="Build box" />);
        expect(screen.getByText('Build box, in its own new sandbox')).toBeInTheDocument();
        expect(screen.getByTestId('projects-run-on-status').getAttribute('title')).toBe('Build box: Connecting…');
        fireEvent.change(screen.getByTestId('projects-remote-input'), { target: { value: '  fix it  ' } });
        fireEvent.change(screen.getByTestId('projects-remote-mode'), { target: { value: 'ask' } });
        fireEvent.click(screen.getByTestId('projects-remote-send'));
        await waitFor(() => expect(window.location.hash).toBe('#repos/group-a/remote-chats/rc9'));
        expect(sandboxRpc.createSandboxThread).toHaveBeenCalledWith({ projectId: 'group-a', content: 'fix it', mode: 'ask' }, undefined);
    });

    it("names the server by its label before the project has a thread there", () => {
        resetRemoteConnectionStoreForTests();
        try {
            render(<RemoteComposer project={project} serverId="bb" serverLabel="bb" />);
            expect(screen.getByText('bb, in its own new sandbox')).toBeInTheDocument();
            act(() => { setRemoteServerStatuses([{ serverId: 'bb', label: 'Build box', status: 'online' }]); });
            expect(screen.getByText('Build box, in its own new sandbox')).toBeInTheDocument();
            expect(runServerLabel('bb', [])).toBe('Build box');
            expect(runServerLabel('cc', [])).toBe('cc');
        } finally {
            resetRemoteConnectionStoreForTests();
        }
    });

    it('shows the server error', async () => {
        sandboxRpc.createSandboxThread.mockRejectedValue(new Error('These repos have no URL: notes'));
        render(<RemoteComposer project={project} serverLabel="Build box" />);
        fireEvent.change(screen.getByTestId('projects-remote-input'), { target: { value: 'go' } });
        fireEvent.click(screen.getByTestId('projects-remote-send'));
        expect(await screen.findByRole('alert')).toHaveTextContent('These repos have no URL: notes');
    });

    it('links a skill forwarding failure to the skill', () => {
        render(<RemoteComposer project={project} serverLabel="Build box"
            externalError="Cannot forward skill: EIO. See skill: #skills/installed/google-flights" />);
        expect(screen.getByRole('link', { name: 'Open skill' })).toHaveAttribute('href', '#skills/installed/google-flights');
    });

    it('sends a picked image as bytes with the first message', async () => {
        sandboxRpc.createSandboxThread.mockResolvedValue({ thread: chat() });
        render(<RemoteComposer project={project} serverLabel="Build box" />);
        fireEvent.change(screen.getByLabelText('Attach images'), { target: { files: [new File(['png'], 'screen.png', { type: 'image/png' })] } });
        expect(await screen.findByAltText('screen.png')).toBeInTheDocument();
        fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'fix this' } });
        fireEvent.click(screen.getByTestId('projects-remote-send'));
        await waitFor(() => expect(sandboxRpc.createSandboxThread).toHaveBeenCalledWith({
            projectId: 'group-a', content: 'fix this', mode: 'autopilot',
            attachments: [{ name: 'screen.png', mimeType: 'image/png', sizeBytes: 3n, data: new Uint8Array([112, 110, 103]) }],
        }, undefined));
        await waitFor(() => expect(screen.queryByAltText('screen.png')).toBeNull());
    });

    it('pastes an image, keeps it after a refusal, and lets it be removed', async () => {
        sandboxRpc.createSandboxThread.mockRejectedValue(new Error('No capacity'));
        render(<RemoteComposer project={project} serverLabel="Build box" />);
        const file = new File(['png'], 'paste.png', { type: 'image/png' });
        fireEvent.paste(screen.getByLabelText('Message'), { clipboardData: { items: [{ kind: 'file', getAsFile: () => file }] } });
        expect(await screen.findByAltText('paste.png')).toBeInTheDocument();
        fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'fix this' } });
        fireEvent.click(screen.getByTestId('projects-remote-send'));
        expect(await screen.findByRole('alert')).toHaveTextContent('No capacity');
        expect(screen.getByAltText('paste.png')).toBeInTheDocument();
        fireEvent.click(screen.getByTitle('Remove paste.png'));
        expect(screen.queryByAltText('paste.png')).toBeNull();
    });

    it('shows attachment validation errors without adding the image', async () => {
        render(<RemoteComposer project={project} serverLabel="Build box" />);
        const file = new File(['png'], 'large.png', { type: 'image/png' });
        Object.defineProperty(file, 'size', { value: 11 * 1024 * 1024 });
        fireEvent.change(screen.getByLabelText('Attach images'), { target: { files: [file] } });
        expect(await screen.findByRole('alert')).toHaveTextContent('10 MB limit');
        expect(screen.queryByAltText('large.png')).toBeNull();
    });
});

describe('RemoteComposer keys', () => {
    beforeEach(() => { request.mockReset(); resetProjectRpc(); resetSandboxRpc(); window.location.hash = ''; });

    it('sends on Enter and keeps a new line on Shift+Enter', async () => {
        sandboxRpc.createSandboxThread.mockResolvedValue({ thread: chat({ id: 'rc9' }) });
        render(<RemoteComposer project={project} serverLabel="Build box" />);
        const input = screen.getByTestId('projects-remote-input');
        fireEvent.change(input, { target: { value: 'go' } });
        fireEvent.keyDown(input, { key: 'Enter', shiftKey: true });
        expect(sandboxRpc.createSandboxThread).not.toHaveBeenCalled();
        fireEvent.keyDown(input, { key: 'Enter' });
        await waitFor(() => expect(sandboxRpc.createSandboxThread).toHaveBeenCalledTimes(1));
    });
});

describe('NewThreadButton', () => {
    beforeEach(() => { request.mockReset(); resetProjectRpc(); resetSandboxRpc(); window.location.hash = ''; });

    const open = () => {
        const button = screen.getByRole('button', { name: 'New thread' });
        button.focus();
        fireEvent.click(button);
    };

    it('has a name and a tooltip, and opens the composer in a dialog', () => {
        render(<NewThreadButton project={project} serverId="bb" serverLabel="Build box" />);
        const button = screen.getByRole('button', { name: 'New thread' });
        expect(button).toHaveAttribute('title', expect.stringContaining('New thread'));
        open();
        expect(screen.getByTestId('projects-remote-input')).toBeInTheDocument();
        expect(screen.getByTestId('projects-remote-mode')).toBeInTheDocument();
        expect(screen.getByText('Build box, in its own new sandbox')).toBeInTheDocument();
    });

    it('puts the cursor in the message box on open and gives focus back to the button on close', () => {
        render(<NewThreadButton project={project} serverLabel="this computer" />);
        const button = screen.getByRole('button', { name: 'New thread' });
        open();
        expect(screen.getByTestId('projects-remote-input')).toHaveFocus();
        fireEvent.keyDown(document, { key: 'Escape' });
        expect(button).toHaveFocus();
    });

    it('starts a sandbox thread directly, opens it and tells the thread lists', async () => {
        sandboxRpc.createSandboxThread.mockResolvedValue({ thread: chat({ id: 'rc9' }) });
        const changed = vi.fn();
        window.addEventListener('coc:remote-project-chats-changed', changed);
        try {
            render(<NewThreadButton project={project} serverLabel="this computer" />);
            open();
            fireEvent.change(screen.getByTestId('projects-remote-input'), { target: { value: 'fix it' } });
            fireEvent.click(screen.getByTestId('projects-remote-send'));
            expect(screen.getByTestId('projects-remote-send')).toBeDisabled();
            fireEvent.click(screen.getByTestId('projects-remote-send'));
            await waitFor(() => expect(window.location.hash).toBe('#repos/group-a/remote-chats/rc9'));
            expect(sandboxRpc.createSandboxThread).toHaveBeenCalledTimes(1);
            expect(changed).toHaveBeenCalled();
            await waitFor(() => expect(screen.queryByTestId('projects-remote-input')).toBeNull());
        } finally {
            window.removeEventListener('coc:remote-project-chats-changed', changed);
        }
    });

    it('shows the refusal and keeps the text', async () => {
        sandboxRpc.createSandboxThread.mockRejectedValue(new Error('This server runs 4 sandboxes already'));
        render(<NewThreadButton project={project} serverLabel="Build box" />);
        open();
        fireEvent.change(screen.getByTestId('projects-remote-input'), { target: { value: 'fix it' } });
        fireEvent.click(screen.getByTestId('projects-remote-send'));
        expect(await screen.findByRole('alert')).toHaveTextContent('This server runs 4 sandboxes already');
        expect(screen.getByTestId('projects-remote-input')).toHaveValue('fix it');
    });

    it('closes on Esc and keeps the typed text for the next time', () => {
        render(<NewThreadButton project={project} serverLabel="Build box" />);
        open();
        fireEvent.change(screen.getByTestId('projects-remote-input'), { target: { value: 'half a thought' } });
        fireEvent.keyDown(document, { key: 'Escape' });
        expect(screen.queryByTestId('projects-remote-input')).toBeNull();
        expect(screen.getByRole('button', { name: 'New thread' })).toHaveFocus();
        open();
        expect(screen.getByTestId('projects-remote-input')).toHaveValue('half a thought');
    });

    it('keeps images when closed and scopes the draft to its project', async () => {
        const imageProject = { ...project, workspaceId: 'group-images', selectionId: 'group-images' };
        const { rerender } = render(<NewThreadButton project={imageProject} serverLabel="Build box" />);
        open();
        fireEvent.change(screen.getByLabelText('Attach images'), { target: { files: [new File(['png'], 'draft.png', { type: 'image/png' })] } });
        await screen.findByAltText('draft.png');
        fireEvent.keyDown(document, { key: 'Escape' });
        open();
        expect(await screen.findByAltText('draft.png')).toBeInTheDocument();
        rerender(<NewThreadButton project={project} serverLabel="Build box" />);
        expect(screen.queryByAltText('draft.png')).toBeNull();
        rerender(<NewThreadButton project={imageProject} serverLabel="Build box" />);
        expect(await screen.findByAltText('draft.png')).toBeInTheDocument();
    });

    function deferred<T>() {
        let resolve!: (v: T) => void; let reject!: (e: unknown) => void;
        const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
        return { promise, resolve, reject };
    }
    const sendThenClose = (text: string) => {
        open();
        fireEvent.change(screen.getByTestId('projects-remote-input'), { target: { value: text } });
        fireEvent.click(screen.getByTestId('projects-remote-send'));
        fireEvent.keyDown(document, { key: 'Escape' });
        expect(screen.queryByTestId('projects-remote-input')).toBeNull();
    };

    it('clears only sent images when a closed start succeeds', async () => {
        const d = deferred<{ thread: ReturnType<typeof chat> }>();
        sandboxRpc.createSandboxThread.mockReturnValue(d.promise);
        render(<NewThreadButton project={{ ...project, workspaceId: 'group-late-images' }} serverLabel="Build box" />);
        open();
        fireEvent.change(screen.getByLabelText('Attach images'), { target: { files: [new File(['one'], 'sent.png', { type: 'image/png' })] } });
        await screen.findByAltText('sent.png');
        fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'first' } });
        fireEvent.click(screen.getByTestId('projects-remote-send'));
        fireEvent.keyDown(document, { key: 'Escape' });
        open();
        fireEvent.change(screen.getByLabelText('Attach images'), { target: { files: [new File(['two'], 'next.png', { type: 'image/png' })] } });
        await screen.findByAltText('next.png');
        await act(async () => { d.resolve({ thread: chat() }); });
        expect(screen.queryByAltText('sent.png')).toBeNull();
        expect(await screen.findByAltText('next.png')).toBeInTheDocument();
        expect(screen.getByLabelText('Message')).toHaveValue('');
        expect(window.location.hash).toBe('');
    });

    it('keeps edits and new images made while the open dialog starts a thread', async () => {
        const d = deferred<{ thread: ReturnType<typeof chat> }>();
        sandboxRpc.createSandboxThread.mockReturnValue(d.promise);
        render(<NewThreadButton project={{ ...project, workspaceId: 'group-live-images' }} serverLabel="Build box" />);
        open();
        fireEvent.change(screen.getByLabelText('Attach images'), { target: { files: [new File(['one'], 'sent.png', { type: 'image/png' })] } });
        await screen.findByAltText('sent.png');
        fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'first' } });
        fireEvent.click(screen.getByTestId('projects-remote-send'));
        fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'next task' } });
        fireEvent.change(screen.getByLabelText('Attach images'), { target: { files: [new File(['two'], 'next.png', { type: 'image/png' })] } });
        await screen.findByAltText('next.png');
        await act(async () => { d.resolve({ thread: chat() }); });
        expect(screen.queryByLabelText('Message')).toBeNull();
        open();
        expect(screen.getByLabelText('Message')).toHaveValue('next task');
        expect(screen.queryByAltText('sent.png')).toBeNull();
        expect(await screen.findByAltText('next.png')).toBeInTheDocument();
    });

    it('does not open the new thread when the dialog was closed while it started, and keeps newer text', async () => {
        const d = deferred<{ thread: ReturnType<typeof chat> }>();
        sandboxRpc.createSandboxThread.mockReturnValue(d.promise);
        render(<NewThreadButton project={project} serverLabel="Build box" />);
        sendThenClose('first');
        open();
        expect(screen.getByTestId('projects-remote-send')).toBeDisabled();
        fireEvent.change(screen.getByTestId('projects-remote-input'), { target: { value: 'first, then more' } });
        fireEvent.keyDown(document, { key: 'Escape' });
        d.resolve({ thread: chat({ id: 'rc9' }) });
        await waitFor(() => expect(sandboxRpc.createSandboxThread).toHaveBeenCalledTimes(1));
        await Promise.resolve(); await Promise.resolve();
        expect(window.location.hash).toBe('');
        open();
        expect(screen.getByTestId('projects-remote-input')).toHaveValue('first, then more');
    });

    it('drops the sent text when nothing new was typed after closing', async () => {
        const d = deferred<{ thread: ReturnType<typeof chat> }>();
        sandboxRpc.createSandboxThread.mockReturnValue(d.promise);
        render(<NewThreadButton project={project} serverLabel="Build box" />);
        sendThenClose('only this');
        d.resolve({ thread: chat({ id: 'rc9' }) });
        await waitFor(() => { open(); expect(screen.getByTestId('projects-remote-input')).toHaveValue(''); });
        expect(window.location.hash).toBe('');
    });

    it('shows a refusal that comes after closing when the dialog opens again', async () => {
        const d = deferred<unknown>();
        sandboxRpc.createSandboxThread.mockReturnValue(d.promise);
        render(<NewThreadButton project={project} serverLabel="Build box" />);
        sendThenClose('keep me');
        d.reject(new Error('This server runs 4 sandboxes already'));
        await waitFor(() => { open(); expect(screen.getByRole('alert')).toHaveTextContent('This server runs 4 sandboxes already'); });
        expect(screen.getByTestId('projects-remote-input')).toHaveValue('keep me');
    });
});

describe('RemoteChatRows', () => {
    it('links each chat with its server badge', () => {
        render(<RemoteChatRows project={project} chats={[chat(), chat({ id: 'rc2', title: 'Other', state: SandboxThreadState.PREPARING })]} />);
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
    beforeEach(() => { request.mockReset(); resetProjectRpc(); resetSandboxRpc(); window.location.hash = ''; });

    it.each(['local', 'srv'])('keeps a restart on %s inside the owning project', async serverId => {
        listed(chat({ serverId, ...(serverId === 'local' ? { baseUrl: '' } : {}) }));
        render(<RemoteChatPane project={project} linkId="rc1" />);
        fireEvent.click(await screen.findByText('Open restarted chat'));
        expect(parseShellRoute(window.location.hash)).toEqual({ kind: 'remote-chat', selectionId: 'group-a', linkId: 'rc1', processId: 'queue_restart' });
    });

    it('lets an embedded host keep the restarted chat in its thread panel', async () => {
        listed(chat());
        const onOpenProcess = vi.fn();
        render(<RemoteChatPane project={project} linkId="rc1" embedded onOpenProcess={onOpenProcess} />);
        fireEvent.click(await screen.findByText('Open restarted chat'));
        expect(onOpenProcess).toHaveBeenCalledWith('queue_restart');
        expect(window.location.hash).toBe('');
    });

    it('shows a started chat from the remote server', async () => {
        listed(chat());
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
        expect(sandboxRpc.listSandboxThreads).toHaveBeenCalledWith({ projectId: 'group-a' }, undefined);
    });

    it('says the host is unreachable instead of showing a blank panel', async () => {
        // A host the listing names without its URL can't be read.
        listed(chat({ online: true, baseUrl: '' }));
        render(<RemoteChatPane project={project} linkId="rc1" embedded headerActions={document.createElement('div')} />);
        expect(await screen.findByTestId('projects-remote-note')).toHaveTextContent("Build box can't be reached right now.");
        expect(screen.queryByTestId('chat-detail')).toBeNull();
    });

    it('shows a local sandbox chat from this server, with its actions', async () => {
        listed(chat({ serverId: 'local', serverLabel: 'This computer', baseUrl: '' }));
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
        listed(chat({ sandboxChats: [{ chatId: 'queue_2', status: 'running' }] }));
        render(<RemoteChatPane project={project} linkId="rc1" processId="queue_2" />);
        expect(await screen.findByTestId('chat-detail')).toHaveAttribute('data-task', 'queue_2');
    });

    it('reads a remote project\'s own sandbox chats through that server, without actions', async () => {
        const remoteProject = { ...project, baseUrl: 'http://devbox:4000', serverId: 'devbox' };
        listed(chat({ serverId: 'local', serverLabel: 'devbox', baseUrl: '' }));
        render(<RemoteChatPane project={remoteProject} linkId="rc1" />);
        const detail = await screen.findByTestId('chat-detail');
        expect(detail).toHaveAttribute('data-base', 'http://devbox:4000');
        expect(detail).toHaveAttribute('data-sel', 'remote:devbox:sandbox-sb1');
        expect(detail).toHaveAttribute('data-owner-base', 'http://devbox:4000');
        expect(screen.queryByTestId('projects-sandbox-actions')).toBeNull();
    });

    it('applies a local sandbox to the project folders and shows each repo result', async () => {
        listed(chat({ serverId: 'local', serverLabel: 'This computer', baseUrl: '' }));
        sandboxRpc.applySandboxThread.mockResolvedValue({ results: [
            applyResult('app', SandboxApplyOutcome.APPLIED, { folder: 'app', commit: 'abcdef1234' }), applyResult('lib', SandboxApplyOutcome.CONFLICT, { folder: 'lib' }),
        ] });
        render(<RemoteChatPane project={project} linkId="rc1" />);
        fireEvent.click(await screen.findByTestId('projects-sandbox-more'));
        fireEvent.click(await screen.findByTestId('projects-sandbox-apply'));
        const results = await screen.findByTestId('projects-sandbox-apply-results');
        expect(results).toHaveTextContent('Applied into app (abcdef1)');
        expect(results).toHaveTextContent('lib: conflicts with lib; nothing was changed');
        expect(sandboxRpc.applySandboxThread).toHaveBeenCalledWith({ projectId: 'group-a', id: 'rc1', mode: SandboxApplyMode.SQUASH }, undefined);
    });

    it('offers apply only for sandboxes on this computer', async () => {
        listed(chat());
        render(<RemoteChatPane project={project} linkId="rc1" />);
        await screen.findByTestId('projects-sandbox-actions');
        fireEvent.click(screen.getByTestId('projects-sandbox-more'));
        expect(screen.getByTestId('projects-sandbox-close')).toBeInTheDocument();
        expect(screen.queryByTestId('projects-sandbox-apply')).toBeNull();
    });

    it('shows progress while the sandbox is prepared', async () => {
        listed(chat({ state: SandboxThreadState.PREPARING, chatId: '' }));
        render(<RemoteChatPane project={project} linkId="rc1" />);
        expect(await screen.findByTestId('projects-remote-note')).toHaveTextContent('Making the sandbox on Build box…');
        expect(screen.queryByTestId('chat-detail')).toBeNull();
    });

    it('lets a failed chat be removed from the project, staying on the project and refreshing its lists', async () => {
        listed(chat({ state: SandboxThreadState.FAILED, error: 'no access' }));
        render(<RemoteChatPane project={project} linkId="rc1" />);
        const changed = vi.fn();
        window.addEventListener('coc:remote-project-chats-changed', changed);
        fireEvent.click(await screen.findByTestId('projects-remote-forget'));
        await waitFor(() => expect(window.location.hash).toBe('#repos/group-a/project'));
        expect(changed).toHaveBeenCalledTimes(1);
        window.removeEventListener('coc:remote-project-chats-changed', changed);
        expect(sandboxRpc.deleteSandboxThread).toHaveBeenCalledWith({ projectId: 'group-a', id: 'rc1' }, undefined);
    });

    it('opens pull requests on the remote and sums up the result, leaving out repos without commits', async () => {
        listed(chat({ pullRequests: [{ repo: 'app', url: 'https://github.com/o/app/pull/1' }] }));
        sandboxRpc.createSandboxPullRequests.mockResolvedValue({ results: [
            prResult('app', SandboxPullRequestOutcome.CREATED, { url: 'https://github.com/o/app/pull/1' }),
            prResult('lib', SandboxPullRequestOutcome.UNCOMMITTED), prResult('kit', SandboxPullRequestOutcome.NO_CHANGES),
        ] });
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
        expect(sandboxRpc.createSandboxPullRequests).toHaveBeenCalledWith({ id: 'sb1' }, REMOTE);
    });

    it('closing resolves the thread and parks the sandbox, keeping the chat in the project', async () => {
        request.mockResolvedValue({ threadMarks: {} });
        listed(chat({ chatStatus: 'completed' }));
        sandboxRpc.getSandbox.mockResolvedValue({ closeCheck: { running: [], waiting: [], repos: [] } });
        window.location.hash = '#repos/group-a/remote/rc1';
        render(<RemoteChatPane project={project} linkId="rc1" />);
        fireEvent.click(await screen.findByTestId('projects-sandbox-more'));
        fireEvent.click(await screen.findByTestId('projects-sandbox-close'));
        await waitFor(() => expect(projectRpcFake.updateProject).toHaveBeenCalledWith({ project: { id: 'group-a', threadMarks: { 'sandbox:rc1': { resolved: true } } }, updateMask: { paths: ['thread_marks'] } }, undefined));
        expect(sandboxRpc.getSandbox).toHaveBeenCalledWith({ id: 'sb1', closeCheck: true }, REMOTE);
        expect(sandboxRpc.updateSandbox).toHaveBeenCalledWith({ sandbox: { id: 'sb1', state: SandboxState.PARKED }, updateMask: { paths: ['state'] }, stopChats: false }, REMOTE);
        expect(screen.queryByTestId('sandbox-close-details')).toBeNull();
        expect(sandboxRpc.deleteSandboxThread).not.toHaveBeenCalled();
        expect(window.location.hash).toBe('#repos/group-a/remote/rc1');
    });

    it('asks first when the sandbox still has work running or outside a PR, and stops the chats on confirm', async () => {
        request.mockResolvedValue({ threadMarks: {} });
        listed(chat());
        sandboxRpc.getSandbox.mockResolvedValue({ closeCheck: {
            running: [{ chatId: 'queue_1', title: 'Fix login', status: 'running' }],
            waiting: [{ chatId: 'queue_2', title: 'Pick a name', pendingQuestions: 1 }],
            repos: [{ name: 'app', uncommitted: true, unpushedCommits: 2 }],
        } });
        render(<RemoteChatPane project={project} linkId="rc1" />);
        fireEvent.click(await screen.findByTestId('projects-sandbox-more'));
        fireEvent.click(await screen.findByTestId('projects-sandbox-close'));
        const dialog = await screen.findByTestId('sandbox-close-details');
        expect(dialog).toHaveTextContent('Still running: 1 chat');
        expect(dialog).toHaveTextContent('"Fix login" (running)');
        expect(dialog).toHaveTextContent('"Pick a name" (1 question)');
        expect(dialog).toHaveTextContent('app: uncommitted changes');
        expect(dialog).toHaveTextContent('app: 2 commits not pushed');
        expect(sandboxRpc.updateSandbox).not.toHaveBeenCalled();

        // Cancel leaves everything as it was.
        fireEvent.click(screen.getByTestId('sandbox-close-cancel'));
        await waitFor(() => expect(screen.queryByTestId('sandbox-close-details')).toBeNull());
        expect(sandboxRpc.updateSandbox).not.toHaveBeenCalled();

        fireEvent.click(screen.getByTestId('projects-sandbox-more'));
        fireEvent.click(await screen.findByTestId('projects-sandbox-close'));
        fireEvent.click(await screen.findByTestId('sandbox-close-confirm'));
        await waitFor(() => expect(sandboxRpc.updateSandbox).toHaveBeenCalledWith({ sandbox: { id: 'sb1', state: SandboxState.PARKED }, updateMask: { paths: ['state'] }, stopChats: true }, REMOTE));
        await waitFor(() => expect(projectRpcFake.updateProject).toHaveBeenCalledWith({ project: { id: 'group-a', threadMarks: { 'sandbox:rc1': { resolved: true } } }, updateMask: { paths: ['thread_marks'] } }, undefined));
    });

    it('falls back to the listing on hosts without the close check', async () => {
        listed(chat({ chatStatus: 'running' }));
        sandboxRpc.getSandbox.mockRejectedValue(new Error('404'));
        render(<RemoteChatPane project={project} linkId="rc1" />);
        fireEvent.click(await screen.findByTestId('projects-sandbox-more'));
        fireEvent.click(await screen.findByTestId('projects-sandbox-close'));
        expect(await screen.findByTestId('sandbox-close-running')).toHaveTextContent('"Fix login" (running)');
    });

    it('adds a repo the sandbox has not checked out from the ⋯ menu', async () => {
        listed(chat({ availableRepos: ['kit'] }));
        sandboxRpc.getSandbox.mockResolvedValue({ sandbox: { id: 'sb1', repos: ['app'] } });
        sandboxRpc.updateSandbox.mockResolvedValue({ sandbox: { id: 'sb1', repos: ['app', 'kit'], repoDetails: [{ name: 'kit', url: 'u', path: '/sb/kit', readOnly: false }] } });
        render(<RemoteChatPane project={project} linkId="rc1" />);
        fireEvent.click(await screen.findByTestId('projects-sandbox-more'));
        fireEvent.click(await screen.findByTestId('projects-sandbox-add-kit'));
        expect(await screen.findByTestId('projects-sandbox-add-results')).toHaveTextContent('Added kit');
        expect(sandboxRpc.updateSandbox).toHaveBeenCalledWith({ sandbox: { id: 'sb1', repos: ['app', 'kit'] }, updateMask: { paths: ['repos'] } }, REMOTE);
    });

    it('restores a closed sandbox from its kept branch', async () => {
        listed(chat({ sandboxState: SandboxState.PARKED }));
        render(<RemoteChatPane project={project} linkId="rc1" />);
        fireEvent.click(await screen.findByTestId('projects-sandbox-restore'));
        await waitFor(() => expect(sandboxRpc.updateSandbox).toHaveBeenCalledWith({ sandbox: { id: 'sb1', state: SandboxState.READY }, updateMask: { paths: ['state'] } }, REMOTE));
    });

    it.each([[SandboxState.PARKED, 'true'], [SandboxState.READY, 'false']])('tells the chat whether its workspace is closed (sandbox state %s)', async (sandboxState, closed) => {
        listed(chat({ sandboxState }));
        render(<RemoteChatPane project={project} linkId="rc1" />);
        expect((await screen.findByTestId('chat-detail')).getAttribute('data-closed')).toBe(closed);
    });

    it('hides sandbox actions until the chat runs', async () => {
        listed(chat({ state: SandboxThreadState.PREPARING, chatId: '' }));
        render(<RemoteChatPane project={project} linkId="rc1" />);
        await screen.findByTestId('projects-remote-note');
        expect(screen.queryByTestId('projects-sandbox-actions')).toBeNull();
    });

    it('says when the link is gone', async () => {
        listed();
        render(<RemoteChatPane project={project} linkId="rc1" />);
        expect(await screen.findByText('This remote chat is not linked to the project any more.')).toBeInTheDocument();
    });
});

describe('RemoteChatPane in the thread panel header', () => {
    beforeEach(() => { request.mockReset(); resetProjectRpc(); resetSandboxRpc(); window.location.hash = ''; });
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
        listed(chat({ pullRequests: [{ repo: 'app', url: 'https://github.com/o/app/pull/1' }] }));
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
        listed(chat({ pullRequests: [{ repo: 'app', url: 'https://github.com/o/app/pull/1' }] }));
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

    it('offers no Start again for a lost chat without a saved brief, and lets the user copy its title', async () => {
        const error = "Its chat queue_1 is not on box any more (lost, for example in a server restart). Its brief was not saved, so it can't be started again from here. Use Remove from project.";
        listed(chat({ chatLost: true, chatStatus: 'failed', error, title: 'Replace the adapters' }));
        const writeText = vi.fn();
        Object.assign(navigator, { clipboard: { writeText } });
        render(<RemoteChatPane project={project} linkId="rc1" />);
        expect(await screen.findByTestId('projects-remote-note')).toHaveTextContent("can't be started again from here");
        expect(screen.getByTestId('projects-remote-forget')).toBeTruthy();
        expect(screen.queryByTestId('projects-remote-start-again')).toBeNull();
        fireEvent.click(screen.getByTestId('projects-remote-lost-brief-copy'));
        expect(writeText).toHaveBeenCalledWith('Replace the adapters');
    });

    it('puts Remove from project into the header row for a failed chat', async () => {
        listed(chat({ state: SandboxThreadState.FAILED, error: 'no access' }));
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
            prResult('a', SandboxPullRequestOutcome.CREATED), prResult('b', SandboxPullRequestOutcome.EXISTING), prResult('c', SandboxPullRequestOutcome.EXISTING), prResult('d', SandboxPullRequestOutcome.NO_CHANGES),
        ])).toEqual({ done: 'Opened 1 pull request · Updated 2 pull requests', problems: [] });
        expect(summarizePullRequests([prResult('d', SandboxPullRequestOutcome.NO_CHANGES)])).toEqual({ done: 'No changes to open a pull request for yet', problems: [] });
        expect(summarizePullRequests([prResult('a', SandboxPullRequestOutcome.FAILED, { error: 'boom' }), prResult('d', SandboxPullRequestOutcome.NO_CHANGES)])).toEqual({ done: null, problems: ['a failed: boom'] });
    });

    it('sums up applying', () => {
        expect(summarizeApply([applyResult('a', SandboxApplyOutcome.APPLIED, { folder: 'app' }), applyResult('b', SandboxApplyOutcome.NO_CHANGES)])).toEqual({ done: 'Applied into app', problems: [] });
        expect(summarizeApply([applyResult('a', SandboxApplyOutcome.APPLIED), applyResult('b', SandboxApplyOutcome.APPLIED)]).done).toBe('Applied to 2 folders');
        expect(summarizeApply([applyResult('b', SandboxApplyOutcome.NO_CHANGES)])).toEqual({ done: 'No changes to apply yet', problems: [] });
    });
});

describe('SandboxActions result line', () => {
    beforeEach(() => { request.mockReset(); resetProjectRpc(); resetSandboxRpc(); window.location.hash = ''; });

    afterEach(() => { vi.useRealTimers(); });

    it('fades on its own when nothing needs the user', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        listed(chat());
        sandboxRpc.createSandboxPullRequests.mockResolvedValue({ results: [prResult('app', SandboxPullRequestOutcome.CREATED), prResult('kit', SandboxPullRequestOutcome.NO_CHANGES)] });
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
        expect(applyOutcome(applyResult('a', SandboxApplyOutcome.NO_CHANGES))).toBe('no commits, skipped');
        expect(applyOutcome(applyResult('a', SandboxApplyOutcome.FOLDER_DIRTY, { folder: 'app' }))).toContain('app has uncommitted changes');
        expect(applyOutcome(applyResult('a', SandboxApplyOutcome.NO_FOLDER))).toContain('no folder');
        expect(applyOutcome(applyResult('a', SandboxApplyOutcome.FAILED, { error: 'boom' }))).toBe('failed: boom');
    });
});

describe('SandboxSetupEditor', () => {
    const members = [
        { id: 'ws-app', name: 'app', missing: false },
        { id: 'ws-docs', name: 'docs', missing: false },
    ];
    beforeEach(() => { request.mockReset(); resetProjectRpc(); });

    it('saves a setup command and copy list for one repo', async () => {
        request.mockResolvedValue({});
        const onChanged = vi.fn();
        render(<SandboxSetupEditor project={project} members={members} runServerId='local' setup={undefined} onChanged={onChanged} />);
        expect(screen.queryByTestId('projects-sandbox-setup-save')).toBeNull();
        fireEvent.change(screen.getByLabelText('Setup command for app'), { target: { value: ' npm ci ' } });
        fireEvent.change(screen.getByLabelText('Files to copy for app'), { target: { value: '.env*, local-cache  .env*' } });
        fireEvent.click(screen.getByTestId('projects-sandbox-setup-save'));
        await waitFor(() => expect(projectRpcFake.updateProject).toHaveBeenCalledWith({ project: { id: 'group-a', sandboxSetup: { 'ws-app': { command: 'npm ci', copy: ['.env*', 'local-cache'] } } }, updateMask: { paths: ['sandbox_setup'] } }, undefined));
        await waitFor(() => expect(onChanged).toHaveBeenCalled());
    });

    it('clears a repo setup when both fields are emptied', async () => {
        request.mockResolvedValue({});
        render(<SandboxSetupEditor project={project} members={members} runServerId='local'
            setup={{ 'ws-docs': { command: 'make' } }} onChanged={() => {}} />);
        const input = screen.getByLabelText('Setup command for docs') as HTMLInputElement;
        expect(input.value).toBe('make');
        fireEvent.change(input, { target: { value: '' } });
        fireEvent.click(screen.getByTestId('projects-sandbox-setup-save'));
        await waitFor(() => expect(projectRpcFake.updateProject).toHaveBeenCalledWith({ project: { id: 'group-a', sandboxSetup: { 'ws-docs': {} } }, updateMask: { paths: ['sandbox_setup'] } }, undefined));
    });

    it('offers no copy list for a remote server', () => {
        render(<SandboxSetupEditor project={project} members={members} runServerId='srv' setup={undefined} onChanged={() => {}} />);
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
    beforeEach(() => { request.mockReset(); resetProjectRpc(); resetSandboxRpc(); window.location.hash = ''; });

    it('warns when a repo setup command failed, with its output', async () => {
        listed(chat({ serverId: 'local', serverLabel: 'This computer', baseUrl: '', setupFailures: [{ repo: 'app', output: 'npm ERR! boom' }] }));
        render(<RemoteChatPane project={project} linkId="rc1" />);
        const warning = await screen.findByTestId('projects-sandbox-setup-failed');
        expect(warning).toHaveTextContent('Setup command failed in app');
        expect(warning).toHaveTextContent('npm ERR! boom');
    });
});
