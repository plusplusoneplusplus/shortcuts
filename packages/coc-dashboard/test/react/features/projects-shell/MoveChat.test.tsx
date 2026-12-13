/**
 * Tests for moving a chat between projects from the Context tab.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

const move = vi.fn();
vi.mock('../../../../src/react/api/chatUpdates', () => ({
    moveChat: (...args: unknown[]) => move(...args),
    setChatArchived: vi.fn(),
    setChatResolved: vi.fn(),
}));
vi.mock('../../../../src/react/api/cocClient', () => ({
    getSpaCocClient: () => ({}),
    getSpaCocClientErrorMessage: (_err: unknown, fallback: string) => fallback,
}));

import { MoveChat } from '../../../../src/react/features/projects-shell/ProjectView';
import { buildProjectSections } from '../../../../src/react/features/projects-shell/projectsModel';

const project = buildProjectSections([{ id: 'group-a', name: 'A', virtual: true }])[0].projects[0];
const choices = [
    { selectionId: 'group-a', name: 'A' },
    { selectionId: 'group-b', name: 'B' },
    { selectionId: 'remote:d:group-r', name: 'R', remote: true },
];

describe('MoveChat', () => {
    beforeEach(() => { move.mockReset(); window.location.hash = ''; });

    it('offers local projects for a global chat and opens the moved copy', async () => {
        move.mockResolvedValue('new-1');
        render(<MoveChat scope={{ kind: 'global' }} taskId="chat-1" choices={choices} />);
        const select = screen.getByTestId('projects-move-target') as HTMLSelectElement;
        expect([...select.options].map(o => o.textContent)).toEqual(['Choose…', 'A', 'B']);
        fireEvent.change(select, { target: { value: 'group-b' } });
        fireEvent.click(screen.getByTestId('projects-move-submit'));
        await waitFor(() => expect(window.location.hash).toBe('#repos/group-b/chats/new-1'));
        expect(move).toHaveBeenCalledWith('chat-1', 'group-b');
    });

    it('offers No project and the other projects for a project chat, and shows errors', async () => {
        move.mockRejectedValue(new Error('busy'));
        render(<MoveChat scope={{ kind: 'project', project }} taskId="chat-1" choices={choices} />);
        const select = screen.getByTestId('projects-move-target') as HTMLSelectElement;
        expect([...select.options].map(o => o.textContent)).toEqual(['Choose…', 'No project', 'B']);
        fireEvent.change(select, { target: { value: 'global-workspace-00' } });
        fireEvent.click(screen.getByTestId('projects-move-submit'));
        expect(await screen.findByRole('alert')).toHaveTextContent('Could not move the chat.');
    });
});
