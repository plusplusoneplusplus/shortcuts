/**
 * Pause project in the Projects look: paused chats stay open threads (not
 * Cancelled), the header menu's Pause / Resume and Restart items, and the
 * paused banner.
 */

import { describe, it, expect, vi } from 'vitest';
import { sandboxThread } from '../../../helpers/sandbox-rpc';
import { fireEvent, render, screen } from '@testing-library/react';
import {
    panelThreads,
    projectRunMenuItems,
    ProjectPausedBanner,
    PAUSED_THREAD_SUBTITLE,
} from '../../../../src/react/features/projects-shell/ProjectView';
import { ProjectMenuButton } from '../../../../src/react/features/projects-shell/ProjectMenu';
import { buildChats, buildProjectSections, itemStage } from '../../../../src/react/features/projects-shell/projectsModel';

const project = buildProjectSections([{ id: 'group-p', name: 'P', virtual: true }])[0].projects[0];
const chats = buildChats([
    { id: 'paused', title: 'Paused one', status: 'cancelled', startTime: '2026-12-15T06:00:00Z' },
    { id: 'stopped', title: 'Stopped by hand', status: 'cancelled', startTime: '2026-12-15T06:00:00Z' },
]);

describe('panelThreads with a paused project', () => {
    it('shows chats the pause stopped as queued and open, other cancelled chats as Stopped (not resolved)', () => {
        const items = panelThreads(chats, { kind: 'project', project }, null, { pausedChatIds: ['paused'] });
        const paused = items.find(i => i.id === 'paused')!;
        expect(paused.state).toBe('queued');
        expect(paused.subtitle).toBe(PAUSED_THREAD_SUBTITLE);
        expect(paused.resolved).toBeUndefined();
        const stopped = items.find(i => i.id === 'stopped')!;
        expect(stopped.state).toBe('cancelled');
        expect(stopped.resolved).toBeUndefined();
        expect(itemStage(stopped)).toBe('stopped');
    });

    it('marks a sandbox thread whose chat the pause stopped', () => {
        const items = panelThreads([], { kind: 'project', project }, null, {
            pausedChatIds: ['remote-proc'],
            sandbox: [sandboxThread({ id: 'l1', projectId: 'group-p', serverId: 'local', sandboxId: 's', workspaceId: 'sandbox-s', title: 'Sandbox', chatId: 'remote-proc', chatStatus: 'cancelled' })],
        });
        expect(items[0]).toMatchObject({ id: 'sandbox:l1', state: 'queued', subtitle: PAUSED_THREAD_SUBTITLE });
    });
});

describe('projectRunMenuItems', () => {
    it('offers Pause, or Resume while paused, and Restart once the project chat exists', () => {
        expect(projectRunMenuItems(false, true).map(i => i.label)).toEqual(['Pause project', 'Restart project chat']);
        expect(projectRunMenuItems(true, false).map(i => i.label)).toEqual(['Resume project']);
    });

    it('adds them after Settings in the header menu and routes them to their own handler', () => {
        const onAction = vi.fn();
        const onSelect = vi.fn();
        render(<ProjectMenuButton project={project} pinned={false} onAction={onAction} placement="header"
            extra={{ items: projectRunMenuItems(false, true), onSelect }} />);
        fireEvent.click(screen.getByTestId('projects-header-menu-btn'));
        const ids = screen.getAllByRole('menuitem').map(el => el.getAttribute('data-testid'));
        expect(ids.indexOf('projects-menu-pause')).toBe(ids.indexOf('projects-menu-settings') + 1);
        fireEvent.click(screen.getByTestId('projects-menu-pause'));
        expect(onSelect).toHaveBeenCalledWith('pause');
        expect(onAction).not.toHaveBeenCalled();
    });
});

describe('ProjectPausedBanner', () => {
    it('says what pausing holds and how many chats continue, and resumes', () => {
        const onResume = vi.fn();
        render(<ProjectPausedBanner paused={{ at: '2026-12-15T07:00:00Z', chatIds: ['a', 'b'] }} busy={false} onResume={onResume} />);
        expect(screen.getByTestId('projects-paused-banner').textContent).toContain('2 chats were stopped and will continue then.');
        fireEvent.click(screen.getByTestId('projects-resume'));
        expect(onResume).toHaveBeenCalled();
    });
});
