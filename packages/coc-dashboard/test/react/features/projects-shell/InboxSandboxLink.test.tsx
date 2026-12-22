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
const mockListSandboxThreads = vi.fn();
vi.mock('../../../../src/react/repos/repoGroupService', () => ({
    listSandboxThreads: (...args: unknown[]) => mockListSandboxThreads(...args),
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
    mockListSandboxThreads.mockReset();
    window.location.hash = '';
});

describe('resolveSandboxInboxHref', () => {
    it('finds the local project whose link names the sandbox', async () => {
        mockListSandboxThreads.mockImplementation(async (id: string) => id === 'group-coc'
            ? [{ id: 'link1', sandboxId: 'sb1', workspaceId: 'sandbox-sb1', chatId: 'queue_1' }]
            : [{ id: 'linkX', sandboxId: 'sb9', workspaceId: 'sandbox-sb9', chatId: 'queue_9' }]);
        expect(await resolveSandboxInboxHref(summary('queue_1', 'sandbox-sb1'), [other, coc, remote])).toBe('#repos/group-coc/remote-chats/link1');
        expect(await resolveSandboxInboxHref(summary('queue_2', 'sandbox-sb1'), [other, coc])).toBe('#repos/group-coc/remote-chats/link1/queue_2');
        // Remote projects' links live on their servers, not here.
        expect(mockListSandboxThreads).not.toHaveBeenCalledWith('group-r');
    });

    it('is null for project chats and for sandboxes no project links', async () => {
        expect(await resolveSandboxInboxHref(summary('queue_1', 'ws-one'), [coc])).toBeNull();
        mockListSandboxThreads.mockResolvedValueOnce([]);
        expect(await resolveSandboxInboxHref(summary('queue_1', 'sandbox-gone'), [coc])).toBeNull();
        mockListSandboxThreads.mockRejectedValueOnce(new Error('boom'));
        expect(await resolveSandboxInboxHref(summary('queue_1', 'sandbox-gone'), [coc])).toBeNull();
    });
});

describe('InboxView', () => {
    const items = [{ key: 'queue_1', title: 'Chat queue_1', summary: summary('queue_1', 'sandbox-gone'), state: 'failed' as const }];

    it('keeps the time in the thread link and reveals Resolve without hover or on keyboard focus', () => {
        render(<InboxView items={[{ ...items[0], activityAt: new Date().toISOString() }]} projects={[coc]} />);
        const time = screen.getByTestId('projects-inbox-time');
        const button = screen.getByTestId('projects-inbox-resolve');
        expect(time.closest('a')).toBe(screen.getByTestId('projects-inbox-item'));
        expect(button).toHaveClass('[@media(hover:none)]:static', '[@media(pointer:coarse)]:static', '[@media(hover:none)]:min-h-9', '[@media(pointer:coarse)]:min-h-9');
        expect(button).toHaveClass('[@media(hover:hover)_and_(pointer:fine)]:pointer-events-none', '[@media(hover:hover)_and_(pointer:fine)]:opacity-0', 'group-hover:pointer-events-auto', 'focus:pointer-events-auto', 'focus:opacity-100');
        fireEvent.click(time);
        expect(mockResolve).not.toHaveBeenCalled();
    });

    it('opens a traced sandbox chat in its project', async () => {
        mockListSandboxThreads.mockResolvedValue([{ id: 'link1', sandboxId: 'gone', workspaceId: 'sandbox-gone', chatId: 'queue_1' }]);
        render(<InboxView items={items} projects={[coc]} />);
        fireEvent.click(screen.getByTestId('projects-inbox-item'));
        await waitFor(() => expect(window.location.hash).toBe('#repos/group-coc/remote-chats/link1'));
    });

    it('says when a sandbox chat cannot be traced, and refreshes after Resolve', async () => {
        mockListSandboxThreads.mockResolvedValue([]);
        const retry = vi.fn();
        render(<InboxView items={items} projects={[coc]} read={{ status: 'ready', retry }} />);
        fireEvent.click(screen.getByTestId('projects-inbox-item'));
        await screen.findByTestId('projects-inbox-untraceable');
        expect(window.location.hash).toBe('');
        expect(screen.getByTestId('projects-inbox-resolve')).not.toHaveClass('[@media(hover:hover)_and_(pointer:fine)]:pointer-events-none');

        await act(async () => { fireEvent.click(screen.getByTestId('projects-inbox-resolve')); });
        expect(mockResolve).toHaveBeenCalledWith('queue_1', true);
        expect(retry).toHaveBeenCalled();
    });
});
