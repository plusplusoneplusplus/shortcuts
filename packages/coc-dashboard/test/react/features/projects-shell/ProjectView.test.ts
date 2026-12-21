/**
 * Tests for the Projects shell side panel's pure helpers: which threads it
 * lists for a project or a global chat, and search plus state grouping.
 */

import { describe, it, expect } from 'vitest';
import { create } from '@bufbuild/protobuf';
import { formatResidualTasksStatus } from '@plusplusoneplusplus/coc-shared/coc';
import { SandboxPullRequestState, SandboxState, SandboxThreadState, ThreadMarkSchema } from '@plusplusoneplusplus/coc-api';
import { sandboxThread as thread, ts } from '../../../helpers/sandbox-rpc';
import { filterRepoChats, groupThreads, panelThreads, prLabel, relayThreadGroup, sandboxChatState, sandboxChildThreads, sandboxThreadState, scopeHasThreads, threadQuestionsSource, threadStatusLine, timeAgo, type ThreadItem } from '../../../../src/react/features/projects-shell/ProjectView';
import { SandboxChatSchema } from '@plusplusoneplusplus/coc-api';
import { buildChats, buildProjectSections, isMarkedResolved, isThreadResolved, itemStage, threadStage, threadState } from '../../../../src/react/features/projects-shell/projectsModel';

const chats = buildChats([
    { id: 'c1', title: 'Add retry', promptPreview: 'Add retry to checkout', status: 'completed', startTime: '2026-12-10T10:00:00Z' },
    { id: 't1', title: 'Write tests', status: 'running', parentProcessId: 'c1', startTime: '2026-12-10T10:05:00Z' },
    { id: 'c2', title: 'Slow startup', status: 'failed', startTime: '2026-12-10T09:00:00Z' },
    { id: 'c3', title: 'Question', status: 'running', pendingAskUserCount: 1, startTime: '2026-12-10T08:00:00Z' },
]);
const project = buildProjectSections([{ id: 'group-p', name: 'P', virtual: true }])[0].projects[0];

describe('scopeHasThreads', () => {
    it('gives Threads and Context to projects only, not plain or single-repo chats', () => {
        expect(project.kind).toBe('group');
        expect(scopeHasThreads({ kind: 'project', project })).toBe(true);
        expect(scopeHasThreads({ kind: 'global' })).toBe(false);
        expect(scopeHasThreads({ kind: 'project', project: { ...project, kind: 'repo' } })).toBe(false);
    });
});

describe('panelThreads', () => {
    it('lists every chat and its started threads in a project', () => {
        const items = panelThreads(chats, { kind: 'project', project }, null);
        expect(items.map(i => i.id)).toEqual(['c1', 't1', 'c2', 'c3']);
        // No status line yet: just the title, not the prompt or who started it.
        expect(items[0].subtitle).toBe('');
        expect(items[1].subtitle).toBe('');
    });

    it('shows the latest reply as the status line', () => {
        const live = buildChats([
            { id: 'c1', title: 'Add retry', promptPreview: 'Add retry to checkout', lastReplyPreview: '## Done **Retry** added', status: 'completed', startTime: '2026-12-10T10:00:00Z' },
            { id: 't1', title: 'Write tests', lastReplyPreview: 'Running the suite', status: 'running', parentProcessId: 'c1', startTime: '2026-12-10T10:05:00Z' },
        ]);
        const items = panelThreads(live, { kind: 'project', project }, null);
        expect(items.map(i => i.subtitle)).toEqual(['Done Retry added', 'Running the suite']);
    });

    it('shows what a running thread is doing now, and its latest reply once it stops', () => {
        const live = buildChats([
            { id: 'c1', title: 'Add retry', lastReplyPreview: 'Checking the log now.', liveStatus: 'Running the suite', status: 'running', startTime: '2026-12-10T10:00:00Z' },
            { id: 'c2', title: 'Fix export', lastReplyPreview: 'Fixed and merged.', liveStatus: 'Opening the PR', status: 'completed', startTime: '2026-12-10T09:00:00Z' },
            { id: 'c3', title: 'Speed up', lastReplyPreview: 'Looking.', status: 'running', startTime: '2026-12-10T08:00:00Z' },
        ]);
        expect(panelThreads(live, { kind: 'project', project }, null).map(i => i.subtitle)).toEqual(['Running the suite', 'Fixed and merged.', 'Looking.']);
    });

    it('lists only the open global chat\'s started threads', () => {
        expect(panelThreads(chats, { kind: 'global' }, 't1').map(i => i.id)).toEqual(['t1']);
        expect(panelThreads(chats, { kind: 'global' }, 'c2')).toEqual([]);
        expect(panelThreads(chats, { kind: 'global' }, null)).toEqual([]);
    });
});

