/**
 * Project notifications: a chat of a project that starts waiting for the
 * user, fails, or finishes a turn notifies according to the project's
 * switches; reminders notify as needs-input; the first sight of a chat only
 * sets its baseline.
 */
import { describe, it, expect } from 'vitest';
import type { AIProcess } from '@plusplusoneplusplus/forge';
import { createProjectNotifier, effectiveSwitches, notificationStream, type ProjectNotificationEvent } from '../../src/server/workspaces/project-notifications';
import type { RepoGroupFile } from '../../src/server/workspaces/repo-group-workspace';

const PROJECT = 'group-p';

function chat(id: string, patch: Partial<AIProcess> = {}, workspaceId = PROJECT): AIProcess {
    return { id, type: 'clarification', promptPreview: `Chat ${id}`, status: 'running', startTime: new Date(), metadata: { type: 'chat', workspaceId }, ...patch } as AIProcess;
}

function setup(file: Partial<RepoGroupFile> = {}) {
    const groupFile = { name: 'Platform', members: [], orchestratorProcessId: 'orch', ...file } as RepoGroupFile;
    const events: ProjectNotificationEvent[] = [];
    const notifier = createProjectNotifier({
        resolveProject: ws => (ws === PROJECT || ws === 'sandbox-1' ? { id: PROJECT, file: groupFile } : undefined),
        threadIdOf: async (_p, ws, id) => (ws === 'sandbox-1' ? `sandbox:L1${id === 't1' ? '' : `:${id}`}` : undefined),
        getProcess: async id => chat(id, { status: 'completed' }),
        now: () => new Date('2026-12-15T07:00:00Z'),
    });
    notifier.subscribe(e => events.push(e));
    const flush = () => new Promise(r => setTimeout(r, 0));
    return { notifier, events, flush };
}

describe('project notifications', () => {
    it('defaults: needs input and project chat on, threads off', () => {
        expect(effectiveSwitches(undefined)).toEqual({ needsInput: true, projectChat: true, threads: false });
        expect(effectiveSwitches({ threads: true })).toEqual({ needsInput: true, projectChat: true, threads: true });
    });

    it('notifies when the project chat finishes a turn, not a thread (default off)', async () => {
        const { notifier, events, flush } = setup();
        notifier.onProcessChanged(chat('orch'));
        notifier.onProcessChanged(chat('t1', {}, 'sandbox-1'));
        notifier.onProcessChanged(chat('orch', { status: 'completed', result: 'Opened PR 12.\nMore text' }));
        notifier.onProcessChanged(chat('t1', { status: 'completed' }, 'sandbox-1'));
        await flush();
        expect(events).toEqual([expect.objectContaining({
            projectId: PROJECT, projectName: 'Platform', chatId: 'orch', kind: 'project_chat', title: 'Chat orch', body: 'Opened PR 12.', projectChat: true, threadId: 'orch',
        })]);
    });

    it('notifies threads finishing when turned on, with the panel thread id', async () => {
        const { notifier, events, flush } = setup({ notifications: { threads: true, projectChat: false } });
        notifier.onProcessChanged(chat('orch'));
        notifier.onProcessChanged(chat('t1', {}, 'sandbox-1'));
        notifier.onProcessChanged(chat('t2', {}, 'sandbox-1'));
        notifier.onProcessChanged(chat('orch', { status: 'completed' }));
        notifier.onProcessChanged(chat('t1', { status: 'completed' }, 'sandbox-1'));
        notifier.onProcessChanged(chat('t2', { status: 'completed' }, 'sandbox-1'));
        await flush();
        expect(events.map(e => [e.chatId, e.kind, e.threadId, e.body])).toEqual([
            ['t1', 'thread', 'sandbox:L1', 'Finished'], ['t2', 'thread', 'sandbox:L1:t2', 'Finished'],
        ]);
    });

    it('notifies a new question, a new decision card and a failed turn once each', async () => {
        const { notifier, events, flush } = setup();
        notifier.onProcessChanged(chat('t1', {}, 'sandbox-1'));
        const ask = { batchId: 'b', questionId: 'q', question: 'Which branch?', type: 'text' } as const;
        notifier.onProcessChanged(chat('t1', { pendingAskUser: [ask] }, 'sandbox-1'));
        notifier.onProcessChanged(chat('t1', { pendingAskUser: [ask] }, 'sandbox-1'));
        const decision = { id: 'dec_1', question: 'Keep SQLite?', options: [], recommended: 0, state: 'open' as const, createdAt: '' };
        notifier.onProcessChanged(chat('t1', { decisions: [decision] }, 'sandbox-1'));
        notifier.onProcessChanged(chat('t1', { decisions: [decision] }, 'sandbox-1'));
        notifier.onProcessChanged(chat('t1', { status: 'failed', error: 'Usage limit reached' }, 'sandbox-1'));
        await flush();
        expect(events.map(e => [e.kind, e.body])).toEqual([
            ['needs_input', 'Which branch?'], ['needs_input', 'Decision: Keep SQLite?'], ['needs_input', 'Usage limit reached'],
        ]);
    });

    it('stays quiet when needs input is off, for other projects, and on first sight', async () => {
        const { notifier, events, flush } = setup({ notifications: { needsInput: false } });
        notifier.onProcessChanged(chat('orch', { status: 'completed' }));
        notifier.onProcessChanged(chat('x'));
        notifier.onProcessChanged(chat('x', { status: 'failed' }));
        notifier.onProcessChanged(chat('o', {}, 'other-ws'));
        notifier.onProcessChanged(chat('o', { status: 'completed' }, 'other-ws'));
        notifier.onRemindersDue(PROJECT, ['x']);
        await flush();
        expect(events).toEqual([]);
    });

    it('notifies reminders that come due, skipping sandbox thread ids', async () => {
        const { notifier, events, flush } = setup();
        notifier.onRemindersDue(PROJECT, ['t9', 'sandbox:L1']);
        await flush();
        await flush();
        expect(events.map(e => [e.chatId, e.kind, e.body])).toEqual([['t9', 'needs_input', 'Reminder: back from being set aside']]);
    });

    it('streams notifications to a subscriber until aborted', async () => {
        const { notifier } = setup();
        const abort = new AbortController();
        const got: string[] = [];
        const done = (async () => { for await (const e of notificationStream(notifier, abort.signal)) { got.push(e.chatId); abort.abort(); } })();
        notifier.onProcessChanged(chat('orch'));
        notifier.onProcessChanged(chat('orch', { status: 'completed' }));
        await done;
        expect(got).toEqual(['orch']);
    });
});

