/**
 * The Threads tab says "No threads in this project yet." only once the chat
 * list has really loaded empty. Before that it shows Loading, and a failed
 * first read shows the error with Retry.
 */

import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { useEffect } from 'react';
import type { SandboxThread } from '@plusplusoneplusplus/coc-api';
import { sandboxThread, ts } from '../../../helpers/sandbox-rpc';
import type { ShellProject } from '../../../../src/react/features/projects-shell/projectsModel';

vi.mock('../../../../src/react/repos/repoGroupService', async importOriginal => ({
    ...(await importOriginal<object>()),
    // A proto Project: adoptedAt is a Timestamp.
    getRepoGroup: vi.fn().mockResolvedValue({ id: 'group-p', name: 'Platform', repos: [], adoptedAt: { seconds: BigInt(Date.UTC(2026, 11, 1) / 1000), nanos: 0 } }),
    updateProjectThreads: vi.fn().mockResolvedValue({}),
}));
const sandboxChats = vi.hoisted(() => ({ current: null as SandboxThread[] | null }));
const chatMount = vi.hoisted(() => vi.fn());
vi.mock('../../../../src/react/features/projects-shell/RemoteProjectChats', async importOriginal => ({
    ...(await importOriginal<object>()),
    useRemoteProjectChats: () => ({ chats: sandboxChats.current, error: null, reload: vi.fn() }),
    RemoteChatPane: ({ processId, onOpenProcess }: any) => <button data-testid="restart-sandbox" data-task={processId} onClick={() => onOpenProcess('queue_restart')}>Restart sandbox</button>,
}));
vi.mock('../../../../src/react/features/projects-shell/ArtifactStrip', () => ({
    useArtifacts: () => [],
    ArtifactStrip: () => null,
}));
vi.mock('../../../../src/react/features/projects-shell/useSeenMap', () => ({ useSeenMap: () => null }));
vi.mock('../../../../src/react/features/projects-shell/useThreadPrBindings', () => ({ useThreadPrBindings: () => new Map() }));
vi.mock('../../../../src/react/features/chat/ChatDetail', async () => {
    const { useChatHeaderAccessory } = await import('../../../../src/react/features/chat/ChatHeaderExtraActions');
    return { ChatDetail: ({ taskId, workspaceId, onOpenProcess, unavailableAction, onHeaderMetadataChange }: any) => {
        useEffect(() => {
            chatMount(taskId);
            let active = true;
            if (taskId === 'queue_unlisted') void Promise.resolve().then(() => {
                if (active) onHeaderMetadataChange?.({ metadataProcess: { title: 'Unlisted chat', status: 'completed' }, turnsCount: 1, isPending: false });
            });
            return () => { active = false; };
        }, [taskId, onHeaderMetadataChange]);
        return <>{useChatHeaderAccessory()}<button data-testid="restart-local" data-task={taskId} data-ws={workspaceId} onClick={() => onOpenProcess('queue_restart')}>Restart local</button>
            {unavailableAction && <button data-testid="unavailable-close" onClick={unavailableAction.onClick}>Close</button>}</>;
    } };
});

import { AppProvider } from '../../../../src/react/contexts/AppContext';
import { ProjectView, ThreadsPane, type ChatsLoad } from '../../../../src/react/features/projects-shell/ProjectView';
import { buildChats } from '../../../../src/react/features/projects-shell/projectsModel';

const project: ShellProject = { selectionId: 'group-p', workspaceId: 'group-p', name: 'Platform', kind: 'group', icon: 'code', color: 'blue' };
const scope = { kind: 'project' as const, project };
const chats = buildChats([{ id: 'c1', workspaceId: 'group-p', title: 'Fix the build', startTime: '2026-12-01T00:00:00Z' }] as never);
const load = (over: Partial<ChatsLoad> = {}): ChatsLoad => ({ loaded: true, error: null, retry: vi.fn(), ...over });

