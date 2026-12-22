/**
 * The Inbox lists every working thread of this computer's projects, the same
 * way each project's Threads panel lists them: sandbox threads come from the
 * project's sandbox listing (they may run on a remote server, whose chats this
 * server's process list never holds), shown once, under the project's name.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { create, type MessageInitShape } from '@bufbuild/protobuf';
import { SandboxPullRequestState, SandboxState, SandboxThreadState, ThreadMarkSchema, type SandboxThread, type SandboxThreadSchema } from '@plusplusoneplusplus/coc-api';
import { sandboxThread, ts } from '../../../helpers/sandbox-rpc';

const mockSummaries = vi.fn();
vi.mock('../../../../src/react/api/cocClient', async importOriginal => ({
    ...(await importOriginal<object>()),
    getSpaCocClient: () => ({ processes: { summaries: (...args: unknown[]) => mockSummaries(...args) } }),
}));
const mockSetChatResolved = vi.fn();
vi.mock('../../../../src/react/api/chatUpdates', async importOriginal => ({
    ...(await importOriginal<object>()),
    setChatResolved: (...args: unknown[]) => mockSetChatResolved(...args),
}));
const mockListSandboxThreads = vi.fn();
const mockGetRepoGroup = vi.fn();
const mockUpdateProjectThreads = vi.fn();
vi.mock('../../../../src/react/repos/repoGroupService', async importOriginal => ({
    ...(await importOriginal<object>()),
    listSandboxThreads: (...args: unknown[]) => mockListSandboxThreads(...args),
    getRepoGroup: async (...args: unknown[]) => (await import('../../../helpers/project-rpc')).groupProject(await mockGetRepoGroup(...args)),
    updateProjectThreads: (...args: unknown[]) => mockUpdateProjectThreads(...args),
}));

import { buildInbox, inboxAttentionCount, InboxView, sandboxActivity, useInbox, type InboxItem, type InboxReadState, type ProjectSandboxThreads } from '../../../../src/react/features/projects-shell/InboxView';
import { inboxReadSettled, mergeProjectStatuses } from '../../../../src/react/features/projects-shell/projectStatus';
import { buildChats, type ProcessSummaryLike, type ShellProject } from '../../../../src/react/features/projects-shell/projectsModel';
import { panelThreads } from '../../../../src/react/features/projects-shell/ProjectView';
import { groupThreads } from '../../../../src/react/features/projects-shell/ThreadList';

const NOW = Date.parse('2026-12-14T06:00:00Z');
const coc = { workspaceId: 'group-coc', selectionId: 'group-coc', name: 'CoC', kind: 'group' } as ShellProject;
const life = { workspaceId: 'group-life', selectionId: 'group-life', name: 'My Life', kind: 'group' } as ShellProject;
const remoteCoc = { workspaceId: 'group-coc', selectionId: 'remote:box:group-coc', name: 'CoC (box)', kind: 'group', baseUrl: 'http://box' } as ShellProject;

type LinkInit = MessageInitShape<typeof SandboxThreadSchema>;

function link(id: string, extra: LinkInit = {}): SandboxThread {
    return sandboxThread({
        id, projectId: 'group-coc', serverId: 'local', serverLabel: 'This computer', sandboxId: `sb-${id}`, workspaceId: `sandbox-sb-${id}`,
        title: `Thread ${id}`, state: SandboxThreadState.STARTED, chatId: `queue_${id}`, createdAt: ts('2026-12-14T05:00:00Z'), updatedAt: ts('2026-12-14T05:00:00Z'),
        online: true, sandboxState: SandboxState.READY, chatStatus: 'running', activityAt: ts('2026-12-14T05:50:00Z'),
        ...extra,
    });
}

const remoteLink = (id: string, extra: LinkInit = {}) =>
    link(id, { serverId: 'devbox', serverLabel: 'devbox', baseUrl: 'http://devbox', ...extra });

beforeEach(() => {
    mockSummaries.mockReset();
    mockListSandboxThreads.mockReset();
    mockGetRepoGroup.mockReset();
    mockGetRepoGroup.mockResolvedValue({});
    mockUpdateProjectThreads.mockReset();
    mockSetChatResolved.mockReset();
    window.location.hash = '';
});

describe('buildInbox with project sandbox threads', () => {
    it('lists working threads that run on a remote server, under the owning project', () => {
        const items = buildInbox([], NOW, [{ project: coc, links: [remoteLink('dictation'), remoteLink('reports'), link('routing')] }]);
        expect(items.map(i => [i.title, i.state, i.sandbox?.project.name, i.sandbox?.where])).toEqual([
            ['Thread dictation', 'working', 'CoC', 'Sandbox on devbox'],
            ['Thread reports', 'working', 'CoC', 'Sandbox on devbox'],
            ['Thread routing', 'working', 'CoC', 'Sandbox on this computer'],
        ]);
    });

    it('shows a chat in a sandbox here once, from the project listing, with its other sandbox chats', () => {
        const summaries: ProcessSummaryLike[] = [
            { id: 'queue_routing', workspaceId: 'sandbox-sb-routing', status: 'running', activityAt: '2026-12-14T05:59:00Z' },
            { id: 'queue_child', workspaceId: 'sandbox-sb-routing', status: 'running', activityAt: '2026-12-14T05:58:00Z' },
            { id: 'queue_global', workspaceId: 'global-workspace-00', status: 'running', activityAt: '2026-12-14T05:40:00Z' },
        ];
        const routing = link('routing', { activityAt: ts('2026-12-14T05:59:00Z'), sandboxChats: [{ chatId: 'queue_child', title: 'Child', status: 'running', activityAt: ts('2026-12-14T05:58:00Z') }] });
        const items = buildInbox(summaries, NOW, [{ project: coc, links: [routing] }]);
        expect(items.map(i => i.key)).toEqual(['group-coc|sandbox:routing', 'group-coc|sandbox:routing:queue_child', 'queue_global']);
        expect(items[1].sandbox).toMatchObject({ linkId: 'routing', processId: 'queue_child', threadId: 'sandbox:routing:queue_child' });
    });

    it('keeps each project apart and repeats no chat seen on two pages', () => {
        const chat = { id: 'queue_x', workspaceId: 'ws-repo', status: 'running', activityAt: '2026-12-14T05:30:00Z' };
        const items = buildInbox([chat, chat], NOW, [
            { project: coc, links: [remoteLink('a')] },
            { project: life, links: [link('b', { projectId: 'group-life' })] },
        ]);
        expect(items.map(i => i.key)).toEqual(['group-coc|sandbox:a', 'group-life|sandbox:b', 'queue_x']);
        expect(items.map(i => i.sandbox?.project.name ?? null)).toEqual(['CoC', 'My Life', null]);
    });

    it('lists a thread whose sandbox is still being made, after working ones', () => {
        const items = buildInbox([], NOW, [{ project: coc, links: [link('new', { state: SandboxThreadState.PREPARING, chatStatus: '', chatId: '' }), link('run')] }]);
        expect(items.map(i => [i.sandbox?.linkId, i.state])).toEqual([['run', 'working'], ['new', 'queued']]);
    });

    it('uses the project state: questions first, finished and resolved threads left out', () => {
        const items = buildInbox([], NOW, [{
            project: coc,
            links: [
                link('done', { chatStatus: 'completed' }),
                link('ask', { pendingQuestions: 1 }),
                link('failed', { chatStatus: 'failed' }),
                link('marked', { chatStatus: 'failed' }),
                link('closed', { chatStatus: 'failed', resolvedAt: ts('2026-12-14T05:55:00Z') }),
            ],
            threads: { threadMarks: { 'sandbox:marked': create(ThreadMarkSchema, { resolved: true, markedAt: ts('2026-12-14T05:59:00Z') }) } },
        }]);
        expect(items.map(i => [i.sandbox?.linkId, i.state])).toEqual([['ask', 'needs-you'], ['failed', 'failed']]);
    });

    it('uses the same resolution rule for the Inbox, badge and Threads list across hosts and reopen', () => {
        const resolvedAt = '2026-12-14T05:55:00Z';
        const mark = (resolved: boolean, at: string) => create(ThreadMarkSchema, { resolved, markedAt: ts(at) });
        const local = link('local', { chatStatus: 'completed', pendingQuestions: 1, resolvedAt: ts(resolvedAt) });
        const remote = remoteLink('remote', {
            chatStatus: 'completed', pendingQuestions: 1, resolvedAt: ts(resolvedAt),
            sandboxChats: [{ chatId: 'child', status: 'completed', pendingQuestions: 1, activityAt: ts('2026-12-14T05:50:00Z'), resolvedAt: ts(resolvedAt) }],
        });
        const fresh = remoteLink('fresh', { chatStatus: 'completed', pendingQuestions: 1 });
        const summary: ProcessSummaryLike = { id: 'local-chat', workspaceId: 'group-coc', status: 'completed', pendingAskUserCount: 1,
            activityAt: '2026-12-14T05:50:00Z', resolution: { resolved: true, at: resolvedAt } };
        const links = [local, remote, fresh];
        const check = (threads: ProjectSandboxThreads['threads'], localSummary: ProcessSummaryLike, expected: string[]) => {
            const inbox = buildInbox([localSummary], NOW, [{ project: coc, links, threads }]);
            const panel = panelThreads(buildChats([localSummary]), { kind: 'project', project: coc }, null, { sandbox: links, threads });
            const waiting = groupThreads(panel, '').find(g => g.label === 'Waiting on you')?.items.map(i => i.id).sort() ?? [];
            expect(waiting).toEqual(expected);
            expect(inbox.map(i => i.sandbox?.threadId ?? i.key).sort()).toEqual(expected);
            expect(inboxAttentionCount(inbox)).toBe(expected.length);
        };
        check(undefined, summary, ['sandbox:fresh']);
        expect(local.pendingQuestions).toBe(1);
        expect(remote.sandboxChats[0].pendingQuestions).toBe(1);
        const threads = { threadMarks: {
            'sandbox:local': mark(false, '2026-12-14T05:57:00Z'),
            'sandbox:remote:child': mark(false, '2026-12-14T05:57:00Z'),
            'sandbox:fresh': mark(true, '2026-12-14T05:57:00Z'),
        } };
        check(threads, { ...summary, resolution: { resolved: false, at: '2026-12-14T05:57:00Z' } },
            ['local-chat', 'sandbox:local', 'sandbox:remote:child']);
        const newQuestion = { ...summary, activityAt: '2026-12-14T05:59:00Z',
            resolution: { resolved: false, at: '2026-12-14T05:57:00Z' } };
        check(undefined, newQuestion, ['local-chat', 'sandbox:fresh']);
    });

    it('does not request attention for a resolved remote thread with a merged PR and an open question', () => {
        const remote = remoteLink('resolved', {
            chatStatus: 'completed', pendingQuestions: 1, sandboxState: SandboxState.PARKED,
            activityAt: ts('2026-12-14T05:50:00Z'), resolvedAt: ts('2026-12-14T05:55:00Z'),
            pullRequests: [{ repo: 'app', url: 'https://example.test/app/pull/2119', state: SandboxPullRequestState.MERGED }],
        });
        const inbox = buildInbox([], NOW, [{ project: coc, links: [remote] }]);
        const panel = panelThreads([], { kind: 'project', project: coc }, null, { sandbox: [remote] });
        expect(inbox).toEqual([]);
        expect(inboxAttentionCount(inbox)).toBe(0);
        expect(groupThreads(panel, '').find(g => g.label === 'Waiting on you')).toBeUndefined();
        expect(groupThreads(panel, '').find(g => g.label === 'Resolved')?.items.map(i => i.id)).toEqual(['sandbox:resolved']);
    });

    it('leaves out threads whose latest run failed only because the sandbox was closed', () => {
        const raw = 'Error: Copilot SDK error: Working directory /home/u/.coc/sandboxes/sb4d2b5a66d261 does not exist or is not a directory.';
        const merged = [{ repo: 'app', url: 'https://x/pr/1', state: SandboxPullRequestState.MERGED }];
        const items = buildInbox([
            { id: 'closed-chat', workspaceId: 'group-coc', status: 'failed', lastReplyPreview: raw, activityAt: '2026-12-14T03:00:00Z' },
            { id: 'real-chat', workspaceId: 'group-coc', status: 'failed', lastReplyPreview: 'Error: boom', activityAt: '2026-12-14T03:00:00Z' },
        ], NOW, [{
            project: coc,
            links: [
                link('closed-merged', { chatStatus: 'failed', lastReplyPreview: "This thread's sandbox was closed. Start a new thread to continue.", pullRequests: merged }),
                link('closed-raw', { chatStatus: 'failed', lastReplyPreview: raw }),
                link('real', { chatStatus: 'failed', lastReplyPreview: 'Error: boom' }),
            ],
        }]);
        expect(items.map(i => [i.sandbox?.linkId ?? i.key, i.state])).toEqual([['real', 'failed'], ['real-chat', 'failed']]);
    });

    it('says when the server a thread runs on is offline', () => {
        const items = buildInbox([], NOW, [{ project: coc, links: [remoteLink('off', { online: false, chatStatus: '' })] }]);
        expect(items[0].sandbox?.where).toBe('devbox is offline.');
    });

    it('still lists a chat in a sandbox here that no project lists', () => {
        const items = buildInbox([{ id: 'queue_loose', workspaceId: 'sandbox-sb-loose', status: 'running' }], NOW, [{ project: coc, links: [] }]);
        expect(items.map(i => [i.key, i.sandbox])).toEqual([['queue_loose', undefined]]);
    });
});

describe('useInbox', () => {
    it('reads working chats on their own page and every local project listing, not remote ones', async () => {
        mockSummaries.mockImplementation(async (query: { status?: string[] }) => query.status
            ? { summaries: [{ id: 'queue_old', workspaceId: 'ws-repo', status: 'running', activityAt: '2026-12-13T06:00:00Z' }] }
            : { summaries: [] });
        mockListSandboxThreads.mockImplementation(async (id: string) => id === 'group-coc' ? [remoteLink('dictation')] : [link('b')]);
        const { result } = renderHook(() => useInbox([coc, life, remoteCoc]));
        await waitFor(() => expect(result.current).toHaveLength(3));
        expect(result.current.map(i => i.key).sort()).toEqual(['group-coc|sandbox:dictation', 'group-life|sandbox:b', 'queue_old']);
        expect(mockSummaries).toHaveBeenCalledWith({ status: ['running', 'queued', 'cancelling'], limit: 200 });
        expect(mockListSandboxThreads.mock.calls.map(c => c[0]).sort()).toEqual(['group-coc', 'group-life']);
        expect(mockGetRepoGroup).toHaveBeenCalledTimes(2);
    });

    it('keeps a project last good listing when a read fails', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        try {
            mockSummaries.mockResolvedValue({ summaries: [] });
            mockListSandboxThreads.mockResolvedValueOnce([remoteLink('dictation')]).mockRejectedValue(new Error('slow'));
            const { result } = renderHook(() => useInbox([coc]));
            await waitFor(() => expect(result.current.map(i => i.key)).toEqual(['group-coc|sandbox:dictation']));
            await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
            expect(mockListSandboxThreads).toHaveBeenCalledTimes(2);
            expect(result.current.map(i => i.key)).toEqual(['group-coc|sandbox:dictation']);
        } finally {
            vi.useRealTimers();
        }
    });

    it('reads Resolve marks for projects with an unanswered question', async () => {
        mockSummaries.mockResolvedValue({ summaries: [] });
        mockListSandboxThreads.mockResolvedValue([link('ask', { chatStatus: 'completed', pendingQuestions: 1 })]);
        mockGetRepoGroup.mockResolvedValue({ threadMarks: { 'sandbox:ask': { resolved: true, at: '2026-12-14T05:59:00Z' } } });
        const { result } = renderHook(() => useInbox([coc]));
        await waitFor(() => expect(mockGetRepoGroup).toHaveBeenCalledWith('group-coc'));
        await new Promise(r => setTimeout(r, 0));
        expect(result.current).toEqual([]);
    });

    it('keeps sandbox threads when the project marks cannot be read', async () => {
        mockSummaries.mockResolvedValue({ summaries: [] });
        mockListSandboxThreads.mockResolvedValue([remoteLink('ask', { chatStatus: 'completed', pendingQuestions: 1 })]);
        mockGetRepoGroup.mockRejectedValue(new Error('project unavailable'));
        const { result } = renderHook(() => useInbox([coc]));
        await waitFor(() => expect(result.current.map(i => i.key)).toEqual(['group-coc|sandbox:ask']));
    });

    it('waits for a refresh started after retry when an older read is in flight', async () => {
        mockSummaries.mockResolvedValue({ summaries: [] });
        let read: InboxReadState | undefined;
        renderHook(() => useInbox([], false, state => { read = state; }));
        await waitFor(() => expect(read?.status).toBe('ready'));
        let finish!: (value: { summaries: never[] }) => void;
        mockSummaries.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
        let finished = false;
        act(() => {
            void read!.retry();
            void Promise.resolve(read!.retry()).then(() => { finished = true; });
        });
        expect(finished).toBe(false);
        await act(async () => { finish({ summaries: [] }); });
        await waitFor(() => expect(finished).toBe(true));
        expect(mockSummaries).toHaveBeenCalledTimes(6);
    });
});

describe('Not pushed yet', () => {
    const pushedLess = (id: string, extra: LinkInit = {}) => link(id, { chatStatus: 'completed', unpushedCommits: 2, sandboxState: SandboxState.PARKED, branch: 'coc/x', ...extra });
    const items = buildInbox([], NOW, [{ project: coc, links: [
        link('working'), pushedLess('parked'), link('failed', { chatStatus: 'failed' }), link('asks', { pendingQuestions: 1 }), pushedLess('open', { pullRequests: [{ repo: 'a', url: 'https://x/pr/1', state: SandboxPullRequestState.OPEN }] }),
    ] }]);

    it('lists them in a group after the failed ones, and not as needing you', () => {
        expect(items.map(i => i.title)).toEqual(['Thread asks', 'Thread failed', 'Thread parked', 'Thread working']);
        const row = items.find(i => i.title === 'Thread parked')!;
        expect(row).toMatchObject({ notPushed: true, state: 'done', preview: 'Finished, 2 commits not pushed' });
        const statuses = mergeProjectStatuses(new Map(), items);
        expect(statuses.get('group-coc')).toMatchObject({ needsYou: 1, working: 1 });
    });

    it('shows the group heading once, and refreshes after Resolve', async () => {
        mockUpdateProjectThreads.mockResolvedValue({});
        const retry = vi.fn();
        render(<InboxView items={items} projects={[coc]} read={{ status: 'ready', retry }} />);
        expect(screen.getAllByTestId('projects-inbox-not-pushed')).toHaveLength(1);
        const rows = screen.getAllByTestId('projects-inbox-row');
        await act(async () => { fireEvent.click(rows[2].querySelector('[data-testid="projects-inbox-resolve"]')!); });
        expect(mockUpdateProjectThreads).toHaveBeenCalledWith('group-coc', { threadId: 'sandbox:parked', resolved: true }, undefined);
        expect(retry).toHaveBeenCalled();
    });

    it('leaves a resolved thread out', () => {
        const threads = { threadMarks: { 'sandbox:parked': create(ThreadMarkSchema, { resolved: true, markedAt: ts('2026-12-14T05:55:00Z') }) } };
        expect(buildInbox([], NOW, [{ project: coc, links: [pushedLess('parked')], threads }])).toEqual([]);
    });
});

describe('InboxView sandbox rows', () => {
    const items: InboxItem[] = buildInbox([], NOW, [{ project: coc, links: [remoteLink('dictation', { sandboxChats: [{ chatId: 'queue_child', title: 'Child', status: 'running' }] })] }]);

    it('names the owning project, says where it runs, and opens the project sandbox thread', () => {
        render(<InboxView items={items} projects={[coc]} />);
        expect(screen.getAllByTestId('projects-inbox-owner').map(el => el.textContent)).toEqual(['CoC', 'CoC']);
        expect(screen.getAllByTestId('projects-inbox-where')[0].textContent).toBe(' · Sandbox on devbox');
        expect(screen.queryByText('Sandbox')).toBeNull();
        const links = screen.getAllByTestId('projects-inbox-item').map(a => a.getAttribute('href'));
        expect(links).toEqual(['#repos/group-coc/remote-chats/dictation', '#repos/group-coc/remote-chats/dictation/queue_child']);
    });

    it('resolves a sandbox thread in its project, not as a chat on this server', async () => {
        mockUpdateProjectThreads.mockResolvedValue({});
        const retry = vi.fn();
        render(<InboxView items={items.slice(0, 1)} projects={[coc]} read={{ status: 'ready', retry }} />);
        await act(async () => { fireEvent.click(screen.getByTestId('projects-inbox-resolve')); });
        expect(mockUpdateProjectThreads).toHaveBeenCalledWith('group-coc', { threadId: 'sandbox:dictation', resolved: true }, undefined);
        expect(mockSetChatResolved).not.toHaveBeenCalled();
        expect(retry).toHaveBeenCalled();
    });

    it('hides a row immediately and lets it return after a refresh and reopen', async () => {
        let finish!: () => void;
        mockUpdateProjectThreads.mockReturnValue(new Promise<void>(resolve => { finish = resolve; }));
        let finishRefresh!: () => void;
        const retry = vi.fn(() => new Promise<void>(resolve => { finishRefresh = resolve; }));
        const one = items.slice(0, 1);
        const view = render(<InboxView items={one} projects={[coc]} read={{ status: 'ready', retry }} />);
        fireEvent.click(screen.getByTestId('projects-inbox-resolve'));
        expect(screen.queryByTestId('projects-inbox-item')).toBeNull();
        view.rerender(<InboxView items={[...one]} projects={[coc]} read={{ status: 'ready', retry }} />);
        expect(screen.queryByTestId('projects-inbox-item')).toBeNull();
        await act(async () => finish());
        expect(retry).toHaveBeenCalledOnce();
        expect(screen.queryByTestId('projects-inbox-item')).toBeNull();
        view.rerender(<InboxView items={[]} projects={[coc]} read={{ status: 'ready', retry }} />);
        await act(async () => finishRefresh());
        view.rerender(<InboxView items={[...one]} projects={[coc]} read={{ status: 'ready', retry }} />);
        expect(screen.getByTestId('projects-inbox-item')).toBeTruthy();
    });

    it('restores a row and reports a failed resolve', async () => {
        let fail!: (error: Error) => void;
        mockUpdateProjectThreads.mockReturnValue(new Promise<void>((_, reject) => { fail = reject; }));
        const retry = vi.fn();
        render(<InboxView items={items.slice(0, 1)} projects={[coc]} read={{ status: 'ready', retry }} />);
        fireEvent.click(screen.getByTestId('projects-inbox-resolve'));
        expect(screen.queryByTestId('projects-inbox-item')).toBeNull();
        await act(async () => fail(new Error('offline')));
        expect(screen.getByTestId('projects-inbox-item')).toBeTruthy();
        expect(screen.getByRole('alert').textContent).toContain('Could not resolve');
        expect(retry).not.toHaveBeenCalled();
    });

    it('labels a chat here by its local project, not a remote project with the same id', () => {
        const chat: InboxItem = { key: 'queue_1', title: 'Chat', state: 'working', preview: '', summary: { id: 'queue_1', workspaceId: 'group-coc', status: 'running' } };
        render(<InboxView items={[chat]} projects={[coc, remoteCoc]} />);
        expect(screen.getByTestId('projects-inbox-owner').textContent).toBe('CoC');
        expect(screen.getByTestId('projects-inbox-item').getAttribute('href')).toBe('#repos/group-coc/chats/queue_1');
    });
});

describe('Inbox row details, as the Threads panel shows them', () => {
    it('shows the latest message line: live status while running, the final answer once done', () => {
        const rows = buildInbox([
            { id: 'run', workspaceId: 'group-coc', status: 'running', liveStatus: 'Running tests', lastReplyPreview: "I'll first look around", activityAt: '2026-12-14T05:58:00Z' },
            { id: 'fail', workspaceId: 'group-coc', status: 'failed', lastReplyPreview: '**Build broke** in step 3', activityAt: '2026-12-14T03:00:00Z' },
        ], NOW, [{ project: coc, links: [link('ask', { chatStatus: 'running', pendingQuestions: 1, liveStatus: 'Waiting for your pick', activityAt: ts('2026-12-14T05:00:00Z') })] }]);
        expect(rows.map(r => [r.key, r.state, r.preview])).toEqual([
            ['group-coc|sandbox:ask', 'needs-you', 'Waiting for your pick'],
            ['fail', 'failed', 'Build broke in step 3'],
            ['run', 'working', 'Running tests'],
        ]);
    });

    it('shows a usage-limit wait as Waiting with its retry time, not as Failed', () => {
        const rows = buildInbox([
            { id: 'wait', workspaceId: 'group-coc', status: 'failed', usageLimitRetryAt: '2026-12-14T09:07:00Z', lastReplyPreview: 'Error: usage limit', activityAt: '2026-12-14T05:00:00Z' },
            { id: 'fail', workspaceId: 'group-coc', status: 'failed', lastReplyPreview: 'Error: boom', activityAt: '2026-12-14T04:00:00Z' },
        ], NOW, [{ project: coc, links: [link('thread', { chatStatus: 'failed', usageLimitRetryAt: ts('2026-12-14T09:07:00Z') })] }]);
        expect(rows.map(r => [r.key, r.state])).toEqual([
            ['fail', 'failed'], ['group-coc|sandbox:thread', 'limited'], ['wait', 'limited'],
        ]);
        expect(rows[2].preview).toMatch(/^Retries at /);
    });

    it('leaves the preview empty when the only line is the where note', () => {
        const [row] = buildInbox([], NOW, [{ project: coc, links: [remoteLink('gone', { online: false })] }]);
        expect(row.preview).toBe('');
        expect(row.sandbox?.where).toMatch(/offline|devbox/i);
    });

    it('renders preview, time since last activity and the PR chips with their state', () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(NOW);
        try {
            const rows = buildInbox([], NOW, [{ project: coc, links: [link('pr', {
                chatStatus: 'failed', lastReplyPreview: 'Opened the PR; checks are running.', activityAt: ts('2026-12-14T04:00:00Z'),
                pullRequests: [{ url: 'https://github.com/o/r/pull/42', repo: 'shortcuts', state: SandboxPullRequestState.OPEN }],
            })] }]);
            render(<InboxView items={rows} projects={[coc]} />);
            expect(screen.getByTestId('projects-inbox-preview').textContent).toBe('Opened the PR; checks are running.');
            expect(screen.getByTestId('projects-inbox-time').textContent).toBe('2h');
            const prs = screen.getByTestId('projects-inbox-prs');
            expect(prs.textContent).toContain('#42');
            // The chips sit outside the row link, so they open their own cards.
            expect(screen.getByTestId('projects-inbox-item').contains(prs)).toBe(false);
        } finally {
            vi.useRealTimers();
        }
    });

    it('shows no preview or PR line when a thread has neither', () => {
        const chat: InboxItem = { key: 'q', title: 'Chat', state: 'working', preview: '', summary: { id: 'q', workspaceId: 'group-coc', status: 'running' } };
        render(<InboxView items={[chat]} projects={[coc]} />);
        expect(screen.queryByTestId('projects-inbox-preview')).toBeNull();
        expect(screen.queryByTestId('projects-inbox-prs')).toBeNull();
        expect(screen.queryByTestId('projects-inbox-time')).toBeNull();
    });
});


describe('project card activity from sandbox threads', () => {
    const done = (id: string, at: string, extra: LinkInit = {}) => link(id, { chatStatus: 'completed', activityAt: ts(at), updatedAt: ts(at), ...extra });
    const feeds = new Map([['group-coc', { working: 0, needsYou: 0, queued: 0, lastActivityAt: '2026-12-14T00:00:00Z', repoCount: 2 }]]);

    it('uses a finished thread newer than the project chat, though the Inbox drops it', () => {
        const projects = [{ project: coc, links: [done('a', '2026-12-14T05:20:00Z'), done('b', '2026-12-14T05:40:00Z')] }];
        expect(buildInbox([], NOW, projects)).toEqual([]);
        const merged = mergeProjectStatuses(feeds, buildInbox([], NOW, projects), sandboxActivity(projects));
        expect(merged.get('group-coc')).toMatchObject({ lastActivityAt: '2026-12-14T05:40:00.000Z', working: 0, needsYou: 0, queued: 0 });
    });

    it('counts a resolved thread by its own time, not by when it was resolved', () => {
        const projects = [{
            project: coc,
            links: [done('r', '2026-12-14T05:00:00Z', { resolvedAt: ts('2026-12-14T05:55:00Z') })],
        }];
        expect(sandboxActivity(projects).get('group-coc')).toBe('2026-12-14T05:00:00.000Z');
    });

    it('keeps the working count and the feed time when no thread is newer', () => {
        const projects = [{ project: coc, links: [link('w', { activityAt: ts('2026-12-13T00:00:00Z') })] }];
        const merged = mergeProjectStatuses(feeds, buildInbox([], NOW, projects), sandboxActivity(projects));
        expect(merged.get('group-coc')).toMatchObject({ working: 1, lastActivityAt: '2026-12-14T00:00:00Z' });
    });

    it('keeps a project last known activity when its listing fails', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        try {
            mockSummaries.mockResolvedValue({ summaries: [] });
            mockListSandboxThreads.mockResolvedValueOnce([done('a', '2026-12-14T05:40:00Z')]).mockRejectedValue(new Error('slow'));
            const states: InboxReadState[] = [];
            renderHook(() => useInbox([coc], false, s => states.push(s)));
            await waitFor(() => expect(states.at(-1)?.activity?.get('group-coc')).toBe('2026-12-14T05:40:00.000Z'));
            await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
            expect(mockListSandboxThreads).toHaveBeenCalledTimes(2);
            expect(states.at(-1)?.activity?.get('group-coc')).toBe('2026-12-14T05:40:00.000Z');
        } finally {
            vi.useRealTimers();
        }
    });

    it('is not settled by a first read that ran before the project list arrived', async () => {
        mockSummaries.mockResolvedValue({ summaries: [] });
        mockListSandboxThreads.mockResolvedValue([done('a', '2026-12-14T05:40:00Z')]);
        const states: InboxReadState[] = [];
        const { rerender } = renderHook(({ projects }) => useInbox(projects, false, s => states.push(s)), { initialProps: { projects: [] as ShellProject[] } });
        await waitFor(() => expect(states.at(-1)?.status).toBe('ready'));
        const early = states.at(-1);
        expect(inboxReadSettled(early, [coc], false)).toBe(false);
        expect(inboxReadSettled(early, [], true)).toBe(false);
        rerender({ projects: [coc] });
        await waitFor(() => expect(states.at(-1)?.activity?.get('group-coc')).toBeTruthy());
        expect(inboxReadSettled(states.at(-1), [coc], false)).toBe(true);
    });

    it('counts a failed read as ended once it covered the listed projects', async () => {
        mockSummaries.mockRejectedValue(new Error('down'));
        mockListSandboxThreads.mockResolvedValue([]);
        const states: InboxReadState[] = [];
        renderHook(() => useInbox([coc], false, s => states.push(s)));
        await waitFor(() => expect(states.at(-1)?.status).toBe('failed'));
        expect(inboxReadSettled(states.at(-1), [coc], false)).toBe(true);
    });
});