describe('panelThreads for a single repo', () => {
    const repo = buildProjectSections([{ id: 'ws-r', name: 'R', rootPath: '/r' }])[0].projects[0];

    it('lists only the open chat\'s threads, like a global chat', () => {
        expect(repo.kind).toBe('repo');
        expect(panelThreads(chats, { kind: 'project', project: repo }, 'c1').map(i => i.id)).toEqual(['t1']);
        expect(panelThreads(chats, { kind: 'project', project: repo }, null)).toEqual([]);
    });
});

describe('isThreadResolved', () => {
    const item = (state: any, activityAt?: string, resolution?: { resolved: boolean; at: string }) => ({ state, activityAt, resolution });
    const adoptedAt = '2026-12-12T00:00:00Z';

    it('resolves finished chats older than adoptedAt, keeps live and newer ones open', () => {
        expect(isThreadResolved(item('done', '2026-12-11T00:00:00Z'), adoptedAt)).toBe(true);
        expect(isThreadResolved(item('failed', '2026-12-11T00:00:00Z'), adoptedAt)).toBe(true);
        expect(isThreadResolved(item('done', undefined), adoptedAt)).toBe(true);
        expect(isThreadResolved(item('done', '2026-12-12T01:00:00Z'), adoptedAt)).toBe(false);
        expect(isThreadResolved(item('working', '2026-12-11T00:00:00Z'), adoptedAt)).toBe(false);
        expect(isThreadResolved(item('needs-you', '2026-12-11T00:00:00Z'), adoptedAt)).toBe(false);
        expect(isThreadResolved(item('done', '2026-12-11T00:00:00Z'))).toBe(false);
    });

    it('never resolves a chat just because it was stopped', () => {
        expect(isThreadResolved(item('cancelled', '2026-12-13T00:00:00Z'))).toBe(false);
        expect(threadStage(item('cancelled', '2026-12-13T00:00:00Z'))).toBe('stopped');
        // A stopped chat resolves like any finished one: by a mark or adoptedAt.
        expect(isThreadResolved(item('cancelled', '2026-12-11T00:00:00Z'), adoptedAt)).toBe(true);
        expect(isThreadResolved(item('cancelled', '2026-12-12T01:00:00Z', { resolved: true, at: '2026-12-12T02:00:00Z' }))).toBe(true);
    });

    it('tells a finished reply with background work still running apart from active work', () => {
        const running = { id: 'r', status: 'running' };
        expect(threadState({ ...running, liveStatus: formatResidualTasksStatus([{ description: 'coc serve --port 4917' }]) })).toBe('residual');
        expect(threadState({ ...running, liveStatus: 'Running the checkout suite' })).toBe('working');
        // The turn ended but a command it started still runs (the server keeps the line until it exits).
        expect(threadState({ id: 'c', status: 'completed', liveStatus: formatResidualTasksStatus([{}]) })).toBe('residual');
        expect(threadState({ id: 'x', status: 'cancelled', liveStatus: formatResidualTasksStatus([{}]) })).toBe('cancelled');
        // A question still comes first.
        expect(threadState({ id: 'q', status: 'completed', pendingAskUserCount: 1, liveStatus: formatResidualTasksStatus([{}]) })).toBe('needs-you');
        expect(threadStage(item('residual'))).toBe('residual');
        expect(isThreadResolved(item('residual', '2026-12-11T00:00:00Z'), adoptedAt)).toBe(false);
    });

    it('lets a Resolve or Reopen mark override adoptedAt until newer activity', () => {
        expect(isThreadResolved(item('done', '2026-12-11T00:00:00Z', { resolved: false, at: '2026-12-12T02:00:00Z' }), adoptedAt)).toBe(false);
        expect(isThreadResolved(item('done', '2026-12-12T01:00:00Z', { resolved: true, at: '2026-12-12T02:00:00Z' }), adoptedAt)).toBe(true);
        expect(isThreadResolved(item('done', '2026-12-12T03:00:00Z', { resolved: true, at: '2026-12-12T02:00:00Z' }), adoptedAt)).toBe(false);
    });

    it('maps every state to a stage', () => {
        expect(threadStage(item('working'))).toBe('working');
        expect(threadStage(item('queued'))).toBe('working');
        expect(threadStage(item('needs-you'))).toBe('waiting');
        expect(threadStage(item('failed', '2026-12-12T03:00:00Z'))).toBe('failed');
        expect(threadStage(item('done', '2026-12-12T03:00:00Z'))).toBe('idle');
        expect(threadStage({ ...item('done', '2026-12-12T03:00:00Z'), pullRequests: [{}] })).toBe('review');
        // Merged or closed PRs leave nothing to review: the thread is Idle.
        expect(threadStage({ ...item('done', '2026-12-12T03:00:00Z'), pullRequests: [{ state: 'merged' }, { state: 'draft' }] })).toBe('review');
        expect(threadStage({ ...item('done', '2026-12-12T03:00:00Z'), pullRequests: [{ state: 'merged' }, { state: 'closed' }] })).toBe('idle');
        expect(threadStage(item('done', '2026-12-11T00:00:00Z'), adoptedAt)).toBe('resolved');
    });

    it('gives a listed thread the stage of its group, so its dot and header match the list', () => {
        expect(itemStage({ state: 'done' })).toBe('idle');
        expect(itemStage({ state: 'done', pullRequests: [{}] })).toBe('review');
        expect(itemStage({ state: 'done', resolved: true })).toBe('resolved');
        expect(itemStage({ state: 'failed' })).toBe('failed');
    });

    it('drops only chats someone marked resolved from Recents', () => {
        expect(isMarkedResolved({ id: 'a', status: 'completed', activityAt: '2026-12-12T01:00:00Z', resolution: { resolved: true, at: '2026-12-12T02:00:00Z' } })).toBe(true);
        expect(isMarkedResolved({ id: 'b', status: 'completed', activityAt: '2026-12-12T03:00:00Z', resolution: { resolved: true, at: '2026-12-12T02:00:00Z' } })).toBe(false);
        expect(isMarkedResolved({ id: 'c', status: 'cancelled' })).toBe(false);
    });

    it('applies a chat\'s own mark in any scope, and session marks first', () => {
        const marked = buildChats([
            { id: 'g1', title: 'G', status: 'completed', startTime: '2026-12-10T10:00:00Z', resolution: { resolved: true, at: '2026-12-11T00:00:00Z' } },
            { id: 'g2', title: 'Kid', status: 'completed', parentProcessId: 'g1', startTime: '2026-12-10T10:05:00Z' },
        ]);
        expect(panelThreads(marked, { kind: 'project', project }, null).find(i => i.id === 'g1')?.resolved).toBe(true);
        const session = panelThreads(marked, { kind: 'global' }, 'g1', { resolutions: { g2: { resolved: true, at: '2026-12-11T00:00:00Z' } } });
        expect(session.map(i => [i.id, i.resolved])).toEqual([['g2', true]]);
    });

    it('moves old project chats to Resolved in the overview', () => {
        const items = panelThreads(chats, { kind: 'project', project }, null, { threads: { adoptedAt: ts('2026-12-10T09:30:00Z') } });
        expect(groupThreads(items, '').map(g => [g.label, g.items.map(i => i.id)])).toEqual([
            ['Waiting on you', ['c3']],
            ['Working', ['t1']],
            ['Idle', ['c1']],
            ['Resolved', ['c2']],
        ]);
    });
});

