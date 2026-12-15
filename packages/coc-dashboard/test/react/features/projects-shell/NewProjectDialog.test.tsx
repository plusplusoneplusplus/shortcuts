/**
 * New project dialog: the goal box starts the project chat after the project
 * is created; repos are optional and folded away.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

const createProject = vi.fn();
const startProjectWithGoal = vi.fn();
vi.mock('../../../../src/react/features/projects-shell/projectActions', () => ({
    createProject: (...args: unknown[]) => createProject(...args),
    startProjectWithGoal: (...args: unknown[]) => startProjectWithGoal(...args),
    attachToProject: vi.fn(),
    registerFolder: vi.fn(),
}));

import { AppProvider } from '../../../../src/react/contexts/AppContext';
import { NewProjectDialog } from '../../../../src/react/features/projects-shell/ProjectDialogs';

function renderDialog(onCreated = vi.fn()) {
    render(<AppProvider><NewProjectDialog open onClose={vi.fn()} onCreated={onCreated} /></AppProvider>);
    return onCreated;
}

beforeEach(() => {
    vi.clearAllMocks();
    createProject.mockResolvedValue({ id: 'group-p', name: 'P' });
    startProjectWithGoal.mockResolvedValue('queue_1');
});

describe('NewProjectDialog', () => {
    it('creates the project, then starts its chat on the goal with the added files', async () => {
        const onCreated = renderDialog();
        fireEvent.change(screen.getByTestId('projects-name-input'), { target: { value: 'P' } });
        fireEvent.change(screen.getByTestId('projects-goal-input'), { target: { value: 'Ship the parser' } });
        const file = new File(['x'], 'spec.md');
        fireEvent.change(screen.getByTestId('projects-goal-file-input'), { target: { files: [file] } });
        expect(screen.getByTestId('projects-goal-file').textContent).toContain('spec.md');
        expect(screen.getByTestId('projects-create-submit').textContent).toBe('Create and start');
        fireEvent.click(screen.getByTestId('projects-create-submit'));
        await waitFor(() => expect(onCreated).toHaveBeenCalledWith('group-p'));
        expect(createProject).toHaveBeenCalledWith('P', []);
        expect(startProjectWithGoal).toHaveBeenCalledWith('group-p', 'Ship the parser', [file]);
    });

    it('creates an idle project when the switch is off or the goal is empty', async () => {
        const onCreated = renderDialog();
        fireEvent.change(screen.getByTestId('projects-name-input'), { target: { value: 'P' } });
        fireEvent.change(screen.getByTestId('projects-goal-input'), { target: { value: 'Later' } });
        fireEvent.click(screen.getByTestId('projects-start-coordinator'));
        expect(screen.getByTestId('projects-create-submit').textContent).toBe('Create project');
        fireEvent.click(screen.getByTestId('projects-create-submit'));
        await waitFor(() => expect(onCreated).toHaveBeenCalledWith('group-p'));
        expect(startProjectWithGoal).not.toHaveBeenCalled();
    });

    it('opens the created project with a note when only the chat failed to start', async () => {
        startProjectWithGoal.mockRejectedValue(new Error('offline'));
        const onCreated = renderDialog();
        fireEvent.change(screen.getByTestId('projects-name-input'), { target: { value: 'P' } });
        fireEvent.change(screen.getByTestId('projects-goal-input'), { target: { value: 'Go' } });
        fireEvent.click(screen.getByTestId('projects-create-submit'));
        await waitFor(() => expect(onCreated).toHaveBeenCalledWith('group-p'));
        expect(screen.getByRole('alert').textContent).toContain('The project was created');
    });

    it('keeps the repo picker folded until asked', () => {
        renderDialog();
        expect(screen.queryByTestId('projects-repo-picker')).toBeNull();
        fireEvent.click(screen.getByTestId('projects-show-repos'));
        expect(screen.getByTestId('projects-repo-picker')).toBeTruthy();
    });
});
