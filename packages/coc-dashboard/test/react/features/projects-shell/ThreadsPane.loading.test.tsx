/**
 * The Threads tab says "No threads in this project yet." only once the chat
 * list has really loaded empty. Before that it shows Loading, and a failed
 * first read shows the error with Retry.
 */

import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import type { ShellProject } from '../../../../src/react/features/projects-shell/projectsModel';

vi.mock('../../../../src/react/repos/repoGroupService', async importOriginal => ({
    ...(await importOriginal<object>()),
    getRepoGroup: vi.fn().mockResolvedValue({ id: 'group-p', name: 'Platform', members: [], adoptedAt: '2026-12-01T00:00:00Z' }),
    updateProjectThreads: vi.fn().mockResolvedValue({}),
}));
vi.mock('../../../../src/react/features/projects-shell/RemoteProjectChats', async importOriginal => ({
    ...(await importOriginal<object>()),
    useRemoteProjectChats: () => ({ chats: null, error: null, reload: vi.fn() }),
}));
vi.mock('../../../../src/react/features/projects-shell/ArtifactStrip', () => ({
    useArtifacts: () => [],
    ArtifactStrip: () => null,
}));
vi.mock('../../../../src/react/features/projects-shell/useSeenMap', () => ({ useSeenMap: () => null }));
vi.mock('../../../../src/react/features/projects-shell/useThreadPrBindings', () => ({ useThreadPrBindings: () => new Map() }));
vi.mock('../../../../src/react/features/chat/ChatDetail', () => ({ ChatDetail: () => null }));

import { ThreadsPane, type ChatsLoad } from '../../../../src/react/features/projects-shell/ProjectView';
import { buildChats } from '../../../../src/react/features/projects-shell/projectsModel';

const project: ShellProject = { selectionId: 'group-p', workspaceId: 'group-p', name: 'Platform', kind: 'group', icon: 'code', color: 'blue' };
const scope = { kind: 'project' as const, project };
const chats = buildChats([{ id: 'c1', workspaceId: 'group-p', title: 'Fix the build', startTime: '2026-12-01T00:00:00Z' }] as never);
const load = (over: Partial<ChatsLoad> = {}): ChatsLoad => ({ loaded: true, error: null, retry: vi.fn(), ...over });

describe('ThreadsPane load states', () => {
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