describe('filterRepoChats', () => {
    it('matches title or opening prompt, ignoring case, keeping order', () => {
        expect(filterRepoChats(chats, '').map(c => c.summary.id)).toEqual(chats.map(c => c.summary.id));
        expect(filterRepoChats(chats, 'CHECKOUT').map(c => c.summary.id)).toEqual(['c1']);
        expect(filterRepoChats(chats, 'slow').map(c => c.summary.id)).toEqual(['c2']);
    });
});

describe('panelThreads with an orchestrator', () => {
    const withOrchestrator = buildChats([
        { id: 'orch', title: 'Orchestrator', status: 'completed', startTime: '2026-12-10T10:00:00Z' },
        { id: 'kid', title: 'Fix bug', status: 'running', parentProcessId: 'orch', startTime: '2026-12-10T10:05:00Z' },
        { id: 'old', title: 'Earlier chat', status: 'completed', startTime: '2026-12-09T10:00:00Z' },
    ]);

    it('lists the orchestrator\'s threads but not the orchestrator itself', () => {
        const items = panelThreads(withOrchestrator, { kind: 'project', project }, null, { orchestratorId: 'orch' });
        expect(items.map(i => i.id)).toEqual(['kid', 'old']);
        expect(items[0].subtitle).toBe('');
    });

    it('adds the project\'s sandbox threads with their pull requests', () => {
        const items = panelThreads(withOrchestrator, { kind: 'project', project }, null, {
            orchestratorId: 'orch',
            sandbox: [thread({
                id: 'rc1', projectId: 'group-p', serverId: 'local', serverLabel: 'This computer', sandboxId: 's', workspaceId: 'sandbox-s',
                title: 'Rename tab', chatStatus: 'completed', parentChatId: 'orch', updatedAt: ts('2026-12-10T11:00:00Z'),
                pullRequests: [{ repo: 'app', url: 'https://example.invalid/o/r/pull/12' }],
            })],
        });
        expect(items.at(-1)).toMatchObject({ id: 'sandbox:rc1', linkId: 'rc1', subtitle: '', state: 'done', pullRequests: [{ name: 'app' }] });
        expect(groupThreads(items, '')[0]).toMatchObject({ label: 'Ready for review', items: [{ id: 'sandbox:rc1' }] });
    });

    describe('a failure caused by a closed sandbox', () => {
        const closed = "This thread's sandbox was closed. Start a new thread to continue.";
        const raw = 'Error: Copilot SDK error: Working directory /home/u/.coc/sandboxes/sb4d2b5a66d261 does not exist or is not a directory.';
        const labels = (extra: Parameters<typeof thread>[0]) => {
            const items = panelThreads([], { kind: 'project', project }, null, { sandbox: [thread({
                id: 'rc1', projectId: 'group-p', serverId: 'local', sandboxId: 's', workspaceId: 'sandbox-s', title: 'Done work',
                chatStatus: 'failed', updatedAt: ts('2026-12-10T11:00:00Z'), ...extra,
            })] });
            return { items, groups: groupThreads(items, '').filter(g => g.items.some(i => i.id === 'sandbox:rc1')).map(g => g.label) };
        };
        const merged = [{ repo: 'app', url: 'https://example.invalid/o/r/pull/12', state: SandboxPullRequestState.MERGED }];

        it('goes to Resolved when its pull request merged, for the plain sentence and the old raw error', () => {
            expect(labels({ lastReplyPreview: closed, pullRequests: merged }).groups).toEqual(['Resolved']);
            expect(labels({ lastReplyPreview: raw, pullRequests: merged }).groups).toEqual(['Resolved']);
        });

        it('is not Failed without a merged pull request, and keeps the plain sentence', () => {
            const { items, groups } = labels({ lastReplyPreview: raw });
            expect(groups).toEqual(['Idle']);
            expect(items[0].subtitle).toBe(closed);
        });

        it('keeps an ordinary failure under Failed', () => {
            expect(labels({ lastReplyPreview: 'Error: boom', pullRequests: merged }).groups).toEqual(['Failed']);
        });
    });

    it('moves a sandbox thread to Idle once its pull requests are merged', () => {
        const items = panelThreads(withOrchestrator, { kind: 'project', project }, null, {
            orchestratorId: 'orch',
            sandbox: [thread({
                id: 'rc1', projectId: 'group-p', serverId: 'local', serverLabel: 'This computer', sandboxId: 's', workspaceId: 'sandbox-s',
                title: 'Rename tab', chatStatus: 'completed', parentChatId: 'orch', updatedAt: ts('2026-12-10T11:00:00Z'),
                pullRequests: [{ repo: 'app', url: 'https://example.invalid/o/r/pull/12', state: SandboxPullRequestState.MERGED }],
            })],
        });
        const groups = groupThreads(items, '');
        expect(groups.find(g => g.label === 'Ready for review')).toBeUndefined();
        expect(groups.find(g => g.label === 'Idle')?.items.map(i => i.id)).toContain('sandbox:rc1');
    });

    it('puts a sandbox thread that asks a question under Waiting on you, at its chat\'s last activity', () => {
        const items = panelThreads(withOrchestrator, { kind: 'project', project }, null, {
            orchestratorId: 'orch',
            sandbox: [thread({
                id: 'rc1', projectId: 'group-p', serverId: 'local', sandboxId: 's', workspaceId: 'sandbox-s', title: 'Rename tab',
                chatStatus: 'running', pendingQuestions: 1, activityAt: ts('2026-12-10T12:00:00Z'), updatedAt: ts('2026-12-10T11:00:00Z'),
            })],
        });
        expect(items.at(-1)).toMatchObject({ id: 'sandbox:rc1', state: 'needs-you', activityAt: '2026-12-10T12:00:00.000Z' });
        expect(groupThreads(items, '')[0]).toMatchObject({ label: 'Waiting on you', items: [{ id: 'sandbox:rc1' }] });
    });

    it('lists the other chats in a thread\'s sandbox as threads', () => {
        const link = thread({
            id: 'rc1', projectId: 'group-p', serverId: 'local', sandboxId: 's', workspaceId: 'sandbox-s', title: 'Rename tab',
            chatId: 'p1', chatStatus: 'completed', lastReplyPreview: 'Renamed the tab.', updatedAt: ts('2026-12-10T11:00:00Z'),
            sandboxChats: [
                { chatId: 'p2', status: 'running', title: 'Write tests', parentChatId: 'p1', activityAt: ts('2026-12-10T11:30:00Z'), liveStatus: 'Running the suite', lastReplyPreview: 'Starting.' },
                { chatId: 'p3', status: 'completed', promptPreview: 'Check docs', parentChatId: 'p2', pendingQuestions: 2, lastReplyPreview: '**Which** docs?' },
                { chatId: 'p4', status: 'failed' },
            ],
        });
        const localSandbox = expect.objectContaining({ kind: 'local-sandbox' });
        expect(sandboxChildThreads(link)).toEqual([
            { id: 'sandbox:rc1:p2', linkId: 'rc1', processId: 'p2', title: 'Write tests', subtitle: 'Running the suite', state: 'working', activityAt: '2026-12-10T11:30:00.000Z', location: localSandbox },
            { id: 'sandbox:rc1:p3', linkId: 'rc1', processId: 'p3', title: 'Check docs', subtitle: 'Which docs?', state: 'needs-you', activityAt: '2026-12-10T11:00:00.000Z', location: localSandbox },
            { id: 'sandbox:rc1:p4', linkId: 'rc1', processId: 'p4', title: 'Untitled chat', subtitle: '', state: 'failed', activityAt: '2026-12-10T11:00:00.000Z', location: localSandbox },
        ]);
        const items = panelThreads([], { kind: 'project', project }, null, { sandbox: [link] });
        expect(items.map(i => i.id)).toEqual(['sandbox:rc1', 'sandbox:rc1:p2', 'sandbox:rc1:p3', 'sandbox:rc1:p4']);
        expect(items[0].subtitle).toBe('Renamed the tab.');
    });

    it('gives a sandbox thread and its chats their last output time as ISO text', () => {
        const link = thread({
            id: 'rc1', projectId: 'group-p', serverId: 'local', sandboxId: 's', workspaceId: 'sandbox-s', title: 'Plan perf',
            chatId: 'p1', chatStatus: 'running', updatedAt: ts('2026-12-10T11:00:00Z'), lastOutputAt: ts('2026-12-10T11:05:00Z'),
            sandboxChats: [{ chatId: 'p2', status: 'running', lastOutputAt: ts('2026-12-10T11:06:00Z') }],
        });
        expect(panelThreads([], { kind: 'project', project }, null, { sandbox: [link] }).map(i => i.lastOutputAt))
            .toEqual(['2026-12-10T11:05:00.000Z', '2026-12-10T11:06:00.000Z']);
    });

    it('lists a sandbox thread\'s artifacts and those of the other chats in its sandbox, read from the sandbox', () => {
        const link = thread({
            id: 'rc1', projectId: 'group-p', serverId: 'local', sandboxId: 's', workspaceId: 'sandbox-s', title: 'Plan perf',
            chatId: 'p1', chatStatus: 'completed', updatedAt: ts('2026-12-10T11:00:00Z'),
            artifacts: [{ id: 'a1', title: 'Findings', kind: 'markdown' }],
            sandboxChats: [{ chatId: 'p2', status: 'completed', title: 'Mock', artifacts: [{ id: 'a2', title: 'Mock page', kind: 'html' }] }],
        });
        const items = panelThreads([], { kind: 'project', project }, null, { sandbox: [link] });
        expect(items[0].artifacts).toEqual([{ id: 'a1', title: 'Findings', kind: 'markdown', source: { workspaceId: 'sandbox-s' } }]);
        expect(items[1].artifacts).toEqual([{ id: 'a2', title: 'Mock page', kind: 'html', source: { workspaceId: 'sandbox-s' } }]);
    });

    it('opens a remote sandbox\'s artifacts through that server, and lists none while it is unreachable', () => {
        const link = thread({
            id: 'rc1', projectId: 'group-p', serverId: 'arm', sandboxId: 's', workspaceId: 'sandbox-s', title: 'Plan perf',
            chatId: 'p1', chatStatus: 'completed', updatedAt: ts('2026-12-10T11:00:00Z'), online: true, baseUrl: 'http://arm:4000',
            artifacts: [{ id: 'a1', title: 'Findings', kind: 'markdown' }],
        });
        const [online] = panelThreads([], { kind: 'project', project }, null, { sandbox: [link] });
        expect(online.artifacts?.[0].source).toEqual({ workspaceId: 'sandbox-s', baseUrl: 'http://arm:4000', selectionId: expect.stringContaining('sandbox-s') });
        expect(panelThreads([], { kind: 'project', project }, null, { sandbox: [{ ...link, baseUrl: '', online: false }] })[0].artifacts).toBeUndefined();
    });

    it('never lists sandbox threads for a global chat', () => {
        expect(panelThreads(withOrchestrator, { kind: 'global' }, 'orch', { sandbox: [{ id: 'x' } as never] }).map(i => i.id)).toEqual(['kid']);
    });
});

