/** A repo's page lists its chats: the server's total, a "Show older chats" button and few-chat repos as before. */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

vi.mock('../../../../src/react/api/chatReads', () => ({ chatReads: () => ({ search: vi.fn().mockResolvedValue({ results: [], total: 0 }) }) }));
vi.mock('../../../../src/react/repos/cloneRegistry', () => ({ getCocClientForWorkspace: () => ({}) }));
vi.mock('../../../../src/react/features/chat/NewChatArea', () => ({
    NewChatArea: ({ hero }: { hero: () => unknown }) => <div>{hero() as never}</div>,
}));

import { NewChatPane } from '../../../../src/react/features/projects-shell/ProjectView';
import { buildChats, type ShellProject } from '../../../../src/react/features/projects-shell/projectsModel';

const project = { selectionId: 'ws', workspaceId: 'ws', name: 'Repo', kind: 'repo' } as ShellProject;
const chats = (count: number) => buildChats(Array.from({ length: count }, (_, i) => ({
    id: `c${i}`, workspaceId: 'ws', title: `Chat ${i}`, status: 'running', startTime: new Date(Date.UTC(2026, 0, 1, 0, 0, 1000 - i)).toISOString(),
})) as never);
const renderPane = (loaded: number, load: Record<string, unknown>) => render(
    <NewChatPane scope={{ kind: 'project', project }} chats={chats(loaded)} choices={[]} chatsLoad={{ loaded: true, error: null, retry: () => {}, ...load }} />,
);

describe('NewChatPane of a repo', () => {
    afterEach(cleanup);

    it('shows the server total and a Show older chats button when more exist than are loaded', () => {
        const loadOlder = vi.fn();
        renderPane(3, { total: 1387, hasMore: true, loadOlder });
        expect(screen.getByText('Chats · 1387')).toBeTruthy();
        expect(screen.getAllByTestId('projects-landing-chat')).toHaveLength(3);
        fireEvent.click(screen.getByTestId('projects-repo-show-older'));
        expect(loadOlder).toHaveBeenCalledTimes(1);
    });

    it('shows a failed older page with its message', () => {
        renderPane(3, { total: 10, hasMore: true, loadOlder: vi.fn(), olderError: 'unreachable' });
        expect(screen.getByTestId('projects-repo-older-error').textContent).toContain('unreachable');
    });

    it('shows no button and the loaded count for a repo with few chats', () => {
        renderPane(3, { total: 3, hasMore: false, loadOlder: vi.fn() });
        expect(screen.getByText('Chats · 3')).toBeTruthy();
        expect(screen.queryByTestId('projects-repo-show-older')).toBeNull();
    });
});
