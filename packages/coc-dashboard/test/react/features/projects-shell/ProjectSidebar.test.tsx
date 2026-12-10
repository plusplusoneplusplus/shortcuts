/**
 * Tests for the Projects shell sidebar: sections, the open project's threads
 * and sub-threads, and the footer actions.
 */

import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { ProjectSidebar } from '../../../../src/react/features/projects-shell/ProjectSidebar';
import { buildChats, buildProjectSections } from '../../../../src/react/features/projects-shell/projectsModel';

const sections = buildProjectSections(
    [{ id: 'ws-a', name: 'alpha' }, { id: 'group-p', name: 'Empty project', virtual: true }],
    [{ id: 'ws-x', name: 'infra', baseUrl: 'http://devbox', remote: { serverId: 'd', serverLabel: 'devbox' } }],
);
const chats = buildChats([
    { id: 'p1', title: 'Plan the week', status: 'completed', startTime: '2026-12-10T10:00:00Z' },
    { id: 'p2', title: 'Split ChatDetail', status: 'running', parentProcessId: 'p1', startTime: '2026-12-10T10:01:00Z', pendingAskUserCount: 1 },
]);

function renderSidebar(overrides: Partial<Parameters<typeof ProjectSidebar>[0]> = {}) {
    const props = {
        sections,
        route: { kind: 'chat', selectionId: 'ws-a', taskId: 'p2' } as const,
        activeProject: sections[0].projects.find(p => p.workspaceId === 'ws-a')!,
        chats,
        inboxCount: 2,
        onNewProject: vi.fn(),
        onOpenSearch: vi.fn(),
        onOpenSettings: vi.fn(),
        onClassicLook: vi.fn(),
        ...overrides,
    };
    render(<ProjectSidebar {...props} />);
    return props;
}

describe('ProjectSidebar', () => {
    it('groups projects by server and lists the open project threads with sub-threads', () => {
        renderSidebar();
        const sectionEls = screen.getAllByTestId('projects-section');
        expect(sectionEls).toHaveLength(2);
        expect(within(sectionEls[1]).getByText('devbox (remote server)')).toBeTruthy();
        expect(screen.getAllByTestId('projects-project-row').map(r => r.textContent)).toEqual(['Empty project', 'alpha', 'infra']);
        const thread = screen.getByTestId('projects-thread-row');
        expect(thread.textContent).toContain('Plan the week');
        expect(thread.getAttribute('href')).toBe('#repos/ws-a/chats/p1');
        const sub = screen.getByTestId('projects-subthread-row');
        expect(sub.textContent).toContain('Split ChatDetail');
        expect(sub.className).toContain('font-semibold');
        expect(sub.querySelector('[data-thread-state]')?.getAttribute('data-thread-state')).toBe('needs-you');
        expect(screen.getByTestId('projects-inbox').textContent).toContain('2');
        expect(screen.getByTestId('projects-new-thread').getAttribute('href')).toBe('#repos/ws-a/chats');
    });

    it('wires new project, search, settings and classic look', () => {
        const props = renderSidebar();
        fireEvent.click(screen.getByTestId('projects-new-project'));
        fireEvent.click(screen.getByTestId('projects-search'));
        fireEvent.click(screen.getByTestId('projects-settings'));
        fireEvent.click(screen.getByTestId('projects-classic-look'));
        expect(props.onNewProject).toHaveBeenCalledOnce();
        expect(props.onOpenSearch).toHaveBeenCalledOnce();
        expect(props.onOpenSettings).toHaveBeenCalledOnce();
        expect(props.onClassicLook).toHaveBeenCalledOnce();
    });

    it('hides search without the switcher and shows an empty thread list', () => {
        renderSidebar({ onOpenSearch: undefined, chats: [] });
        expect(screen.queryByTestId('projects-search')).toBeNull();
        expect(screen.getByText('No threads yet.')).toBeTruthy();
    });
});