describe('sandboxThreadState', () => {
    it('uses the latest chat state after an earlier link failure', () => {
        expect(sandboxThreadState(thread({ state: SandboxThreadState.FAILED, chatStatus: 'completed' }))).toBe('done');
        expect(sandboxThreadState(thread({ state: SandboxThreadState.UNCERTAIN, chatStatus: 'running' }))).toBe('working');
    });
    it('keeps a finished thread with a posted question waiting on the user', () => {
        expect(sandboxThreadState(thread({ state: SandboxThreadState.FAILED, chatStatus: 'completed', pendingQuestions: 1 }))).toBe('needs-you');
        const completed = buildChats([{ id: 'completed', status: 'completed', pendingAskUserCount: 1 }]);
        const rows = panelThreads(completed, { kind: 'project', project }, null);
        expect(groupThreads(rows, '').some(group => group.label === 'Waiting on you' && group.items.length > 0)).toBe(true);
    });
    it('maps link and chat states', () => {
        expect(sandboxThreadState(thread({ state: SandboxThreadState.PREPARING }))).toBe('queued');
        expect(sandboxThreadState(thread({ state: SandboxThreadState.FAILED }))).toBe('failed');
        expect(sandboxThreadState(thread({ state: SandboxThreadState.UNCERTAIN }))).toBe('failed');
        expect(sandboxThreadState(thread({ state: SandboxThreadState.STARTED, chatStatus: 'running' }))).toBe('working');
        expect(sandboxThreadState(thread({ state: SandboxThreadState.STARTED, chatStatus: 'completed' }))).toBe('done');
        expect(sandboxThreadState(thread({ state: SandboxThreadState.STARTED, chatStatus: 'cancelled' }))).toBe('cancelled');
        expect(sandboxThreadState(thread({ state: SandboxThreadState.STARTED }))).toBe('working');
        expect(sandboxThreadState(thread({ state: SandboxThreadState.STARTED, chatStatus: 'running', pendingQuestions: 1 }))).toBe('needs-you');
        // Reply finished, only background work (e.g. a dev server) still runs.
        const residual = formatResidualTasksStatus([{ type: 'shell' }]);
        expect(sandboxThreadState(thread({ state: SandboxThreadState.STARTED, chatStatus: 'running', liveStatus: residual }))).toBe('residual');
        expect(sandboxThreadState(thread({ state: SandboxThreadState.STARTED, chatStatus: 'running', liveStatus: 'Running the suite' }))).toBe('working');
        expect(sandboxChatState('running', 0, 0, residual)).toBe('residual');
        expect(sandboxChatState('completed', 0, 0, residual)).toBe('residual');
        // The finished chat's row keeps naming the command, beside "Needs you" too.
        expect(threadStatusLine({ status: 'completed', liveStatus: residual, lastReplyPreview: 'Approve the next step?' })).toBe(residual);
        expect(threadStatusLine({ status: 'completed', liveStatus: 'Running the suite', lastReplyPreview: 'Done.' })).toBe('Done.');
        // The other chats in a sandbox follow the same rule.
        const [child] = sandboxChildThreads(thread({ id: 'rc9', chatId: 'p1', chatStatus: 'completed', sandboxChats: [{ chatId: 'p2', status: 'running', liveStatus: residual }] }));
        expect(child).toMatchObject({ processId: 'p2', state: 'residual', subtitle: residual });
    });

    it('shows the refusal reason and a Settings > Accounts link for the server that runs the thread', () => {
        const reason = 'GitHub refused the push: the connected account has no write access';
        const local = panelThreads([], { kind: 'project', project }, null, {
            sandbox: [thread({ id: 'rc1', chatId: 'p1', serverId: 'local', title: 'Fix it', state: SandboxThreadState.STARTED, chatStatus: 'completed', openDecisions: 1, online: true, needsYouNote: reason })],
        });
        expect(local[0]).toMatchObject({ state: 'needs-you', subtitle: reason, fixLink: { href: '#admin/settings/providers' } });

        const remote = panelThreads([], { kind: 'project', project }, null, {
            sandbox: [thread({ id: 'rc2', chatId: 'p2', serverId: 'srv', baseUrl: 'https://arm.test', state: SandboxThreadState.STARTED, chatStatus: 'completed', openDecisions: 1, online: true, needsYouNote: reason })],
        });
        expect(remote[0].fixLink?.href).toBe('https://arm.test/#admin/settings/providers');

        const quiet = panelThreads([], { kind: 'project', project }, null, {
            sandbox: [thread({ id: 'rc3', chatId: 'p3', serverId: 'local', online: true, state: SandboxThreadState.STARTED, chatStatus: 'completed' })],
        });
        expect(quiet[0].fixLink).toBeUndefined();
        const [child] = sandboxChildThreads(thread({ id: 'rc4', chatId: 'p1', sandboxChats: [{ chatId: 'p2', status: 'completed', openDecisions: 1, needsYouNote: reason }] }));
        expect(child).toMatchObject({ state: 'needs-you', subtitle: reason, fixLink: { href: '#admin/settings/providers' } });
    });

    it('never reads a closed or deleted sandbox as working when its server lists no chat status', () => {
        expect(sandboxThreadState(thread({ state: SandboxThreadState.STARTED, sandboxState: SandboxState.PARKED }))).toBe('done');
        expect(sandboxThreadState(thread({ state: SandboxThreadState.STARTED, sandboxState: SandboxState.REMOVED }))).toBe('done');
    });
});

