/**
 * Inbox rows for chats in this computer's sandboxes open as sandbox threads
 * of the project whose links name the sandbox (no sandbox hosting needed).
 * Rows that can't be traced, and any other row, can be resolved from the Inbox.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

const mockResolve = vi.fn();
vi.mock('../../../../src/react/api/chatUpdates', () => ({
    setChatResolved: (...args: unknown[]) => mockResolve(...args),
}));
vi.mock('../../../../src/react/api/cocClient', () => ({
    getSpaCocClient: () => ({}),
}));
const mockListRemoteProjectChats = vi.fn();
vi.mock('../../../../src/react/repos/repoGroupService', () => ({
    listRemoteProjectChats: (...args: unknown[]) => mockListRemoteProjectChats(...args),
}));

import { InboxView, resolveSandboxInboxHref } from '../../../../src/react/features/projects-shell/InboxView';
import type { ShellProject } from '../../../../src/react/features/projects-shell/projectsModel';

const coc = { workspaceId: 'group-coc', selectionId: 'group-coc', name: 'CoC', kind: 'group' } as unknown as ShellProject;
const other = { workspaceId: 'group-x', selectionId: 'group-x', name: 'X', kind: 'group' } as unknown as ShellProject;
const remote = { workspaceId: 'group-r', selectionId: 'remote:s:group-r', name: 'R', kind: 'group', baseUrl: 'http://r' } as unknown as ShellProject;
const summary = (id: string, workspaceId: string) => ({ id, workspaceId, title: `Chat ${id}` }) as never;

beforeEach(() => {
    mockResolve.mockReset();
    mockResolve.mockResolvedValue({ resolution: { resolved: true } });
    mockListRemoteProjectChats.mockReset();
    window.location.hash = '';
});

describe('resolveSandboxInboxHref', () => {
    it('finds the local project whose link names the sandbox', async () => {
        mockListRemoteProjectChats.mockImplementation(async (id: string) => id === 'group-coc'
            ? [{ id: 'link1', sandboxId: 'sb1', workspaceId: 'sandbox-sb1', processId: 'queue_1' }]
            : [{ id: 'linkX', sandboxId: 'sb9', workspaceId: 'sandbox-sb9', processId: 'queue_9' }]);
        expect(await resolveSandboxInboxHref(summary('queue_1', 'sandbox-sb1'), [other, coc, remote])).toBe('#repos/group-coc/remote-chats/link1');
        expect(await resolveSandboxInboxHref(summary('queue_2', 'sandbox-sb1'), [other, coc])).toBe('#repos/group-coc/remote-chats/link1/queue_2');
        // Remote projects' links live on their servers, not here.
        expect(mockListRemoteProjectChats).not.toHaveBeenCalledWith('group-r');
    });

    it('is null for project chats and for sandboxes no project links', async () => {
        expect(await resolveSandboxInboxHref(summary('queue_1', 'ws-one'), [coc])).toBeNull();
        mockListRemoteProjectChats.mockResolvedValueOnce([]);
        expect(await resolveSandboxInboxHref(summary('queue_1', 'sandbox-gone'), [coc])).toBeNull();
        mockListRemoteProjectChats.mockRejectedValueOnce(new Error('boom'));
        expect(await resolveSandboxInboxHref(summary('queue_1', 'sandbox-gone'), [coc])).toBeNull();
    });
});

describe('InboxView', () => {
    const items = [{ key: 'queue_1', title: 'Chat queue_1', summary: summary('queue_1', 'sandbox-gone'), state: 'failed' as const }];

    it('opens a traced sandbox chat in its project', async () => {
        mockListRemoteProjectChats.mockResolvedValue([{ id: 'link1', sandboxId: 'gone', workspaceId: 'sandbox-gone', processId: 'queue_1' }]);
        render(<InboxView items={items} projects={[coc]} />);
        fireEvent.click(screen.getByTestId('projects-inbox-item'));
        await waitFor(() => expect(window.location.hash).toBe('#repos/group-coc/remote-chats/link1'));
    });

    it('says when a sandbox chat cannot be traced, and Resolve clears the row', async () => {
        mockListRemoteProjectChats.mockResolvedValue([]);
        render(<InboxView items={items} projects={[coc]} />);
        fireEvent.click(screen.getByTestId('projects-inbox-item'));
        await screen.findByTestId('projects-inbox-untraceable');
        expect(window.location.hash).toBe('');

        await act(async () => { fireEvent.click(screen.getByTestId('projects-inbox-resolve')); });
        expect(mockResolve).toHaveBeenCalledWith('queue_1', true);
        expect(screen.queryByTestId('projects-inbox-item')).toBeNull();
    });
});
