/**
 * After the chat header's Delete removes the open chat, the Projects look
 * leaves it: the route goes to the scope's new-chat page (a project's
 * landing page for a project). The orchestrator chat never gets Delete.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { buildChats, GLOBAL_WORKSPACE_ID, type ShellProject } from '../../../../src/react/features/projects-shell/projectsModel';

const chatProps: Array<{ taskId: string; onChatDeleted?: (taskId: string) => void }> = [];
vi.mock('../../../../src/react/features/chat/ChatDetail', () => ({
    ChatDetail: (props: { taskId: string; onChatDeleted?: (taskId: string) => void }) => {
        chatProps.push(props);
        return <div data-testid="mock-chat-detail">{props.taskId}</div>;
    },
}));
vi.mock('../../../../src/react/features/chat/NewChatArea', () => ({ NewChatArea: ({ hero }: { hero: () => React.ReactNode }) => hero() }));
vi.mock('../../../../src/react/repos/repoGroupService', async importOriginal => ({
    ...(await importOriginal<object>()),
    getRepoGroup: vi.fn().mockResolvedValue((await import('../../../helpers/project-rpc')).groupProject({ id: 'group-p', name: 'Platform', members: [], orchestratorProcessId: 'queue_o1', adoptedAt: '2026-12-01T00:00:00Z' })),
    updateProjectThreads: vi.fn().mockResolvedValue({}),
}));

vi.mock('../../../../src/react/features/projects-shell/RemoteProjectChats', async importOriginal => ({
    ...(await importOriginal<object>()),
    useRemoteProjectChats: () => ({ chats: null, error: null, reload: vi.fn() }),
}));
vi.mock('../../../../src/react/features/projects-shell/ArtifactStrip', () => ({
    useArtifacts: () => [],
    ArtifactStrip: () => null,
}));
vi.mock('../../../../src/react/features/projects-shell/useSeenMap', () => ({ useSeenMap: () => null }));
vi.mock('../../../../src/react/features/projects-shell/useThreadPrBindings', () => ({ useThreadPrBindings: () => new Map() }));

import { AppProvider } from '../../../../src/react/contexts/AppContext';
import { OrchestratorPane, ProjectView } from '../../../../src/react/features/projects-shell/ProjectView';

const project: ShellProject = { selectionId: 'group-p', workspaceId: 'group-p', name: 'Platform', kind: 'group', icon: 'code', color: 'blue' };

beforeEach(() => {
    chatProps.length = 0;
    window.location.hash = '';
});

describe('Projects look — leaving a deleted chat', () => {
    it('reveals repo chat Resolve on touch and makes it click-through while hidden on desktop', () => {
        const repo: ShellProject = { selectionId: 'ws-a', workspaceId: 'ws-a', name: 'Repo', kind: 'repo' };
        const chats = buildChats([{ id: 'queue_c1', title: 'Finished chat', status: 'completed', startTime: '2026-12-01T00:00:00Z' }]);
        render(<AppProvider><ProjectView scope={{ kind: 'project', project: repo }} chats={chats} taskId={null} choices={[]} /></AppProvider>);
        const button = screen.getByTestId('projects-chat-resolve');
        expect(button).toHaveClass('[@media(hover:none)]:min-h-9', '[@media(pointer:coarse)]:min-h-9');
        expect(button).toHaveClass('[@media(hover:hover)_and_(pointer:fine)]:pointer-events-none', '[@media(hover:hover)_and_(pointer:fine)]:opacity-0', 'group-hover/chat:pointer-events-auto', 'focus:pointer-events-auto');
    });

    it('routes a global chat to the new-chat page', () => {
        window.location.hash = `#repos/${GLOBAL_WORKSPACE_ID}/chats/queue_c1`;
        render(<AppProvider><ProjectView scope={{ kind: 'global' }} chats={[]} taskId="queue_c1" choices={[]} /></AppProvider>);
        const props = chatProps.find(p => p.taskId === 'queue_c1');
        expect(props?.onChatDeleted).toBeTypeOf('function');
        props!.onChatDeleted!('queue_c1');
        expect(window.location.hash).toBe(`#repos/${GLOBAL_WORKSPACE_ID}/chats`);
    });

    it('routes a project chat to the project landing page', () => {
        render(<AppProvider><ProjectView scope={{ kind: 'project', project }} chats={[]} taskId="queue_c2" choices={[]} /></AppProvider>);
        const props = chatProps.find(p => p.taskId === 'queue_c2');
        props!.onChatDeleted!('queue_c2');
        expect(window.location.hash).toBe('#repos/group-p/chats');
    });

    it('never offers Delete for the project orchestrator chat', async () => {
        render(<OrchestratorPane project={project} />);
        await waitFor(() => expect(chatProps.some(p => p.taskId === 'queue_o1')).toBe(true));
        expect(chatProps.filter(p => p.taskId === 'queue_o1').every(p => p.onChatDeleted === undefined)).toBe(true);
    });
});
