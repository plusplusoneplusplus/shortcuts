/**
 * Tests for the project ⋯ menu's dialogs: Icon and color
 * and the Delete confirmation, which keeps chats and offers Archive instead.
 */

import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { DeleteProjectDialog, ProjectAppearanceDialog, ProjectMenuButton, projectMenuItems } from '../../../../src/react/features/projects-shell/ProjectMenu';
import type { ShellProject } from '../../../../src/react/features/projects-shell/projectsModel';

const project: ShellProject = { selectionId: 'group-p', workspaceId: 'group-p', name: 'Platform', kind: 'group', icon: 'code', color: 'blue' };

describe('projectMenuItems', () => {
    it('offers only Unarchive and Delete for an archived project', () => {
        expect(projectMenuItems({ archived: true }, false).map(i => i.action)).toEqual(['unarchive', 'delete']);
        expect(projectMenuItems({}, true).find(i => i.action === 'pin')?.label).toBe('Unpin');
    });

    it('starts with Open in new window (O), like the Claude app', () => {
        expect(projectMenuItems({}, false)[0]).toMatchObject({ action: 'open-window', label: 'Open in new window', key: 'o' });
    });
});

describe('ProjectAppearanceDialog', () => {
    it('saves a new icon and a cleared color', async () => {
        const onSave = vi.fn().mockResolvedValue(undefined);
        render(<ProjectAppearanceDialog project={project} onClose={vi.fn()} onSave={onSave} />);
        fireEvent.click(screen.getAllByTestId('projects-icon-option').find(b => b.getAttribute('data-key') === 'rocket')!);
        // Clicking the picked color again clears it.
        fireEvent.click(screen.getAllByTestId('projects-color-option').find(b => b.getAttribute('data-key') === 'blue')!);
        fireEvent.click(screen.getByTestId('projects-settings-save'));
        await vi.waitFor(() => expect(onSave).toHaveBeenCalledWith(project, { icon: 'rocket', color: null }));
    });

    it('shows a save error and stays open', async () => {
        render(<ProjectAppearanceDialog project={project} onClose={vi.fn()} onSave={vi.fn().mockRejectedValue(new Error('nope'))} />);
        fireEvent.click(screen.getByTestId('projects-settings-save'));
        expect(await screen.findByRole('alert')).toBeTruthy();
        expect(screen.getByTestId('projects-settings-dialog')).toBeTruthy();
    });
});

describe('DeleteProjectDialog', () => {
    it('says chats and files are kept, and deletes or archives on request', async () => {
        const onDelete = vi.fn().mockResolvedValue(undefined);
        const onArchive = vi.fn().mockResolvedValue(undefined);
        render(<DeleteProjectDialog project={project} onClose={vi.fn()} onDelete={onDelete} onArchive={onArchive} />);
        expect(screen.getByTestId('projects-delete-dialog').textContent).toMatch(/chats, threads and files are not deleted/);
        fireEvent.click(screen.getByTestId('projects-delete-archive-instead'));
        await vi.waitFor(() => expect(onArchive).toHaveBeenCalledWith(project));
        expect(onDelete).not.toHaveBeenCalled();
    });

    it('deletes on confirm and hides Archive instead for an archived project', async () => {
        const onDelete = vi.fn().mockResolvedValue(undefined);
        render(<DeleteProjectDialog project={{ ...project, archived: true }} onClose={vi.fn()} onDelete={onDelete} onArchive={vi.fn()} />);
        expect(screen.queryByTestId('projects-delete-archive-instead')).toBeNull();
        fireEvent.click(screen.getByTestId('projects-delete-confirm'));
        await vi.waitFor(() => expect(onDelete).toHaveBeenCalledWith(expect.objectContaining({ selectionId: 'group-p' })));
    });
});

describe('ProjectMenuButton header placement', () => {
    it('is an always-visible inline button that opens the same menu', () => {
        const onAction = vi.fn();
        render(<ProjectMenuButton project={project} pinned={false} onAction={onAction} placement="header" />);
        const button = screen.getByTestId('projects-header-menu-btn');
        expect(button.className).not.toContain('absolute');
        expect(button.className).not.toContain('opacity-0');
        fireEvent.click(button);
        fireEvent.click(screen.getByTestId('projects-menu-settings'));
        expect(onAction).toHaveBeenCalledWith('settings');
    });
});
