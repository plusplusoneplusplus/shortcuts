/**
 * Tests for the Projects look's chat list hook: a project lists its own chats
 * (the server moves member repos' chats into the project that owns the repo).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';

const summaries = vi.fn();
vi.mock('../../../../src/react/repos/cloneRegistry', () => ({
    getCocClientForWorkspace: () => ({ processes: { summaries } }),
}));

import { useProjectChats, PROJECT_CHATS_LIMIT } from '../../../../src/react/features/projects-shell/useProjectChats';
import { taskWorkspaceId, buildChats } from '../../../../src/react/features/projects-shell/projectsModel';

const own = [
    { id: 'g1', workspaceId: 'group-a', title: 'Group chat', startTime: '2026-01-03T00:00:00Z' },
    { id: 'm1', workspaceId: 'group-a', title: 'Moved member chat', startTime: '2026-01-01T00:00:00Z' },
    { id: 'm1t', workspaceId: 'group-a', parentProcessId: 'm1', title: 'Its thread', startTime: '2026-01-02T00:00:00Z' },
];

describe('useProjectChats', () => {
    beforeEach(() => {
        summaries.mockReset();
        summaries.mockResolvedValue({ summaries: own, total: own.length });
    });

    it('lists the project workspace chats in one query, threads under their chat', async () => {
        const { result } = renderHook(() => useProjectChats('group-a', 'group-a'));
        await waitFor(() => expect(result.current.chats.map(c => c.summary.id)).toEqual(['g1', 'm1']));
        expect(result.current.chats[1].threads.map(t => t.summary.id)).toEqual(['m1t']);
        expect(summaries).toHaveBeenCalledTimes(1);
        expect(summaries.mock.calls[0][0]).toEqual({ workspace: 'group-a', limit: PROJECT_CHATS_LIMIT });
        expect(result.current.truncated).toBe(false);
    });

    it('flags a list cut at the limit', async () => {
        summaries.mockResolvedValue({ summaries: own, total: 900 });
        const { result } = renderHook(() => useProjectChats('group-a', 'group-a'));
        await waitFor(() => expect(result.current.truncated).toBe(true));
    });

    it('reports a failed read', async () => {
        summaries.mockRejectedValue(new Error('gone'));
        const { result } = renderHook(() => useProjectChats('group-a', 'group-a'));
        await waitFor(() => expect(result.current.error).toBe('gone'));
        expect(result.current.chats).toEqual([]);
    });

    it('skips fetching without a project', () => {
        renderHook(() => useProjectChats(null, null));
        expect(summaries).not.toHaveBeenCalled();
    });
});

describe('taskWorkspaceId', () => {
    it('opens a chat or thread against its own workspace', () => {
        const chats = buildChats([...own, { id: 'x1', workspaceId: 'ws-1', title: 'Kept in repo', startTime: '2026-01-04T00:00:00Z' }] as never);
        expect(taskWorkspaceId(chats, 'x1', 'group-a')).toBe('ws-1');
        expect(taskWorkspaceId(chats, 'm1t', 'group-a')).toBe('group-a');
        expect(taskWorkspaceId(chats, 'missing', 'group-a')).toBe('group-a');
        expect(taskWorkspaceId(chats, null, 'group-a')).toBe('group-a');
    });
});
