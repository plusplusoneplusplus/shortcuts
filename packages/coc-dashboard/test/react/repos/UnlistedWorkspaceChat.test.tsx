/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';

const queue = vi.hoisted(() => ({ selected: {} as Record<string, string> }));
vi.mock('../../../src/react/contexts/QueueContext', () => ({ useQueue: () => ({ state: { selectedTaskIdByRepo: queue.selected } }) }));
vi.mock('../../../src/react/contexts/ChatPreferencesContext', () => ({ ChatPreferencesProvider: ({ children }: any) => <>{children}</> }));
vi.mock('../../../src/react/repos/cloneRouting', () => ({
    useCocClient: (id: string) => ({ options: id.startsWith('remote:') && id.includes('known') ? { baseUrl: 'http://remote.test' } : {} }),
}));
vi.mock('../../../src/react/features/chat/ChatDetail', () => ({
    ChatDetail: (p: any) => <div data-testid="chat-detail">{p.workspaceId}|{p.taskId}|{p.sourceBaseUrl ?? ''}</div>,
}));

import { UnlistedWorkspaceChat } from '../../../src/react/repos/UnlistedWorkspaceChat';

afterEach(() => { cleanup(); queue.selected = {}; });

describe('UnlistedWorkspaceChat', () => {
    it('opens the chat of a hidden workspace by itself', () => {
        queue.selected = { 'sandbox-sb1': 'queue_1' };
        render(<UnlistedWorkspaceChat selectionId="sandbox-sb1" />);
        expect(screen.getByTestId('chat-detail').textContent).toBe('sandbox-sb1|queue_1|');
    });

    it('says why nothing is shown when the address has no chat', () => {
        render(<UnlistedWorkspaceChat selectionId="gone" />);
        expect(screen.getByTestId('repo-detail-empty').textContent).toContain('"gone" is not in the list');
        expect(screen.queryByText(/Select a repository/)).toBeNull();
    });

    it('says the server is not available when a remote key has no server', () => {
        queue.selected = { 'remote:srv-x:w': 'queue_1' };
        render(<UnlistedWorkspaceChat selectionId="remote:srv-x:w" />);
        expect(screen.getByTestId('unlisted-workspace').textContent).toContain('not available');
    });
});
