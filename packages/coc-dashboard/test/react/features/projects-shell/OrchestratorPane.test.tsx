/**
 * The project chat pane must never offer a new-orchestrator composer when the
 * project's details failed to load: whether an orchestrator exists is unknown,
 * and typing there would start a second one.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import type { ShellProject } from '../../../../src/react/features/projects-shell/projectsModel';

const getRepoGroup = vi.fn();

vi.mock('../../../../src/react/repos/repoGroupService', async importOriginal => ({
    ...(await importOriginal<object>()),
    getRepoGroup: (...args: unknown[]) => getRepoGroup(...args),
    updateProjectThreads: vi.fn().mockResolvedValue({}),
}));
vi.mock('../../../../src/react/features/chat/NewChatArea', () => ({
    NewChatArea: () => <div data-testid="new-orchestrator-composer" />,
}));
const chatRenders: string[] = [];
vi.mock('../../../../src/react/features/chat/ChatDetail', () => ({
    ChatDetail: ({ taskId, workspaceId, sourceBaseUrl }: { taskId: string; workspaceId: string; sourceBaseUrl?: string }) => {
        chatRenders.push(`${sourceBaseUrl ?? 'local'}|${workspaceId}|${taskId}`);
        return <div data-testid="orchestrator-chat">{taskId}</div>;
    },
}));

import { OrchestratorPane } from '../../../../src/react/features/projects-shell/ProjectView';

const project: ShellProject = { selectionId: 'group-p', workspaceId: 'group-p', name: 'Platform', kind: 'group', icon: 'code', color: 'blue' };

describe('OrchestratorPane', () => {
    beforeEach(() => { getRepoGroup.mockReset(); chatRenders.length = 0; });

    it('shows the error with Retry, not the new-orchestrator composer, when details fail', async () => {
        getRepoGroup.mockRejectedValueOnce(new Error('timed out'));
        render(<OrchestratorPane project={project} />);

        expect(await screen.findByTestId('projects-orchestrator-error')).toBeTruthy();
        expect(screen.queryByTestId('new-orchestrator-composer')).toBeNull();
        expect(screen.queryByTestId('projects-orchestrator-start')).toBeNull();

        getRepoGroup.mockResolvedValueOnce({ id: 'group-p', name: 'Platform', members: [], orchestratorProcessId: 'queue_o1', adoptedAt: '2026-12-01T00:00:00Z' });
        fireEvent.click(screen.getByTestId('projects-orchestrator-retry'));

        await waitFor(() => expect(screen.getByTestId('orchestrator-chat').textContent).toBe('queue_o1'));
        expect(getRepoGroup).toHaveBeenCalledTimes(2);
    });

    it('offers the composer only once the details say there is no orchestrator', async () => {
        getRepoGroup.mockResolvedValueOnce({ id: 'group-p', name: 'Platform', members: [], adoptedAt: '2026-12-01T00:00:00Z' });
        render(<OrchestratorPane project={project} />);
        expect(await screen.findByTestId('new-orchestrator-composer')).toBeTruthy();
    });

    it('links the Chat, Threads and Context pages in its header and marks the open one', async () => {
        getRepoGroup.mockResolvedValue({ id: 'group-p', name: 'Platform', members: [], orchestratorProcessId: 'queue_o1', adoptedAt: '2026-12-01T00:00:00Z' });
        render(<OrchestratorPane project={project} />);
        expect(await screen.findByTestId('orchestrator-chat')).toBeTruthy();
        expect(screen.getByTestId('projects-page-chat').getAttribute('href')).toBe('#repos/group-p/project');
        expect(screen.getByTestId('projects-page-threads').getAttribute('href')).toBe('#repos/group-p/project?view=threads');
        expect(screen.getByTestId('projects-page-context').getAttribute('href')).toBe('#repos/group-p/project?view=context');
        expect(screen.getByTestId('projects-page-chat').getAttribute('aria-current')).toBe('page');
    });

    it('shows a page in place of the project chat when one is open', async () => {
        getRepoGroup.mockResolvedValue({ id: 'group-p', name: 'Platform', members: [], orchestratorProcessId: 'queue_o1', adoptedAt: '2026-12-01T00:00:00Z' });
        render(<OrchestratorPane project={project} view="threads" page={<div data-testid="threads-page" />} />);
        expect(screen.getByTestId('threads-page')).toBeTruthy();
        expect(screen.queryByTestId('orchestrator-chat')).toBeNull();
        expect(screen.getByTestId('projects-page-threads').getAttribute('aria-current')).toBe('page');
        expect(screen.getByTestId('projects-page-chat').getAttribute('aria-current')).toBeNull();
    });

    it('never pairs the next project with the previous project\'s orchestrator chat', async () => {
        const remote: ShellProject = { ...project, selectionId: 'remote:vm:group-r', workspaceId: 'group-r', name: 'AI', baseUrl: 'http://vm:4000' };
        getRepoGroup.mockImplementation(async (id: string) => ({
            id, name: id, members: [], orchestratorProcessId: id === 'group-r' ? 'queue_remote' : 'queue_local', adoptedAt: '2026-12-01T00:00:00Z',
        }));
        const { rerender } = render(<OrchestratorPane project={remote} />);
        await waitFor(() => expect(screen.getByTestId('orchestrator-chat').textContent).toBe('queue_remote'));
        rerender(<OrchestratorPane project={project} />);
        await waitFor(() => expect(screen.getByTestId('orchestrator-chat').textContent).toBe('queue_local'));
        expect(chatRenders).not.toContain('local|group-p|queue_remote');
        expect(new Set(chatRenders)).toEqual(new Set(['http://vm:4000|group-r|queue_remote', 'local|group-p|queue_local']));
    });
});