describe('finished work not pushed', () => {
    const idle = { id: 'rc1', chatId: 'p1', serverId: 'local', online: true, state: SandboxThreadState.STARTED, chatStatus: 'completed', unpushedCommits: 3 };
    const line = (extra: Parameters<typeof thread>[0] = {}) => panelThreads([], { kind: 'project', project }, null, { sandbox: [thread({ ...idle, ...extra })] })[0].subtitle;

    it('says so on the second line, in the singular and the plural', () => {
        expect(line()).toBe('Finished, 3 commits not pushed');
        expect(line({ unpushedCommits: 1 })).toBe('Finished, 1 commit not pushed');
    });

    it('replaces the parked text', () => {
        expect(line({ sandboxState: SandboxState.PARKED, branch: 'coc/x' })).toBe('Finished, 3 commits not pushed');
    });

    it('stays out when a pull request is open or merged, the thread still runs, or the server sent no count', () => {
        const pr = (state: SandboxPullRequestState) => [{ repo: 'a', url: 'https://x/pr/1', state }] as never;
        expect(line({ pullRequests: pr(SandboxPullRequestState.OPEN) })).not.toMatch(/not pushed/);
        expect(line({ pullRequests: pr(SandboxPullRequestState.MERGED) })).not.toMatch(/not pushed/);
        expect(line({ pullRequests: pr(SandboxPullRequestState.CLOSED) })).toBe('Finished, 3 commits not pushed');
        expect(line({ chatStatus: 'running' })).not.toMatch(/not pushed/);
        expect(line({ unpushedCommits: 0, sandboxState: SandboxState.PARKED, branch: 'coc/x', keptBranches: [] }))
            .toBe('The sandbox is closed; its work is kept on coc/x. Send a message to continue and it comes back.');
    });
});

