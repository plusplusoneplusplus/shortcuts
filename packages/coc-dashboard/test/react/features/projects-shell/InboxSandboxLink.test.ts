/**
 * Inbox rows for chats in this computer's sandboxes open as sandbox threads
 * of the project that started the sandbox, not as `#repos/sandbox-<id>/...`
 * (which shows "This project is not available").
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockRequest = vi.fn();
vi.mock('../../../../src/react/api/cocClient', () => ({
    getSpaCocClient: () => ({ request: mockRequest }),
}));
const mockListRemoteProjectChats = vi.fn();
vi.mock('../../../../src/react/repos/repoGroupService', () => ({
    listRemoteProjectChats: (...args: unknown[]) => mockListRemoteProjectChats(...args),
}));

import { resolveInboxHref } from '../../../../src/react/features/projects-shell/InboxView';
import type { ShellProject } from '../../../../src/react/features/projects-shell/projectsModel';

const project = { workspaceId: 'group-coc', selectionId: 'group-coc', name: 'CoC' } as unknown as ShellProject;
const summary = (id: string, workspaceId: string) => ({ id, workspaceId }) as never;

beforeEach(() => {
    mockRequest.mockReset();
    mockListRemoteProjectChats.mockReset();
});

describe('resolveInboxHref', () => {
    it('keeps the plain chat link for a project chat', async () => {
        expect(await resolveInboxHref(summary('queue_1', 'ws-one'), [project])).toBe('#repos/ws-one/chats/queue_1');
        expect(mockRequest).not.toHaveBeenCalled();
    });

    it('opens a sandbox chat as its project\'s sandbox thread', async () => {
        mockRequest.mockResolvedValue({ id: 'sb1', origin: { server: 'me', project: 'group-coc' } });
        mockListRemoteProjectChats.mockResolvedValue([
            { id: 'linkOther', sandboxId: 'sb2', processId: 'queue_9' },
            { id: 'link1', sandboxId: 'sb1', processId: 'queue_1' },
        ]);
        expect(await resolveInboxHref(summary('queue_1', 'sandbox-sb1'), [project])).toBe('#repos/group-coc/remote-chats/link1');
        expect(mockRequest).toHaveBeenCalledWith('/sandboxes/sb1');
        expect(mockListRemoteProjectChats).toHaveBeenCalledWith('group-coc');
    });

    it('opens another chat in that sandbox by its process id', async () => {
        mockRequest.mockResolvedValue({ origin: { project: 'group-coc' } });
        mockListRemoteProjectChats.mockResolvedValue([{ id: 'link1', sandboxId: 'sb1', processId: 'queue_1' }]);
        expect(await resolveInboxHref(summary('queue_2', 'sandbox-sb1'), [project])).toBe('#repos/group-coc/remote-chats/link1/queue_2');
    });

    it('falls back to the plain link when the sandbox cannot be traced', async () => {
        mockRequest.mockRejectedValueOnce(new Error('404'));
        expect(await resolveInboxHref(summary('queue_1', 'sandbox-sb1'), [project])).toBe('#repos/sandbox-sb1/chats/queue_1');

        mockRequest.mockResolvedValueOnce({ origin: { project: 'group-elsewhere' } });
        expect(await resolveInboxHref(summary('queue_1', 'sandbox-sb1'), [project])).toBe('#repos/sandbox-sb1/chats/queue_1');

        mockRequest.mockResolvedValueOnce({ origin: { project: 'group-coc' } });
        mockListRemoteProjectChats.mockResolvedValueOnce([]);
        expect(await resolveInboxHref(summary('queue_1', 'sandbox-sb1'), [project])).toBe('#repos/sandbox-sb1/chats/queue_1');
    });
});
