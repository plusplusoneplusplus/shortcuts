/**
 * The Threads tab re-lists PR bindings (one ListPullRequestChats per repo) only
 * when a thread is added or changes stage, not on every activity tick of a
 * streaming chat.
 */

import { describe, it, expect, vi } from 'vitest';
import { render } from '@testing-library/react';
import type { RemoteProjectChat } from '@plusplusoneplusplus/coc-shared/coc';
import type { ShellProject } from '../../../../src/react/features/projects-shell/projectsModel';

vi.mock('../../../../src/react/repos/repoGroupService', async importOriginal => ({
    ...(await importOriginal<object>()),
    getRepoGroup: vi.fn().mockResolvedValue({ id: 'group-p', name: 'Platform', members: [], adoptedAt: '2026-12-01T00:00:00Z' }),
    updateProjectThreads: vi.fn().mockResolvedValue({}),
}));
const sandboxChats = vi.hoisted(() => ({ current: null as RemoteProjectChat[] | null }));
vi.mock('../../../../src/react/features/projects-shell/RemoteProjectChats', async importOriginal => ({
    ...(await importOriginal<object>()),
    useRemoteProjectChats: () => ({ chats: sandboxChats.current, error: null, reload: vi.fn() }),
    RemoteChatPane: ({ processId, onOpenProcess }: any) => <button data-testid="restart-sandbox" data-task={processId} onClick={() => onOpenProcess('queue_restart')}>Restart sandbox</button>,
}));
vi.mock('../../../../src/react/features/projects-shell/ArtifactStrip', () => ({
    useArtifacts: () => [],
    ArtifactStrip: () => null,
}));
vi.mock('../../../../src/react/features/projects-shell/useSeenMap', () => ({ useSeenMap: () => null }));
const bindingKeys = vi.hoisted(() => [] as string[]);
vi.mock('../../../../src/react/features/projects-shell/useThreadPrBindings', () => ({ useThreadPrBindings: (_ids: string[], key: string) => { bindingKeys.push(key); return new Map(); } }));
vi.mock('../../../../src/react/features/chat/ChatDetail', async () => {
    const { useChatHeaderAccessory } = await import('../../../../src/react/features/chat/ChatHeaderExtraActions');
    return { ChatDetail: ({ taskId, workspaceId, onOpenProcess }: any) => (
        <>{useChatHeaderAccessory()}<button data-testid="restart-local" data-task={taskId} data-ws={workspaceId} onClick={() => onOpenProcess('queue_restart')}>Restart local</button></>
    ) };
});

import { AppProvider } from '../../../../src/react/contexts/AppContext';
import { ThreadsPane, type ChatsLoad } from '../../../../src/react/features/projects-shell/ProjectView';
import { buildChats } from '../../../../src/react/features/projects-shell/projectsModel';

const project: ShellProject = { selectionId: 'group-p', workspaceId: 'group-p', name: 'Platform', kind: 'group', icon: 'code', color: 'blue' };
const scope = { kind: 'project' as const, project };
const load = (over: Partial<ChatsLoad> = {}): ChatsLoad => ({ loaded: true, error: null, retry: vi.fn(), ...over });

const chatAt = (activity: string, status = 'running') => buildChats([{ id: 'c1', workspaceId: 'group-p', title: 'Fix the build', status,
    startTime: '2026-12-01T00:00:00Z', lastActivityAt: activity, lastEventAt: activity }] as never);

describe('ThreadsPane PR bindings refresh key', () => {
    it('keeps the key across activity ticks and changes it when the thread changes stage', () => {
        const { rerender } = render(<ThreadsPane scope={scope} chats={chatAt('2026-12-01T00:00:01Z')} chatsLoad={load()} taskId={null} />);
        const first = bindingKeys.at(-1);
        rerender(<ThreadsPane scope={scope} chats={chatAt('2026-12-01T00:00:09Z')} chatsLoad={load()} taskId={null} />);
        expect(bindingKeys.at(-1)).toBe(first);
        rerender(<ThreadsPane scope={scope} chats={chatAt('2026-12-01T00:00:09Z', 'completed')} chatsLoad={load()} taskId={null} />);
        expect(bindingKeys.at(-1)).not.toBe(first);
    });
});