describe('ThreadsPane load states', () => {
    it('shows the normal thread header and back action for an unlisted chat', async () => {
        sandboxChats.current = [];
        window.location.hash = '#repos/group-p/chats?thread=queue_unlisted';
        render(<ThreadsPane scope={scope} chats={[]} chatsLoad={load()} taskId={null} />);
        expect(await screen.findByText('Unlisted chat')).toBeTruthy();
        expect(screen.getByTestId('projects-panel-open-full')).toHaveAttribute('href', '#repos/group-p/chats/queue_unlisted');
        fireEvent.click(screen.getByTestId('projects-panel-back'));
        await waitFor(() => expect(window.location.hash).toBe('#repos/group-p/chats'));
        await waitFor(() => expect(screen.queryByTestId('projects-panel-thread')).toBeNull());
        sandboxChats.current = null;
    });

    it('waits for the non-group chat list before mounting a linked thread', async () => {
        chatMount.mockClear();
        window.location.hash = '#repos/global-workspace-00/chats/root?thread=child';
        const globalScope = { kind: 'global' as const };
        const { rerender } = render(<ThreadsPane scope={globalScope} chats={[]} chatsLoad={load({ loaded: false })} taskId="root" />);
        expect(screen.queryByTestId('restart-local')).toBeNull();
        expect(chatMount).not.toHaveBeenCalled();
        const linkedChats = buildChats([
            { id: 'root', workspaceId: 'global-workspace-00', title: 'Root' },
            { id: 'child', workspaceId: 'global-workspace-00', parentProcessId: 'root', title: 'Listed child' },
        ]);
        rerender(<ThreadsPane scope={globalScope} chats={linkedChats} chatsLoad={load()} taskId="root" />);
        await waitFor(() => expect(screen.getByTestId('projects-panel-thread-title')).toHaveTextContent('Listed child'));
        expect(chatMount.mock.calls.filter(([id]) => id === 'child')).toHaveLength(1);
    });

    it('opens an unlisted thread if the chat list fails', async () => {
        window.location.hash = '#repos/global-workspace-00/chats/root?thread=child';
        render(<ThreadsPane scope={{ kind: 'global' }} chats={[]} chatsLoad={load({ loaded: false, error: 'timed out' })} taskId="root" />);
        expect((await screen.findByTestId('restart-local')).getAttribute('data-task')).toBe('child');
    });

    it('opens an unlisted linked chat and closes it without the thread parameter', async () => {
        sandboxChats.current = [];
        window.location.hash = '#repos/group-p/chats?thread=queue_missing';
        render(<ThreadsPane scope={scope} chats={[]} chatsLoad={load()} taskId={null} />);
        expect((await screen.findByTestId('restart-local')).getAttribute('data-task')).toBe('queue_missing');
        fireEvent.click(screen.getByTestId('unavailable-close'));
        await waitFor(() => expect(window.location.hash).toBe('#repos/group-p/chats'));
        sandboxChats.current = null;
    });

    it('shows Loading, not the empty message, while the first read is out', () => {
        render(<ThreadsPane scope={scope} chats={[]} chatsLoad={load({ loaded: false })} taskId={null} />);
        expect(screen.getByTestId('projects-panel-threads-loading').textContent).toBe('Loading…');
        expect(screen.queryByText('No threads in this project yet.')).toBeNull();
    });

    it('shows the empty message once the read came back with no chats', () => {
        render(<ThreadsPane scope={scope} chats={[]} chatsLoad={load()} taskId={null} />);
        expect(screen.getByTestId('projects-panel-threads').textContent).toBe('No threads in this project yet.');
        expect(screen.queryByTestId('projects-panel-threads-loading')).toBeNull();
    });

    it('moves from Loading to the list when the delayed read lands', () => {
        const { rerender } = render(<ThreadsPane scope={scope} chats={[]} chatsLoad={load({ loaded: false })} taskId={null} />);
        expect(screen.getByTestId('projects-panel-threads-loading')).toBeTruthy();
        rerender(<ThreadsPane scope={scope} chats={chats} chatsLoad={load()} taskId={null} />);
        expect(screen.getByText('Fix the build')).toBeTruthy();
        expect(screen.queryByTestId('projects-panel-threads-loading')).toBeNull();
        expect(screen.queryByText('No threads in this project yet.')).toBeNull();
    });

    it('shows a failed first read with Retry instead of the empty message', () => {
        const retry = vi.fn();
        render(<ThreadsPane scope={scope} chats={[]} chatsLoad={load({ loaded: false, error: 'timed out', retry })} taskId={null} />);
        expect(screen.getByRole('alert').textContent).toBe('timed out');
        expect(screen.queryByText('No threads in this project yet.')).toBeNull();
        fireEvent.click(screen.getByTestId('projects-panel-threads-retry'));
        expect(retry).toHaveBeenCalledTimes(1);
    });

    it('keeps the loaded list when a later refresh fails', () => {
        render(<ThreadsPane scope={scope} chats={chats} chatsLoad={load({ error: 'timed out' })} taskId={null} />);
        expect(screen.getByText('Fix the build')).toBeTruthy();
        expect(screen.queryByTestId('projects-panel-threads-error')).toBeNull();
    });
});

describe('ThreadsPane restart ownership', () => {
    it.each([false, true])('keeps a restart in the project thread panel (sandbox: %s)', async sandbox => {
        window.location.hash = '#repos/group-p/chats/orchestrator';
        sandboxChats.current = sandbox ? [sandboxThread({ id: 'link', projectId: 'group-p', serverId: 'local', workspaceId: 'sandbox-hidden',
            title: 'Sandbox failure', chatId: 'queue_failed', chatStatus: 'failed',
            online: true, createdAt: ts('2026-12-12T00:00:00Z'), updatedAt: ts('2026-12-12T00:00:00Z'),
        })] : null;
        const local = buildChats([{ id: 'failed', workspaceId: 'member-repo', title: 'Local failure', status: 'failed', activityAt: '2026-12-12T00:00:00Z' }]);
        render(<ThreadsPane scope={scope} chats={sandbox ? [] : local} taskId={null} />);
        fireEvent.click(await screen.findByTestId('projects-panel-thread-row'));
        const button = await screen.findByTestId(sandbox ? 'restart-sandbox' : 'restart-local');
        fireEvent.click(button);
        await waitFor(() => {
            expect(screen.getByTestId(sandbox ? 'restart-sandbox' : 'restart-local')).toHaveAttribute('data-task', 'queue_restart');
        });
        expect(window.location.hash).toContain('#repos/group-p/chats/orchestrator');
        expect(window.location.hash).not.toContain('#repos/sandbox-hidden');
        if (!sandbox) expect(screen.getByTestId('restart-local')).toHaveAttribute('data-ws', 'member-repo');
        sandboxChats.current = null;
    });
});


it('keeps the run-location accessory and project restart navigation together', async () => {
    window.location.hash = '#repos/group-p/chats/failed';
    render(<AppProvider><ProjectView scope={scope} chats={[]} taskId="failed" choices={[]} /></AppProvider>);
    expect(screen.getByTestId('chat-header-location')).toBeTruthy();
    fireEvent.click(screen.getByTestId('restart-local'));
    expect(window.location.hash).toBe('#repos/group-p/chats/queue_restart');
});