describe('sandbox thread resolution', () => {
    const link = thread({
        id: 'rc1', projectId: 'group-p', serverId: 'devbox', sandboxId: 'sb1', workspaceId: 'sandbox-sb1', title: 'Fix it',
        chatId: 'p1', createdAt: ts('2026-12-13T10:00:00Z'), updatedAt: ts('2026-12-13T10:00:00Z'),
        sandboxState: SandboxState.PARKED, chatStatus: 'completed', activityAt: ts('2026-12-13T10:05:00Z'),
    });

    it('lists a thread its server resolved (Resolve and close sandbox) as resolved', () => {
        const items = panelThreads([], { kind: 'project', project }, null, { sandbox: [{ ...link, resolvedAt: ts('2026-12-13T10:06:00Z') }] });
        expect(items.find(i => i.id === 'sandbox:rc1')?.resolved).toBe(true);
    });

    it('lets a later Reopen in the project outlast the server\'s older resolve', () => {
        const items = panelThreads([], { kind: 'project', project }, null, {
            sandbox: [{ ...link, resolvedAt: ts('2026-12-13T10:06:00Z') }],
            threads: { threadMarks: { 'sandbox:rc1': create(ThreadMarkSchema, { resolved: false, markedAt: ts('2026-12-13T11:00:00Z') }) } },
        });
        expect(items.find(i => i.id === 'sandbox:rc1')?.resolved).toBeUndefined();
    });

    it('groups a deleted sandbox\'s thread under Resolved, not Idle, once its server lists the removal time', () => {
        const removed = { ...link, sandboxState: SandboxState.REMOVED, chatStatus: '', activityAt: undefined };
        const before = panelThreads([], { kind: 'project', project }, null, { sandbox: [removed] });
        expect(itemStage(before[0])).toBe('idle');
        const after = panelThreads([], { kind: 'project', project }, null, { sandbox: [{ ...removed, resolvedAt: ts('2026-12-14T00:00:00Z') }] });
        expect(after[0].resolved).toBe(true);
        expect(groupThreads(after, '').find(group => group.label === 'Idle')).toBeUndefined();
    });

    it('keeps a closed sandbox\'s thread open when its server lists no resolve time (it ran after the close)', () => {
        const items = panelThreads([], { kind: 'project', project }, null, { sandbox: [link] });
        expect(items[0].resolved).toBeUndefined();
        expect(itemStage(items[0])).toBe('idle');
    });
});