describe('project notifications: refused pushes', () => {
    it('sends the reason alone, without the "Decision: " prefix', async () => {
        const { notifier, events, flush } = setup();
        notifier.onProcessChanged(chat('t1', {}, 'sandbox-1'));
        const reason = 'GitHub refused the push: the connected account has no write access';
        const refusal = { id: 'dec_auth', kind: 'not-authorized' as const, question: reason, options: [], recommended: 0, state: 'open' as const, createdAt: '' };
        notifier.onProcessChanged(chat('t1', { decisions: [refusal] }, 'sandbox-1'));
        await flush();
        expect(events.map(e => [e.kind, e.body])).toEqual([['needs_input', reason]]);
    });
});

describe('project notifications: remote sandbox threads', () => {
    const remote = (patch: Partial<import('../../src/server/workspaces/project-notifications').RemoteThreadChat> = {}) => ({
        projectId: PROJECT, linkId: 'L9', chatId: 'r1', linkChat: true, title: 'Remote fix', status: 'running', asks: 0, openDecisions: 0, ...patch,
    });

    it('notifies questions, decisions, failures and (when on) finished turns from listings', async () => {
        const { notifier, events, flush } = setup({ notifications: { threads: true } });
        notifier.onRemoteThreadChat(remote());
        notifier.onRemoteThreadChat(remote({ asks: 1 }));
        notifier.onRemoteThreadChat(remote({ asks: 1 }));
        notifier.onRemoteThreadChat(remote({ asks: 0, openDecisions: 1 }));
        notifier.onRemoteThreadChat(remote({ status: 'completed', endTime: 't1', openDecisions: 1, lastReplyPreview: 'Opened PR 7' }));
        // A turn that ran and finished between two listings.
        notifier.onRemoteThreadChat(remote({ status: 'completed', endTime: 't2', openDecisions: 1, lastReplyPreview: 'Merged' }));
        notifier.onRemoteThreadChat(remote({ status: 'failed', endTime: 't3', openDecisions: 1 }));
        await flush();
        expect(events.map(e => [e.kind, e.body, e.threadId])).toEqual([
            ['needs_input', 'Waiting for your answer', 'sandbox:L9'],
            ['needs_input', 'A decision card is waiting for you', 'sandbox:L9'],
            ['thread', 'Opened PR 7', 'sandbox:L9'],
            ['thread', 'Merged', 'sandbox:L9'],
            ['needs_input', 'The turn failed', 'sandbox:L9'],
        ]);
    });

    it('sets a baseline on first sight and follows the switches', async () => {
        const { notifier, events, flush } = setup();
        notifier.onRemoteThreadChat(remote({ status: 'completed', endTime: 't1' }));
        notifier.onRemoteThreadChat(remote({ status: 'completed', endTime: 't2' }));
        await flush();
        expect(events).toEqual([]);
    });
});
