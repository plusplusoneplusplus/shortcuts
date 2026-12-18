/**
 * The Threads panel's "New thread" button starts a sandbox thread without the
 * project chat. It shows only where the project can run sandbox threads.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import type { ShellProject } from '../../../../src/react/features/projects-shell/projectsModel';

const details = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
vi.mock('../../../../src/react/repos/repoGroupService', async importOriginal => ({
    ...(await importOriginal<object>()),
    getRepoGroup: vi.fn(async () => ({ id: 'group-p', name: 'Platform', repos: [], adoptedAt: { seconds: BigInt(Date.UTC(2026, 11, 1) / 1000), nanos: 0 }, ...details.current })),
    updateProjectThreads: vi.fn().mockResolvedValue({}),
}));
vi.mock('../../../../src/react/features/projects-shell/RemoteProjectChats', async importOriginal => ({
    ...(await importOriginal<object>()),
    useRemoteProjectChats: () => ({ chats: [], error: null, reload: vi.fn() }),
}));
vi.mock('../../../../src/react/features/projects-shell/ArtifactStrip', () => ({ useArtifacts: () => [], ArtifactStrip: () => null }));
vi.mock('../../../../src/react/features/projects-shell/useSeenMap', () => ({ useSeenMap: () => null }));
vi.mock('../../../../src/react/features/projects-shell/useThreadPrBindings', () => ({ useThreadPrBindings: () => new Map() }));

import { ThreadsPane, type ChatsLoad } from '../../../../src/react/features/projects-shell/ProjectView';
import { buildChats } from '../../../../src/react/features/projects-shell/projectsModel';

const project: ShellProject = { selectionId: 'group-p', workspaceId: 'group-p', name: 'Platform', kind: 'group', icon: 'code', color: 'blue' };
const load: ChatsLoad = { loaded: true, error: null, retry: vi.fn() };
const chats = buildChats([{ id: 'c1', workspaceId: 'group-p', title: 'Fix the build', startTime: '2026-12-01T00:00:00Z' }] as never);
const show = (p: ShellProject, list = chats) => render(<ThreadsPane scope={{ kind: 'project', project: p }} chats={list} chatsLoad={load} taskId={null} />);

describe('ThreadsPane New thread button', () => {
    beforeEach(() => { details.current = {}; });

    it.each(['local', 'build-box'])('shows next to the search when threads run on %s', async serverId => {
        details.current = { runServerId: serverId };
        show(project);
        const button = await screen.findByRole('button', { name: 'New thread' });
        expect(button.parentElement).toContainElement(screen.getByTestId('projects-panel-search'));
    });

    it('shows with no threads yet', async () => {
        details.current = { runServerId: 'local' };
        show(project, []);
        expect(await screen.findByRole('button', { name: 'New thread' })).toBeInTheDocument();
    });

    it('is hidden where the project cannot run sandbox threads', async () => {
        details.current = { runServerId: '' };
        show(project);
        await screen.findByTestId('projects-panel-search');
        await waitFor(() => expect(screen.queryByRole('button', { name: 'New thread' })).toBeNull());
    });

    it('is hidden for a project on another server', async () => {
        details.current = { runServerId: 'local' };
        show({ ...project, baseUrl: 'http://remote:4000', serverLabel: 'ubuntu-arm' });
        await screen.findByTestId('projects-panel-search');
        expect(screen.queryByRole('button', { name: 'New thread' })).toBeNull();
    });
});