describe('prLabel', () => {
    it('shortens pull request URLs to their number', () => {
        expect(prLabel('https://example.invalid/o/r/pull/1226')).toBe('#1226');
        expect(prLabel('https://example.invalid/org/p/_git/r/pullrequest/42')).toBe('#42');
        expect(prLabel('https://example.invalid/other/thing')).toBe('thing');
    });
});

describe('groupThreads', () => {
    const items = panelThreads(chats, { kind: 'project', project }, null);

    it('groups by stage in a fixed order and drops empty groups', () => {
        expect(groupThreads(items, '').map(g => [g.label, g.items.map(i => i.id)])).toEqual([
            ['Failed', ['c2']],
            ['Waiting on you', ['c3']],
            ['Working', ['t1']],
            ['Idle', ['c1']],
        ]);
    });

    it('puts finished threads with a pull request in Ready for review, stopped ones in Stopped, resolved ones in a collapsed Resolved', () => {
        const groups = groupThreads([
            { id: 'a', title: 'A', subtitle: '', state: 'done', pullRequests: [{ name: 'app', url: 'https://example.invalid/o/r/pull/7' }] },
            { id: 'b', title: 'B', subtitle: '', state: 'cancelled' },
            { id: 'c', title: 'C', subtitle: '', state: 'cancelled', resolved: true },
        ], '');
        expect(groups.map(g => [g.label, g.collapsed, g.items.map(i => i.id)])).toEqual([
            ['Ready for review', false, ['a']],
            ['Stopped', false, ['b']],
            ['Resolved', true, ['c']],
        ]);
        expect(itemStage({ state: 'cancelled' })).toBe('stopped');
    });

    it('lists a finished reply with leftover processes apart from Working', () => {
        const groups = groupThreads([
            { id: 'w', title: 'W', subtitle: '', state: 'working' },
            { id: 'r', title: 'R', subtitle: 'Reply finished · still running: coc serve', state: 'residual' },
        ], '');
        expect(groups.map(g => [g.label, g.items.map(i => i.id)])).toEqual([
            ['Working', ['w']],
            ['Finished · still running', ['r']],
        ]);
        expect(itemStage({ state: 'residual' })).toBe('residual');
    });

    it('filters on title and subtitle, ignoring case', () => {
        const rows: ThreadItem[] = [
            { id: 'a', title: 'Add retry', subtitle: 'Running the checkout suite', state: 'working' },
            { id: 'b', title: 'Fix CHECKOUT', subtitle: '', state: 'done' },
        ];
        expect(groupThreads(rows, 'checkout').flatMap(g => g.items.map(i => i.id)).sort()).toEqual(['a', 'b']);
        expect(groupThreads(rows, 'SUITE').flatMap(g => g.items.map(i => i.id))).toEqual(['a']);
        expect(groupThreads(rows, 'nothing')).toEqual([]);
    });
});

