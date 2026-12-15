/**
 * QuickSwitcher — Ctrl/Cmd+K dialog gated by the live quickSwitcher flag.
 *
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

let mockEnabled = true;
let mockProjectsShell = false;
const summaries = vi.fn();
const search = vi.fn();
const getRepoGroup = vi.hoisted(() => vi.fn());

vi.mock('../../../src/react/utils/config', async () => {
    const actual = await vi.importActual<any>('../../../src/react/utils/config');
    return { ...actual, isQuickSwitcherEnabled: () => mockEnabled, isProjectsShellEnabled: () => mockProjectsShell };
});
vi.mock('../../../src/react/repos/repoGroupService', () => ({ getRepoGroup }));
vi.mock('../../../src/react/api/cocClient', () => ({
    getSpaCocClient: () => ({ processes: { summaries, search } }),
    getSpaCocClientErrorMessage: (_err: unknown, fallback: string) => fallback,
}));

import { snippetParts, onePerChat } from '../../../src/react/layout/quick-switcher/searchSnippets';
import { QuickSwitcher } from '../../../src/react/layout/quick-switcher/QuickSwitcher';
import { publishDashboardTopology } from '../../../src/react/shared/dashboard-discovery/topology';

function pressCtrlK(target: EventTarget = document.body) {
    act(() => {
        target.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true }));
    });
}

describe('QuickSwitcher', () => {
    it('deduplicates chat hits and strips snippet markup', () => {
        expect(onePerChat([{ processId: 'a' }, { processId: 'a' }] as any)).toHaveLength(1);
        expect(snippetParts('a <mark>b</mark><b>c</b>')).toEqual([{ text: 'a ', hit: false }, { text: 'b', hit: true }, { text: 'c', hit: false }]);
    });
    beforeEach(() => {
        mockEnabled = true;
        mockProjectsShell = false;
        getRepoGroup.mockReset();
        getRepoGroup.mockRejectedValue(new Error('not a project'));
        search.mockReset();
        search.mockResolvedValue({ results: [] });
        window.location.hash = '';
        localStorage.clear();
        summaries.mockResolvedValue({
            summaries: [{ id: 'p1', workspaceId: 'ws-a', customTitle: 'Fix flaky test', activityAt: '2026-12-01T00:00:00Z' }],
            total: 1, limit: 200, offset: 0,
        });
        publishDashboardTopology(null, [
            { id: 'ws-a', name: 'alpha', rootPath: 'a' } as any,
            { id: 'ws-b', name: 'beta', rootPath: 'b' } as any,
        ]);
    });
    afterEach(() => { cleanup(); summaries.mockReset(); });

    it('opens on Ctrl+K and lists workspaces, chats and pages', async () => {
        render(<QuickSwitcher />);
        expect(screen.queryByTestId('quick-switcher-input')).toBeNull();
        pressCtrlK();
        expect(screen.getByTestId('quick-switcher-input')).toBeTruthy();
        await waitFor(() => expect(screen.getByText('Fix flaky test')).toBeTruthy());
        expect(screen.getAllByText('alpha').length).toBeGreaterThan(0);
        expect(screen.getByText('Settings')).toBeTruthy();
        expect(summaries).toHaveBeenCalledWith({ type: 'chat', archived: false, limit: 200 }, expect.anything());
    });

    it('filters as you type and Enter navigates to the selected item', async () => {
        render(<QuickSwitcher />);
        pressCtrlK();
        await waitFor(() => expect(screen.getByText('Fix flaky test')).toBeTruthy());
        const input = screen.getByTestId('quick-switcher-input');
        fireEvent.change(input, { target: { value: 'flaky' } });
        const items = screen.getAllByTestId('quick-switcher-item');
        expect(items).toHaveLength(1);
        fireEvent.keyDown(input, { key: 'Enter' });
        expect(window.location.hash).toBe('#repos/ws-a/chats/p1');
        expect(screen.queryByTestId('quick-switcher-input')).toBeNull();
    });

    it('moves the selection with arrow keys', () => {
        render(<QuickSwitcher />);
        pressCtrlK();
        const input = screen.getByTestId('quick-switcher-input');
        fireEvent.change(input, { target: { value: 'a' } });
        fireEvent.keyDown(input, { key: 'ArrowDown' });
        const items = screen.getAllByTestId('quick-switcher-item');
        expect(items[1].getAttribute('aria-selected')).toBe('true');
        fireEvent.keyDown(input, { key: 'ArrowUp' });
        expect(screen.getAllByTestId('quick-switcher-item')[0].getAttribute('aria-selected')).toBe('true');
    });

    it('ignores Ctrl+K inside an editable element', () => {
        render(<QuickSwitcher />);
        const textarea = document.createElement('textarea');
        document.body.appendChild(textarea);
        pressCtrlK(textarea);
        expect(screen.queryByTestId('quick-switcher-input')).toBeNull();
        textarea.remove();
    });

    it('does nothing while the flag is off', () => {
        mockEnabled = false;
        render(<QuickSwitcher />);
        pressCtrlK();
        expect(screen.queryByTestId('quick-switcher-input')).toBeNull();
    });

    it('records visited hashes and lists them first under Recent with machine and time', async () => {
        render(<QuickSwitcher />);
        act(() => {
            window.location.hash = '#repos/ws-b/git';
            window.dispatchEvent(new HashChangeEvent('hashchange'));
        });
        pressCtrlK();
        await waitFor(() => expect(screen.getByText('Fix flaky test')).toBeTruthy());
        const sections = screen.getAllByTestId('quick-switcher-section').map(s => s.textContent);
        expect(sections[0]).toBe('Recents');
        const first = screen.getAllByTestId('quick-switcher-item')[0];
        expect(first.textContent).toContain('beta');
        expect(first.getAttribute('aria-selected')).toBe('true');
        expect(first.querySelector('[data-testid="quick-switcher-last-used"]')?.textContent).toBe('just now');
        expect(first.querySelector('[data-testid="quick-switcher-detail"]')?.textContent).toBeTruthy();
        // The chat row names its workspace on the second line.
        const chat = screen.getAllByTestId('quick-switcher-item').find(el => el.textContent?.includes('Fix flaky test'))!;
        expect(chat.querySelector('[data-testid="quick-switcher-detail"]')?.textContent).toContain('alpha');
        // Enter on the empty query reopens the last used item.
        fireEvent.keyDown(screen.getByTestId('quick-switcher-input'), { key: 'Enter' });
        expect(window.location.hash).toBe('#repos/ws-b');
    });

    it('still shows workspaces when the chat fetch fails', async () => {
        summaries.mockRejectedValue(new Error('offline'));
        render(<QuickSwitcher />);
        pressCtrlK();
        expect(screen.getByText('beta')).toBeTruthy();
        await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Recent chats could not be loaded.'));
    });
    it('searches messages, renders safe highlights, and opens a full-text result', async () => {
        search.mockResolvedValue({ results: [
            { processId: 'content', workspaceId: 'ws-b', processTitle: 'Hidden message', snippet: '<b>safe</b> <mark>needle</mark><img src=x>', startTime: '', promptPreview: '' },
            { processId: 'content', workspaceId: 'ws-b', processTitle: 'Duplicate', snippet: '' },
        ] });
        render(<QuickSwitcher />);
        pressCtrlK();
        const input = screen.getByRole('combobox');
        fireEvent.change(input, { target: { value: 'needle' } });
        expect(screen.getByText('Searching chats…')).toBeTruthy();
        await waitFor(() => expect(screen.getByText('Hidden message')).toBeTruthy());
        expect(screen.getAllByRole('option')).toHaveLength(1);
        expect(screen.getByText('needle').tagName).toBe('MARK');
        expect(screen.getByRole('listbox').querySelector('img')).toBeNull();
        fireEvent.keyDown(input, { key: 'Enter' });
        expect(window.location.hash).toBe('#repos/ws-b/chats/content');
    });

    it('ignores stale responses even when the transport ignores abort', async () => {
        let oldReply!: (value: unknown) => void;
        search.mockImplementationOnce(() => new Promise(resolve => { oldReply = resolve; }));
        render(<QuickSwitcher />);
        pressCtrlK();
        const input = screen.getByRole('combobox');
        fireEvent.change(input, { target: { value: 'old' } });
        await waitFor(() => expect(search).toHaveBeenCalledTimes(1));
        fireEvent.change(input, { target: { value: 'new' } });
        await waitFor(() => expect(search).toHaveBeenCalledTimes(2));
        await act(async () => oldReply({ results: [{ processId: 'stale', workspaceId: 'ws-a', processTitle: 'Stale reply' }] }));
        expect(screen.queryByText('Stale reply')).toBeNull();
    });

    it('filters categories, handles empty navigation, and restores focus on Escape', async () => {
        const trigger = document.createElement('button');
        document.body.appendChild(trigger);
        trigger.focus();
        render(<QuickSwitcher />);
        pressCtrlK(trigger);
        const input = screen.getByRole('combobox');
        expect(document.activeElement).toBe(input);
        fireEvent.click(screen.getByRole('button', { name: 'Projects & repos' }));
        expect(screen.getAllByRole('option').every(row => row.dataset.kind === 'workspace')).toBe(true);
        fireEvent.change(input, { target: { value: 'zzzzzz' } });
        await waitFor(() => expect(screen.getByTestId('quick-switcher-empty')).toBeTruthy());
        fireEvent.keyDown(input, { key: 'ArrowDown' });
        fireEvent.keyDown(input, { key: 'Enter' });
        expect(screen.getByRole('dialog')).toBeTruthy();
        expect(input.getAttribute('aria-activedescendant')).toBeNull();
        fireEvent.keyDown(input, { key: 'Escape' });
        expect(screen.queryByRole('dialog')).toBeNull();
        expect(document.activeElement).toBe(trigger);
        trigger.remove();
    });

    it('shows attention, recents and actions without duplicates', async () => {
        summaries.mockResolvedValue({ summaries: [
            { id: 'ask', workspaceId: 'ws-a', title: 'Waiting', pendingAskUserCount: 1 },
            { id: 'recent', workspaceId: 'ws-b', title: 'Recent chat', activityAt: new Date().toISOString() },
        ] });
        render(<QuickSwitcher />);
        pressCtrlK();
        await waitFor(() => expect(screen.getByText('Waiting')).toBeTruthy());
        expect(screen.getAllByTestId('quick-switcher-section').map(el => el.textContent)).toEqual(['Needs attention', 'Recents', 'Actions', 'Projects & repos']);
        expect(screen.getAllByText('Waiting')).toHaveLength(1);
    });

    it('shows search failures while preserving local navigation', async () => {
        search.mockRejectedValue(new Error('offline'));
        render(<QuickSwitcher />);
        pressCtrlK();
        fireEvent.change(screen.getByRole('combobox'), { target: { value: 'alpha' } });
        await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Chat search failed.'));
        expect(screen.getByText('alpha')).toBeTruthy();
    });

    it('opens through the existing Search event and cancels message search when filtering repos', async () => {
        render(<QuickSwitcher />);
        act(() => window.dispatchEvent(new Event('coc:open-quick-switcher')));
        const input = screen.getByRole('combobox');
        fireEvent.change(input, { target: { value: 'flaky' } });
        await waitFor(() => expect(search).toHaveBeenCalledOnce());
        fireEvent.click(screen.getByRole('button', { name: 'Projects & repos' }));
        expect(screen.queryAllByRole('option').every(row => row.dataset.kind === 'workspace')).toBe(true);
        expect(screen.queryByText('Searching chats…')).toBeNull();
        fireEvent.change(input, { target: { value: '' } });
        expect(screen.getByText('alpha')).toBeTruthy();
    });

    describe('a project\'s own chat', () => {
        const ownChatSummary = { id: 'queue_own', workspaceId: 'group-coc', title: 'Started simple chat in remote sandbox', activityAt: '2026-12-02T00:00:00Z' };
        const threadSummary = { id: 'queue_thread', workspaceId: 'group-coc', title: 'Sandbox parked thread', activityAt: '2026-12-01T00:00:00Z' };
        beforeEach(() => {
            publishDashboardTopology(null, [
                { id: 'ws-a', name: 'alpha', rootPath: 'a' } as any,
                { id: 'group-coc', name: 'CoC', virtual: true } as any,
                // A remote project with the same bare id: never asked, never relabeled.
                { id: 'group-coc', name: 'CoC far', virtual: true, baseUrl: 'http://remote.test', remote: { serverId: 'srv1', serverLabel: 'Box', baseUrl: 'http://remote.test', serverKind: 'url', connection: 'online' } } as any,
            ]);
            summaries.mockResolvedValue({ summaries: [ownChatSummary, threadSummary] });
            getRepoGroup.mockResolvedValue({ id: 'group-coc', name: 'CoC', members: [], orchestratorProcessId: 'queue_own' });
        });

        async function searchFor(query: string) {
            render(<QuickSwitcher />);
            pressCtrlK();
            const input = screen.getByRole('combobox');
            fireEvent.change(input, { target: { value: query } });
            return input;
        }

        it('labels a message hit with the project name and "Project chat", and Enter opens the project page', async () => {
            mockProjectsShell = true;
            search.mockResolvedValue({ results: [
                { processId: 'queue_own', workspaceId: 'group-coc', processTitle: 'Started simple chat in remote sandbox', snippet: 'the <mark>sandbox parked</mark> state', turnIndex: 4, startTime: '', promptPreview: '' },
            ] });
            const input = await searchFor('sandbox parked');
            await waitFor(() => expect(screen.getByText('parked', { exact: false, selector: 'mark' })).toBeTruthy());
            const own = screen.getAllByTestId('quick-switcher-item').find(row => row.textContent?.includes('Project chat'))!;
            expect(own.textContent).toContain('CoC');
            expect(own.textContent).not.toContain('Started simple chat in remote sandbox');
            expect(getRepoGroup).toHaveBeenCalledWith('group-coc');
            expect(getRepoGroup).toHaveBeenCalledTimes(1);
            fireEvent.mouseMove(own);
            fireEvent.keyDown(input, { key: 'Enter' });
            expect(window.location.hash).toBe('#repos/group-coc/project');
        });

        it('opens the project page on click, and other chats in the project keep their title and chat link', async () => {
            mockProjectsShell = true;
            search.mockResolvedValue({ results: [
                { processId: 'queue_own', workspaceId: 'group-coc', processTitle: 'Started simple chat in remote sandbox', snippet: '<mark>parked</mark>', turnIndex: 1, startTime: '', promptPreview: '' },
            ] });
            await searchFor('parked');
            await waitFor(() => expect(screen.getByText('Project chat')).toBeTruthy());
            expect(screen.getByText('Sandbox parked thread')).toBeTruthy();
            fireEvent.click(screen.getByText('Project chat'));
            expect(window.location.hash).toBe('#repos/group-coc/project');
            await searchFor('parked');
            await waitFor(() => expect(screen.getByText('Sandbox parked thread')).toBeTruthy());
            fireEvent.click(screen.getByText('Sandbox parked thread'));
            expect(window.location.hash).toBe('#repos/group-coc/chats/queue_thread');
        });

        it('lists the own chat under the project name in the empty-query Recents and opens the project on click', async () => {
            mockProjectsShell = true;
            render(<QuickSwitcher />);
            pressCtrlK();
            await waitFor(() => expect(screen.getByText('Project chat')).toBeTruthy());
            const own = screen.getByText('Project chat').closest('[data-testid="quick-switcher-item"]')!;
            expect(own.textContent).toContain('CoC');
            fireEvent.click(own);
            expect(window.location.hash).toBe('#repos/group-coc/project');
        });

        it('keeps the chat link in the classic look, with the project label', async () => {
            const input = await searchFor('CoC');
            await waitFor(() => expect(screen.getByText('Project chat')).toBeTruthy());
            const own = screen.getByText('Project chat').closest('[data-testid="quick-switcher-item"]') as HTMLElement;
            fireEvent.mouseMove(own);
            fireEvent.keyDown(input, { key: 'Enter' });
            expect(window.location.hash).toBe('#repos/group-coc/chats/queue_own');
        });

        it('shows the chat as an ordinary chat when the project details fail', async () => {
            mockProjectsShell = true;
            getRepoGroup.mockRejectedValue(new Error('offline'));
            await searchFor('remote sandbox');
            await waitFor(() => expect(screen.getByText('Started simple chat in remote sandbox')).toBeTruthy());
            expect(screen.queryByText('Project chat')).toBeNull();
            fireEvent.click(screen.getByText('Started simple chat in remote sandbox'));
            expect(window.location.hash).toBe('#repos/group-coc/chats/queue_own');
        });
    });
});
