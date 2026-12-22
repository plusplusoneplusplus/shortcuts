/**
 * Tests for chats nested under single repos in the Projects shell sidebar:
 * a repo's chevron shows its newest chats (at most five), then "Show more".
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, within, waitFor } from '@testing-library/react';

const summaries = vi.fn();
vi.mock('../../../../src/react/repos/cloneRegistry', () => ({
    getCocClientForWorkspace: () => ({ processes: { summaries } }),
}));

import { ProjectSidebar, REPOS_EXPANDED_KEY, REPOS_OPEN_KEY, REPO_SIDEBAR_READ_LIMIT } from '../../../../src/react/features/projects-shell/ProjectSidebar';
import { buildProjectSections, splitProjects } from '../../../../src/react/features/projects-shell/projectsModel';

const { projectSections, repos } = splitProjects(buildProjectSections([{ id: 'ws-a', name: 'alpha' }, { id: 'ws-b', name: 'beta' }], []));

function chatsOf(count: number) {
    return Array.from({ length: count }, (_, i) => ({
        id: `c${i}`, workspaceId: 'ws-a', title: `Chat ${i}`, status: 'completed',
        startTime: new Date(Date.UTC(2026, 11, 1, 0, count - i)).toISOString(),
    }));
}

function renderSidebar(route: Parameters<typeof ProjectSidebar>[0]['route'] = { kind: 'projects' }) {
    render(<ProjectSidebar projectSections={projectSections} repos={repos} recents={[]} route={route}
        activeSelectionId={null} inboxCount={0} pinned={[]} onTogglePin={vi.fn()} onNewProject={vi.fn()} />);
}

function repo(name: string): HTMLElement {
    return screen.getAllByTestId('projects-repo').find(el => el.textContent?.startsWith(name))!;
}

describe('ProjectSidebar repo chats', () => {
    beforeEach(() => {
        window.localStorage.clear();
        window.localStorage.setItem(REPOS_OPEN_KEY, '1');
        summaries.mockReset();
    });

    it('reads nothing until a repo is expanded', () => {
        renderSidebar();
        expect(screen.queryByTestId('projects-repo-chats')).toBeNull();
        expect(summaries).not.toHaveBeenCalled();
        const row = repo('alpha');
        const button = within(row).getByTestId('projects-repo-expand');
        expect(button).toHaveClass('[@media(hover:hover)_and_(pointer:fine)]:pointer-events-none', 'group-hover:pointer-events-auto', 'focus-visible:pointer-events-auto');
        expect(button).toHaveClass('[@media(hover:none)]:h-9', '[@media(pointer:coarse)]:w-9');
        expect(within(row).getByTestId('projects-repo-row')).toHaveClass('[@media(hover:none)]:pr-12', '[@media(pointer:coarse)]:pr-12');
    });

    it('shows the newest five chats under the repo, then Show more to the repo page', async () => {
        summaries.mockResolvedValue({ summaries: chatsOf(8), total: 8 });
        renderSidebar({ kind: 'chat', selectionId: 'ws-a', taskId: 'c1' });
        fireEvent.click(within(repo('alpha')).getByTestId('projects-repo-expand'));
        await waitFor(() => expect(within(repo('alpha')).getAllByTestId('projects-repo-chat-row')).toHaveLength(5));
        expect(within(repo('alpha')).getByTestId('projects-repo-expand')).not.toHaveClass('[@media(hover:hover)_and_(pointer:fine)]:pointer-events-none');
        const rows = within(repo('alpha')).getAllByTestId('projects-repo-chat-row');
        expect(rows.map(r => r.textContent)).toEqual(['Chat 0', 'Chat 1', 'Chat 2', 'Chat 3', 'Chat 4']);
        expect(rows[1].getAttribute('href')).toBe('#repos/ws-a/chats/c1');
        expect(rows[1].className).toContain('font-semibold');
        expect(within(repo('alpha')).getByTestId('projects-repo-show-more').getAttribute('href')).toBe('#repos/ws-a/project');
        expect(summaries.mock.calls[0][0]).toEqual({ workspace: 'ws-a', limit: REPO_SIDEBAR_READ_LIMIT });
        expect(JSON.parse(window.localStorage.getItem(REPOS_EXPANDED_KEY)!)).toEqual(['ws-a']);
        expect(within(repo('beta')).queryByTestId('projects-repo-chats')).toBeNull();
    });

    it('has no Show more with five chats or fewer, and says when there are none', async () => {
        summaries.mockImplementation(({ workspace }: { workspace: string }) =>
            Promise.resolve(workspace === 'ws-a' ? { summaries: chatsOf(3), total: 3 } : { summaries: [], total: 0 }));
        window.localStorage.setItem(REPOS_EXPANDED_KEY, JSON.stringify(['ws-a', 'ws-b']));
        renderSidebar();
        await waitFor(() => expect(within(repo('alpha')).getAllByTestId('projects-repo-chat-row')).toHaveLength(3));
        expect(within(repo('alpha')).queryByTestId('projects-repo-show-more')).toBeNull();
        await waitFor(() => expect(within(repo('beta')).getByTestId('projects-repo-chats').textContent).toBe('No chats yet'));
    });

    it('expands a repo when its row is opened, and the chevron collapses it', async () => {
        summaries.mockResolvedValue({ summaries: chatsOf(2), total: 2 });
        renderSidebar();
        fireEvent.click(within(repo('alpha')).getByTestId('projects-repo-row'));
        await waitFor(() => expect(within(repo('alpha')).getAllByTestId('projects-repo-chat-row')).toHaveLength(2));
        fireEvent.click(within(repo('alpha')).getByTestId('projects-repo-expand'));
        expect(within(repo('alpha')).queryByTestId('projects-repo-chats')).toBeNull();
        expect(JSON.parse(window.localStorage.getItem(REPOS_EXPANDED_KEY)!)).toEqual([]);
    });
});

describe('ProjectSidebar repo chats next to a remote server that failed to load', () => {
    beforeEach(() => {
        window.localStorage.clear();
        window.localStorage.setItem(REPOS_OPEN_KEY, '1');
        summaries.mockReset();
    });

    it('keeps the failed server section with Retry while a repo still expands its chats', async () => {
        const failed = splitProjects(buildProjectSections(
            [{ id: 'ws-a', name: 'alpha' }],
            [],
            [{ serverId: 'arm', serverLabel: 'ubuntu-arm', baseUrl: 'http://arm', message: 'database is locked', outdated: false }],
        ));
        const onRetryProjects = vi.fn();
        summaries.mockResolvedValue({ summaries: chatsOf(2), total: 2 });
        render(<ProjectSidebar projectSections={failed.projectSections} repos={failed.repos} recents={[]} route={{ kind: 'projects' }}
            activeSelectionId={null} inboxCount={0} pinned={[]} onTogglePin={vi.fn()} onNewProject={vi.fn()} onRetryProjects={onRetryProjects} />);

        const section = screen.getAllByTestId('projects-section').find(s => s.getAttribute('data-remote') === 'true')!;
        expect(within(section).getByTestId('projects-section-error').textContent).toContain('database is locked');
        fireEvent.click(within(section).getByTestId('projects-section-retry'));
        expect(onRetryProjects).toHaveBeenCalledOnce();

        fireEvent.click(within(repo('alpha')).getByTestId('projects-repo-expand'));
        await waitFor(() => expect(within(repo('alpha')).getAllByTestId('projects-repo-chat-row')).toHaveLength(2));
    });
});