describe('timeAgo', () => {
    it('formats minutes, hours and days', () => {
        const now = Date.parse('2026-12-10T12:00:00Z');
        expect(timeAgo('2026-12-10T12:00:00Z', now)).toBe('now');
        expect(timeAgo('2026-12-10T11:30:00Z', now)).toBe('30m');
        expect(timeAgo('2026-12-10T06:00:00Z', now)).toBe('6h');
        expect(timeAgo('2026-12-07T12:00:00Z', now)).toBe('3d');
        expect(timeAgo(undefined, now)).toBe('');
    });
});

describe('threadQuestionsSource', () => {
    const local = thread({ id: 'l1', serverId: 'local', workspaceId: 'sandbox-1', chatId: 'p1', pendingQuestions: 1 });
    const remote = thread({ id: 'r1', serverId: 'devbox', baseUrl: 'http://devbox:4000', workspaceId: 'sandbox-9', chatId: 'p9', pendingQuestions: 2,
        sandboxChats: [create(SandboxChatSchema, { chatId: 'child', pendingQuestions: 1 })] });

    it('reads a local sandbox thread on this server, counting its listed open questions', () => {
        expect(threadQuestionsSource(project, { threadId: 'l1' }, chats, [local, remote]))
            .toEqual({ chatId: 'p1', workspaceId: 'sandbox-1', route: 'sandbox-1', open: 1 });
    });

    describe('relayThreadGroup', () => {
        it('uses the listed sandbox, child, and project thread states', () => {
            const link = thread({ id: 'l1', chatId: 'p1', chatStatus: 'completed', sandboxChats: [
                create(SandboxChatSchema, { chatId: 'child', status: 'failed' }),
            ] });
            expect(relayThreadGroup({ threadId: 'l1', chatId: 'p1' }, chats, [link])).toBe('done');
            expect(relayThreadGroup({ chatId: 'p1' }, chats, [link])).toBe('done');
            expect(relayThreadGroup({ threadId: 'l1', chatId: 'child' }, chats, [link])).toBe('needsYou');
            expect(relayThreadGroup({ chatId: 't1' }, chats, [link])).toBe('working');
            expect(relayThreadGroup({ chatId: 'c3' }, chats, [link])).toBe('needsYou');
            expect(relayThreadGroup({ chatId: 'missing' }, chats, [link])).toBeUndefined();
            expect(relayThreadGroup({ threadId: 'l1' }, chats, [thread({ id: 'l1', chatStatus: 'completed', pendingQuestions: 1 })])).toBe('needsYou');
        });
    });

    it('routes a remote thread (or its child chat) to the server that hosts it', () => {
        const source = threadQuestionsSource(project, { chatId: 'p9' }, chats, [local, remote]);
        expect(source).toMatchObject({ chatId: 'p9', workspaceId: 'sandbox-9', open: 2 });
        expect(source?.route).not.toBe('sandbox-9');
        expect(threadQuestionsSource(project, { chatId: 'child' }, chats, [local, remote])).toMatchObject({ chatId: 'child', open: 1 });
    });

    it('reads a thread chat of the project, and nothing for a chat the view does not list', () => {
        expect(threadQuestionsSource(project, { chatId: 'c3' }, chats, [])).toMatchObject({ chatId: 'c3', open: 1 });
        expect(threadQuestionsSource(project, { chatId: 'nope' }, chats, [])).toBeUndefined();
    });
});
