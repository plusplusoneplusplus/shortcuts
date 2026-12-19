import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';

const mocks = vi.hoisted(() => ({
    listCopilotCliSessions: vi.fn(),
    importCopilotCliSession: vi.fn(),
}));
vi.mock('../../src/react/api/chatRpc', () => ({ chatRpc: () => mocks }));

import { CopilotCliSessionsSection } from '../../src/react/features/chat/CopilotCliSessionsSection';

const client = { options: {} } as never;
const session = (id: string, title: string, folder = '/repo') => ({
    sessionId: id, title, folder, branch: 'main', updatedAt: timestampFromDate(new Date()),
});

beforeEach(() => {
    mocks.listCopilotCliSessions.mockReset();
    mocks.importCopilotCliSession.mockReset();
});

describe('CopilotCliSessionsSection', () => {
    it('lists the repo folder sessions with a CLI badge', async () => {
        mocks.listCopilotCliSessions.mockResolvedValue({ sessions: [session('s1', 'Fix the build'), session('s2', 'Add tests')], total: 2 });
        render(<CopilotCliSessionsSection client={client} repoId="ws1" onOpenChat={vi.fn()} />);
        expect(await screen.findByText('Fix the build')).toBeTruthy();
        expect(screen.getAllByTestId('copilot-cli-row')).toHaveLength(2);
        expect(screen.getAllByText('CLI')).toHaveLength(2);
        expect(mocks.listCopilotCliSessions).toHaveBeenCalledWith({ repoId: 'ws1', repoFolderOnly: true, pageSize: 50 });
    });

    it('renders nothing when the repo has no CLI sessions or the server lacks the RPC', async () => {
        mocks.listCopilotCliSessions.mockRejectedValue(new Error('unimplemented'));
        const { container } = render(<CopilotCliSessionsSection client={client} repoId="ws1" onOpenChat={vi.fn()} />);
        await waitFor(() => expect(mocks.listCopilotCliSessions).toHaveBeenCalled());
        expect(container.innerHTML).toBe('');
    });

    it('imports on click, then opens the chat and drops the row', async () => {
        mocks.listCopilotCliSessions.mockResolvedValue({ sessions: [session('s1', 'Fix the build')], total: 1 });
        mocks.importCopilotCliSession.mockResolvedValue({ chatId: 'queue_1', created: true });
        const onOpenChat = vi.fn();
        const onImported = vi.fn();
        render(<CopilotCliSessionsSection client={client} repoId="ws1" onOpenChat={onOpenChat} onImported={onImported} />);
        fireEvent.click(await screen.findByText('Fix the build'));
        await waitFor(() => expect(onOpenChat).toHaveBeenCalledWith('queue_1'));
        expect(mocks.importCopilotCliSession).toHaveBeenCalledWith({ repoId: 'ws1', sessionId: 's1' });
        expect(onImported).toHaveBeenCalled();
        expect(screen.queryByText('Fix the build')).toBeNull();
    });

    it('shows the import error and keeps the row', async () => {
        mocks.listCopilotCliSessions.mockResolvedValue({ sessions: [session('s1', 'Fix the build')], total: 1 });
        mocks.importCopilotCliSession.mockRejectedValue(new Error('no readable history'));
        const onOpenChat = vi.fn();
        render(<CopilotCliSessionsSection client={client} repoId="ws1" onOpenChat={onOpenChat} />);
        fireEvent.click(await screen.findByText('Fix the build'));
        expect((await screen.findByRole('alert')).textContent).toContain('no readable history');
        expect(onOpenChat).not.toHaveBeenCalled();
        expect(screen.getByText('Fix the build')).toBeTruthy();
    });

    it('switches to every folder and shows each session folder', async () => {
        mocks.listCopilotCliSessions.mockResolvedValue({ sessions: [session('s1', 'Here')], total: 1 });
        render(<CopilotCliSessionsSection client={client} repoId="ws1" onOpenChat={vi.fn()} />);
        await screen.findByText('Here');
        mocks.listCopilotCliSessions.mockResolvedValue({ sessions: [session('s9', 'Elsewhere', '/other/project')], total: 1 });
        fireEvent.click(screen.getByTestId('copilot-cli-folder-toggle'));
        expect(await screen.findByText('/other/project')).toBeTruthy();
        expect(mocks.listCopilotCliSessions).toHaveBeenLastCalledWith({ repoId: 'ws1', repoFolderOnly: false, pageSize: 50 });
        expect(screen.getByTestId('copilot-cli-folder-toggle').textContent).toBe('This repo');
    });
});
