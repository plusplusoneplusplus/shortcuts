/**
 * Tests for the Projects look's chat list hook: a multi-repo project lists its
 * own chats plus its member repos' chats, as the classic repo group view did.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';

const summaries = vi.fn();
const getRepoGroup = vi.fn();
vi.mock('../../../../src/react/repos/cloneRegistry', () => ({
    getCocClientForWorkspace: () => ({ processes: { summaries } }),
}));
vi.mock('../../../../src/react/repos/repoGroupService', () => ({
    getRepoGroup: (...args: unknown[]) => getRepoGroup(...args),
}));

import { mergeSummaries, useProjectChats, useProjectMemberIds } from '../../../../src/react/features/projects-shell/useProjectChats';
import { taskWorkspaceId, buildChats, type ShellProject } from '../../../../src/react/features/projects-shell/projectsModel';

const byWorkspace: Record<string, unknown[]> = {
    'group-a': [{ id: 'g1', workspaceId: 'group-a', title: 'Group chat', startTime: '2026-01-03T00:00:00Z' }],
    'ws-1': [
        { id: 'm1', workspaceId: 'ws-1', title: 'Old member chat', startTime: '2026-01-01T00:00:00Z' },
        { id: 'm1t', workspaceId: 'ws-1', parentProcessId: 'm1', title: 'Its thread', startTime: '2026-01-02T00:00:00Z' },
    ],
    'ws-2': [{ id: 'm2', workspaceId: 'ws-2', title: 'Other member chat', startTime: '2026-01-04T00:00:00Z' }],
};

const group: ShellProject = { selectionId: 'group-a', workspaceId: 'group-a', name: 'Shop', kind: 'group' };

describe('useProjectChats', () => {
    beforeEach(() => {
        summaries.mockReset();
        summaries.mockImplementation((query: { workspace: string }) => Promise.resolve({ summaries: byWorkspace[query.workspace] ?? [] }));
        getRepoGroup.mockReset();
    });

    it('lists only the workspace chats when there are no members', async () => {
        const { result } = renderHook(() => useProjectChats('group-a', 'group-a'));
        await waitFor(() => expect(result.current.chats.map(c => c.summary.id)).toEqual(['g1']));
        expect(summaries).toHaveBeenCalledTimes(1);
    });

    it('adds member repos chats, newest first, threads kept under their chat', async () => {
        const members = ['ws-1', 'ws-2', 'group-a'];
        const { result } = renderHook(() => useProjectChats('group-a', 'group-a', members));
        await waitFor(() => expect(result.current.chats.map(c => c.summary.id)).toEqual(['m2', 'g1', 'm1']));
        expect(result.current.chats[2].threads.map(t => t.summary.id)).toEqual(['m1t']);
        expect(summaries.mock.calls.map(c => c[0].workspace)).toEqual(['group-a', 'ws-1', 'ws-2']);
    });

    it('still shows the project chats when a member cannot be read', async () => {
        summaries.mockImplementation((query: { workspace: string }) => query.workspace === 'ws-1'
            ? Promise.reject(new Error('gone'))
            : Promise.resolve({ summaries: byWorkspace[query.workspace] ?? [] }));
        const { result } = renderHook(() => useProjectChats('group-a', 'group-a', ['ws-1', 'ws-2']));
        await waitFor(() => expect(result.current.chats.map(c => c.summary.id)).toEqual(['m2', 'g1']));
        expect(result.current.error).toBeNull();
    });

    it('reads a group project members, and none for a single repo', async () => {
        getRepoGroup.mockResolvedValue({ members: [{ workspaceId: 'ws-1', stale: false }, { workspaceId: 'ws-2', stale: true }] });
        const { result } = renderHook(() => useProjectMemberIds(group));
        await waitFor(() => expect(result.current).toEqual(['ws-1', 'ws-2']));
        expect(getRepoGroup).toHaveBeenCalledWith('group-a', undefined);

        const repo = renderHook(() => useProjectMemberIds({ ...group, workspaceId: 'ws-1', selectionId: 'ws-1', kind: 'repo' }));
        expect(repo.result.current).toEqual([]);
        expect(getRepoGroup).toHaveBeenCalledTimes(1);
    });
});

describe('member chat helpers', () => {
    it('dedupes summaries by id across pages', () => {
        expect(mergeSummaries([[{ id: 'a' }, { id: 'b' }], [{ id: 'a' }, { id: 'c' }]]).map(s => s.id)).toEqual(['a', 'b', 'c']);
    });

    it('opens a chat or thread against its own workspace', () => {
        const chats = buildChats(mergeSummaries(Object.values(byWorkspace) as never));
        expect(taskWorkspaceId(chats, 'm1', 'group-a')).toBe('ws-1');
        expect(taskWorkspaceId(chats, 'm1t', 'group-a')).toBe('ws-1');
        expect(taskWorkspaceId(chats, 'g1', 'group-a')).toBe('group-a');
        expect(taskWorkspaceId(chats, 'missing', 'group-a')).toBe('group-a');
        expect(taskWorkspaceId(chats, null, 'group-a')).toBe('group-a');
    });
});
