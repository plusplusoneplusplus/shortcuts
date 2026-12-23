/**
 * Unit tests for `send_message` / `cancel_thread`: argument mapping onto the
 * create/post/cancel engine, the `thread` result field, the sandbox branch
 * (`repos` / `server`), and the validation that keeps them apart.
 */

import { describe, it, expect, vi } from 'vitest';
import type { CreateTaskInput, ProcessStore } from '@plusplusoneplusplus/forge';
import { callNativeTool } from '../../../src/server/llm-tools/native-tool';
import { createSendMessageTools } from '../../../src/server/llm-tools/send-message-tool';
import { createSendToConversationTool, firstTask, type SendToConversationRuntimeOptions } from '../../../src/server/llm-tools/send-to-conversation-tool';
import { chatImageId } from '../../helpers/chat-image-id';
import type { ServerListRow } from '../../../src/server/servers/server-list';

const invocation = { sessionId: 's', toolCallId: 'c', toolName: 'send_message', arguments: {} } as never;
const isOwnTaskCopy = (store: ProcessStore, processId: string | undefined, content: string) =>
    callNativeTool<boolean>('threads.isOwnTask', { processId, content }, { host: { 'chats.firstTask': id => firstTask(store, id) } });
const PARENT = 'queue_parent';
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==';
const PNG_ID = chatImageId(PNG);

function makeTools(opts: { workspaceId?: string; orchestrator?: boolean; runtime?: SendToConversationRuntimeOptions; projectThread?: { projectChat(): string | undefined; projectId?: string; toOrigin?(target: string, content: string): Promise<void> }; firstMessage?: string } = {}) {
    const workspaceId = opts.workspaceId ?? 'ws-1';
    const store = {
        getWorkspaces: vi.fn().mockResolvedValue([{ id: workspaceId, name: workspaceId, rootPath: `/repo/${workspaceId}` }]),
        getProcess: vi.fn(async (id: string) => ({ id, metadata: { workspaceId, provider: 'copilot', ...(id === PARENT && opts.orchestrator ? { orchestrator: true } : {}) },
            // The invoking chat holds one user-attached image.
            ...(id === PARENT ? { conversationTurns: [{ role: 'user', content: opts.firstMessage ?? 'see this', images: [PNG] }] } : {}) }) as never),
    } as Partial<ProcessStore> as ProcessStore;
    const enqueueChat = vi.fn(async (_input: CreateTaskInput) => 'task-1');
    const deliver = vi.fn().mockResolvedValue({ turnIndex: 3 });
    const tools = createSendMessageTools({
        store, workspaceId, enqueueChat, sendMessage: deliver, parentProcessId: PARENT,
        runtime: { serverIdentity: 'local-installation', isAutoProviderRoutingAvailable: () => true, ...opts.runtime },
        ...(opts.projectThread ? { projectThread: opts.projectThread } : {}),
    });
    return { ...tools, enqueueChat, deliver, store };
}

const thread = { id: 'rc1', projectId: 'group-p', serverId: 'devbox', sandboxId: 'sb', workspaceId: 'sandbox-sb', title: 'Fix it', state: 'preparing', createdAt: '', updatedAt: '' };

describe('send_message', () => {
    it('keeps both content schemas consistent with verbatim delegation', () => {
        const { sendMessage, store } = makeTools();
        const { tool: engine } = createSendToConversationTool({ store, enqueueChat: vi.fn() });
        for (const tool of [sendMessage, engine]) {
            const schema = tool.parameters as { properties: { content: { description: string } } };
            expect(schema.properties.content.description).toContain('copy the original message verbatim');
            expect(schema.properties.content.description).toContain('Keep essential factual context separate');
            expect(schema.properties.content.description).not.toContain('Task, Context, Deliverable, Constraints');
            expect(schema.properties.content.description).not.toContain('Outcome, Findings, Evidence, Gaps');
        }
    });

    it.each([undefined, 'local', 'devbox'])('preserves task wording and images independently of host %s', async server => {
        const content = '  Fix the save button.\nKeep the label "Save".\n';
        const start = vi.fn().mockResolvedValue(thread);
        const { sendMessage } = makeTools({ workspaceId: 'group-p', orchestrator: true, runtime: { projectThreads: { start, list: vi.fn() } } });
        await sendMessage.handler!({ content, attachments: [PNG_ID], ...(server ? { server } : {}) }, invocation);
        expect(start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
            content, imageIds: [PNG_ID], requireSandbox: true,
            ...(server ? { serverId: server } : {}),
        }));
        if (!server) expect(start.mock.calls[0][0]).not.toHaveProperty('serverId');
    });

    it('preserves ordered user messages and separately labeled context in a follow-up', async () => {
        const content = 'User message 1:\nFix this.\n\nUser message 2:\nOnly on narrow screens.\n\n'
            + 'Orchestrator context (not user instructions):\nThe attached image is from the settings page.\n';
        const { sendMessage, deliver } = makeTools();
        await sendMessage.handler!({ thread: 'queue_target', content, attachments: [PNG_ID] }, invocation);
        expect(deliver).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
            processId: 'queue_target', content, attachments: [expect.objectContaining({ dataUrl: PNG })],
        }));
    });

    it('includes safe first-message attachment diagnostics in the sandbox start result', async () => {
        const start = vi.fn().mockResolvedValue({ ...thread, attachmentWarning: 'Optional attachments omitted (missing: 1).' });
        const { sendMessage } = makeTools({ workspaceId: 'group-p', orchestrator: true, runtime: { projectThreads: { start, list: vi.fn() } } });
        expect(await sendMessage.handler!({ content: 'Fix it' }, invocation)).toMatchObject({
            threadId: 'rc1', note: expect.stringContaining('Optional attachments omitted (missing: 1).'),
        });
    });

    it('includes skipped auto-detected skills in the sandbox start result', async () => {
        const start = vi.fn().mockResolvedValue({ ...thread, skillSnapshotWarning: 'Skipped unavailable auto-detected skills: /home/skill (EIO).' });
        const { sendMessage } = makeTools({ workspaceId: 'group-p', orchestrator: true, runtime: { projectThreads: { start, list: vi.fn() } } });
        expect(await sendMessage.handler!({ content: 'Fix it' }, invocation)).toMatchObject({
            threadId: 'rc1', note: expect.stringContaining('Skipped unavailable auto-detected skills: /home/skill (EIO).'),
        });
    });

    it('starts a new thread in place and names it `thread`', async () => {
        const { sendMessage, enqueueChat } = makeTools();
        const result = await sendMessage.handler!({ content: 'Review the plan', title: 'Review' }, invocation) as any;
        expect(result).toMatchObject({ thread: 'queue_task-1' });
        expect(result).not.toHaveProperty('processId');
        expect(enqueueChat).toHaveBeenCalledTimes(1);
    });

    it('enforces project sandbox creation at the model-facing tool boundary', async () => {
        const start = vi.fn().mockResolvedValue(thread);
        const { sendMessage, enqueueChat } = makeTools({ workspaceId: 'group-p', orchestrator: true, runtime: { projectThreads: { start, list: vi.fn() } } });
        expect(await sendMessage.handler!({ content: 'Fix it', workspaceId: 'ws-repo' }, invocation)).toMatchObject({ error: expect.stringContaining('cannot target another workspace') });
        expect(await sendMessage.handler!({ content: 'Fix it' }, invocation)).toMatchObject({ threadId: 'rc1' });
        expect(start).toHaveBeenCalledWith(expect.objectContaining({ projectId: 'group-p', requireSandbox: true }));
        expect(enqueueChat).not.toHaveBeenCalled();
    });

    it('steers follow-ups by default and reports how the target took it', async () => {
        const { sendMessage, deliver } = makeTools();
        deliver.mockResolvedValueOnce({ turnIndex: 4, delivery: 'steered' });
        const result = await sendMessage.handler!({ thread: 'queue_target', content: 'also do X' }, invocation) as any;
        expect(result).toMatchObject({ thread: 'queue_target', turnIndex: 4, delivery: 'steered' });
        expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ processId: 'queue_target', deliveryMode: 'steer' }));
    });

    it('says a queued follow-up waits for the current turn and does not stop it', async () => {
        const { sendMessage, deliver } = makeTools();
        deliver.mockResolvedValueOnce({ turnIndex: -1, delivery: 'queued' });
        const result = await sendMessage.handler!({ thread: 'queue_target', content: 'stop that' }, invocation) as any;
        expect(result).toMatchObject({ delivery: 'queued', note: expect.stringContaining('queued for a separate turn') });
        expect(result.note).toContain('cancel_thread');
    });

    it('passes follow-up settings to delivery and ignores an old delivery arg', async () => {
        const { sendMessage, deliver } = makeTools();
        await sendMessage.handler!({ thread: 'queue_target', content: 'x', mode: 'ask' }, invocation);
        expect(deliver).toHaveBeenLastCalledWith(expect.objectContaining({ deliveryMode: 'steer', mode: 'ask' }));
        await sendMessage.handler!({ thread: 'queue_target', content: 'x', model: 'gpt-x' }, invocation);
        expect(deliver).toHaveBeenLastCalledWith(expect.objectContaining({ deliveryMode: 'steer', model: 'gpt-x' }));
        await sendMessage.handler!({ thread: 'queue_target', content: 'x', delivery: 'queue' } as never, invocation);
        expect(deliver).toHaveBeenLastCalledWith(expect.objectContaining({ deliveryMode: 'steer' }));
        expect(deliver).not.toHaveBeenLastCalledWith(expect.objectContaining({ delivery: expect.anything() }));
    });

    it('sends no delivery mode when starting a new thread', async () => {
        const { sendMessage, enqueueChat } = makeTools();
        await sendMessage.handler!({ content: 'Review the plan', title: 'Review' }, invocation);
        expect(JSON.stringify(enqueueChat.mock.calls[0][0])).not.toContain('deliveryMode');
    });

    it('rejects repos/server with a thread', async () => {
        const { sendMessage, enqueueChat } = makeTools();
        expect(await sendMessage.handler!({ content: 'x', thread: 't', server: 'local' }, invocation)).toMatchObject({ error: expect.stringContaining('new thread') });
        expect(enqueueChat).not.toHaveBeenCalled();
    });

    it('starts a sandbox thread from a project chat with explicit repos and server', async () => {
        const start = vi.fn().mockResolvedValue(thread);
        const { sendMessage, enqueueChat } = makeTools({ workspaceId: 'group-p', runtime: { projectThreads: { start, list: vi.fn() } } });
        const result = await sendMessage.handler!({
            content: 'Fix the bug', title: 'Fix it', server: ' devbox ',
            repos: [{ url: ' https://github.com/acme/app ', baseRef: 'release', readOnly: false }],
        }, invocation);
        expect(result).toMatchObject({ threadId: 'rc1', state: 'preparing' });
        expect(start).toHaveBeenCalledWith(expect.objectContaining({
            projectId: 'group-p', parentProcessId: PARENT, content: 'Fix the bug', mode: 'autopilot', title: 'Fix it',
            serverId: 'devbox', repos: [{ url: 'https://github.com/acme/app', baseRef: 'release' }],
        }));
        expect(enqueueChat).not.toHaveBeenCalled();
    });

    it('continues a newly created local sandbox by its returned threadId once its chat starts', async () => {
        const start = vi.fn().mockResolvedValue({ ...thread, serverId: 'local' });
        const list = vi.fn().mockResolvedValue([{ ...thread, serverId: 'local' }]);
        const { sendMessage, deliver, enqueueChat, store } = makeTools({
            workspaceId: 'group-p', runtime: { projectThreads: { start, list } },
        });
        const created = await sendMessage.handler!({ content: 'Fix it', server: 'local' }, invocation);
        expect(created).toMatchObject({ threadId: 'rc1' });
        expect(await sendMessage.handler!({ thread: 'rc1', content: 'Also this' }, invocation))
            .toMatchObject({ error: expect.stringContaining('has not started'), dispatchState: 'not-started' });
        expect(deliver).not.toHaveBeenCalled();
        list.mockResolvedValue([{ ...thread, serverId: 'local', state: 'started', processId: 'queue_sandbox' }]);
        expect(await sendMessage.handler!({ thread: 'rc1', content: 'Also this' }, invocation))
            .toMatchObject({ error: expect.stringContaining('requested workspace'), dispatchState: 'not-started' });
        expect(deliver).not.toHaveBeenCalled();
        vi.mocked(store.getProcess).mockImplementation(async id => ({
            id, metadata: { workspaceId: id === PARENT ? 'group-p' : 'sandbox-sb', provider: 'copilot' },
        }) as never);
        expect(await sendMessage.handler!({ thread: 'rc1', content: 'Also this' }, invocation))
            .toMatchObject({ thread: 'queue_sandbox', threadId: 'rc1', turnIndex: 3, openLink: '#chat-references/local-installation/sandbox-sb/queue_sandbox' });
        expect(list).toHaveBeenLastCalledWith('group-p');
        expect(deliver).toHaveBeenCalledTimes(1);
        expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ processId: 'queue_sandbox', content: 'Also this', deliveryMode: 'steer' }));
        expect(enqueueChat).not.toHaveBeenCalled();
        expect(start).toHaveBeenCalledTimes(1);
    });

    it('reopens reporting of a local sandbox thread once a follow-up is delivered, by threadId or chat id', async () => {
        const list = vi.fn().mockResolvedValue([{ ...thread, serverId: 'local', state: 'started', processId: 'queue_sandbox' }]);
        const reportingThread = vi.fn().mockReturnValue('rc1');
        const { sendMessage, deliver, store } = makeTools({ workspaceId: 'group-p', runtime: { projectThreads: { start: vi.fn(), list, reportingThread } } });
        vi.mocked(store.getProcess).mockImplementation(async id => ({
            id, metadata: { workspaceId: id === PARENT ? 'group-p' : 'sandbox-sb', provider: 'copilot' },
        }) as never);
        const target = { serverId: 'local', workspaceId: 'sandbox-sb', processId: 'queue_sandbox', parentProcessId: PARENT };
        expect(await sendMessage.handler!({ thread: 'rc1', content: 'More work' }, invocation)).toMatchObject({ threadId: 'rc1' });
        expect(reportingThread).toHaveBeenCalledExactlyOnceWith('group-p', target);
        expect(await sendMessage.handler!({ thread: 'queue_sandbox', content: 'And this' }, invocation)).toMatchObject({ thread: 'queue_sandbox' });
        expect(reportingThread).toHaveBeenLastCalledWith('group-p', target);

        // Nothing was delivered: the thread is left as it was.
        reportingThread.mockClear();
        deliver.mockRejectedValueOnce(new Error('busy'));
        expect(await sendMessage.handler!({ thread: 'rc1', content: 'Again' }, invocation)).toHaveProperty('error');
        expect(reportingThread).not.toHaveBeenCalled();
    });

    it('resolves a returned remote sandbox threadId to its exact owner and forwards images', async () => {
        const postRemoteChat = vi.fn().mockResolvedValue({ processId: 'queue_remote', serverIdentity: 'remote-owner', turnIndex: 2, delivery: 'steered' });
        const list = vi.fn().mockResolvedValue([{ ...thread, state: 'started', processId: 'queue_remote' }]);
        const { sendMessage, deliver } = makeTools({ workspaceId: 'group-p', runtime: {
            projectThreads: { start: vi.fn(), list },
            workspaceDirectory: { list: vi.fn(), listRemoteChats: vi.fn(), startRemoteChat: vi.fn(), postRemoteChat },
        } });
        expect(await sendMessage.handler!({ thread: 'rc1', content: 'See this', attachments: [PNG_ID] }, invocation))
            .toMatchObject({ thread: 'queue_remote', threadId: 'rc1', openLink: '#chat-references/remote-owner/sandbox-sb/queue_remote', delivery: 'steered' });
        expect(postRemoteChat).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
            serverId: 'devbox', workspaceId: 'sandbox-sb', processId: 'queue_remote', deliveryMode: 'steer',
            attachments: [expect.objectContaining({ dataUrl: PNG })],
        }));
        expect(deliver).not.toHaveBeenCalled();
    });

    it('never sends a canonical thread to a mismatched workspace, another project, or a fallback owner', async () => {
        const list = vi.fn().mockResolvedValue([{ ...thread, state: 'started', processId: 'queue_remote' }]);
        const { sendMessage, deliver, enqueueChat } = makeTools({ workspaceId: 'group-p',
            runtime: { projectThreads: { start: vi.fn(), list } } });
        expect(await sendMessage.handler!({ thread: 'rc1', workspaceId: 'local', content: 'x' }, invocation))
            .toMatchObject({ error: expect.stringContaining('does not match'), dispatchState: 'not-started' });
        list.mockResolvedValue([{ ...thread, projectId: 'group-other', processId: 'queue_other' }]);
        expect(await sendMessage.handler!({ thread: 'rc1', content: 'x' }, invocation))
            .toMatchObject({ error: expect.stringContaining('does not belong'), dispatchState: 'not-started' });
        list.mockResolvedValue([]);
        expect(await sendMessage.handler!({ thread: 'rc1', content: 'x' }, invocation))
            .toMatchObject({ dispatchState: 'not-started' });
        list.mockRejectedValue(new Error('Host unavailable'));
        expect(await sendMessage.handler!({ thread: 'rc1', content: 'x' }, invocation))
            .toMatchObject({ error: expect.stringContaining('Host unavailable'), dispatchState: 'not-started' });
        expect(deliver).not.toHaveBeenCalled();
        expect(enqueueChat).not.toHaveBeenCalled();
    });

    it('says a sandbox thread reports back only when the server watches it for results', async () => {
        const watched = vi.fn().mockResolvedValue({ ...thread, report: { state: 'watching' } });
        const tracked = await makeTools({ workspaceId: 'group-p', runtime: { projectThreads: { start: watched, list: vi.fn() } } })
            .sendMessage.handler!({ content: 'Fix the bug', server: 'devbox' }, invocation);
        expect(tracked).toMatchObject({ threadId: 'rc1', resultDelivery: { status: 'tracked', jobId: 'rc1' }, note: expect.stringContaining('reports back') });

        const unwatched = vi.fn().mockResolvedValue(thread);
        const plain = await makeTools({ workspaceId: 'group-p', runtime: { projectThreads: { start: unwatched, list: vi.fn() } } })
            .sendMessage.handler!({ content: 'Fix the bug', server: 'devbox' }, invocation);
        expect(plain).not.toHaveProperty('resultDelivery');
        expect((plain as { note: string }).note).not.toContain('reports back');
    });

    it('refuses sandbox threads outside a project and invalid sandbox arguments', async () => {
        const start = vi.fn().mockResolvedValue(undefined);
        const inProject = makeTools({ workspaceId: 'group-p', runtime: { projectThreads: { start, list: vi.fn() } } }).sendMessage;
        expect(await inProject.handler!({ content: 'x', server: 'local' }, invocation)).toMatchObject({ error: 'Sandbox threads start only from chats in a project.' });
        expect(await inProject.handler!({ content: 'x', repos: [] }, invocation)).toMatchObject({ error: expect.stringContaining('non-empty') });
        expect(await inProject.handler!({ content: 'x', server: 'local', workspaceId: 'ws-1' }, invocation)).toMatchObject({ error: expect.stringContaining('not both') });
        expect(await inProject.handler!({ content: 'x', server: 'local', mode: 'ralph' }, invocation)).toMatchObject({ error: expect.stringContaining('Ralph') });
        const noProject = makeTools().sendMessage;
        expect(await noProject.handler!({ content: 'x', server: 'local' }, invocation)).toMatchObject({ error: 'Sandbox threads start only from chats in a project.' });
    });

    it('reports a sandbox manager refusal as an error', async () => {
        const start = vi.fn().mockRejectedValue(new Error('Server \'nope\' is not registered'));
        const { sendMessage } = makeTools({ workspaceId: 'group-p', runtime: { projectThreads: { start, list: vi.fn() } } });
        expect(await sendMessage.handler!({ content: 'x', server: 'nope' }, invocation))
            .toEqual({ error: 'Could not start the sandbox thread: Server \'nope\' is not registered' });
    });
});

describe('send_message: default placement on a busy machine', () => {
    function row(id: string, machine?: Partial<NonNullable<NonNullable<ServerListRow['sandboxes']>['machine']>>, extra: Partial<ServerListRow> = {}): ServerListRow {
        return {
            id, name: id === 'local' ? 'This computer' : `${id} box`, kind: id === 'local' ? 'local' : 'ssh', connection: 'online',
            sandboxes: {
                state: 'ok', slots: { max: 10, active: 1, preparing: 0, parked: 0 }, perRepo: { default: 5, usage: [] },
                disk: { minFreeGb: 5, cacheGb: 0 }, cachedRepos: [], signIns: [],
                ...(machine ? { machine: { cpus: 2, loadAvg1m: 1, memGb: { total: 8, available: 6 }, busySandboxes: 0, maxBusy: 1, ...machine } } : {}),
            },
            ...extra,
        };
    }
    const busyArm = row('arm', { busySandboxes: 1, busy: '1 sandbox is already working there (limit 1 on 2 CPUs)' });

    function setup(rows: ServerListRow[], runOn: string | null = 'arm', orchestrator = true) {
        const start = vi.fn().mockResolvedValue(thread);
        const listServers = vi.fn().mockResolvedValue(rows);
        const { sendMessage } = makeTools({
            workspaceId: 'group-p', orchestrator,
            runtime: { projectThreads: { start, list: vi.fn() }, listServers, projectRunOn: () => runOn ?? undefined },
        });
        return { sendMessage, start, listServers };
    }

    it('does not start a thread on the project\'s busy machine and names the machines with room', async () => {
        const { sendMessage, start } = setup([
            row('local', { cpus: 8, maxBusy: 4, busySandboxes: 1, memGb: { total: 32, available: 20 } }),
            busyArm,
            row('gpu', { busySandboxes: 1, maxBusy: 1, busy: 'full' }),
            row('old'),
            row('off', { cpus: 16, maxBusy: 8 }, { connection: 'offline' }),
        ]);
        const result = await sendMessage.handler!({ content: 'Port the connector' }, invocation) as { error: string; dispatchState: string };
        expect(start).not.toHaveBeenCalled();
        expect(result.dispatchState).toBe('not-started');
        expect(result.error).toContain('arm box, where this project\'s threads run, is busy: 1 sandbox is already working there (limit 1 on 2 CPUs)');
        expect(result.error).toContain('Machines with room: This computer (`server: "local"`, 8 CPUs, 20 GB memory free, 1/4 busy).');
        for (const other of ['gpu box', 'old box', 'off box']) { expect(result.error).not.toContain(other); }
        expect(result.error).toContain('pass `server: "arm"`');
    });

    it('says when no other machine has room', async () => {
        const { sendMessage, start } = setup([row('local', { busySandboxes: 2, maxBusy: 2, busy: 'full' }), busyArm]);
        expect(await sendMessage.handler!({ content: 'Port it' }, invocation)).toMatchObject({ error: expect.stringContaining('No other machine has room now.') });
        expect(start).not.toHaveBeenCalled();
    });

    it('checks this machine for an orchestrator in a project with no "Run chats on"', async () => {
        const { sendMessage, start } = setup([row('local', { busySandboxes: 1, busy: 'full' })], null);
        expect(await sendMessage.handler!({ content: 'Port it' }, invocation)).toMatchObject({ error: expect.stringContaining('This computer, where') });
        expect(start).not.toHaveBeenCalled();
    });

    it('also holds back a thread that names repos but no server', async () => {
        const { sendMessage, start } = setup([busyArm], 'arm', false);
        const result = await sendMessage.handler!({ content: 'Port it', repos: [{ url: 'https://github.com/acme/app' }] }, invocation);
        expect(result).toMatchObject({ dispatchState: 'not-started', error: expect.stringContaining('is busy') });
        expect(start).not.toHaveBeenCalled();
    });

    it.each(['arm', 'local'])('starts on an explicit server %s without checking load', async server => {
        const { sendMessage, start, listServers } = setup([busyArm, row('local', { busy: 'full' })]);
        expect(await sendMessage.handler!({ content: 'Port it', server }, invocation)).toMatchObject({ threadId: 'rc1' });
        expect(start).toHaveBeenCalledWith(expect.objectContaining({ serverId: server }));
        expect(listServers).not.toHaveBeenCalled();
    });

    it('starts when the machine has room, reports no load (older server), or the listing fails', async () => {
        for (const rows of [[row('arm', { busySandboxes: 0 })], [row('arm')], [{ ...row('arm'), sandboxes: undefined, error: 'unreachable' }]]) {
            const { sendMessage, start } = setup(rows);
            expect(await sendMessage.handler!({ content: 'Port it' }, invocation)).toMatchObject({ threadId: 'rc1' });
            expect(start).toHaveBeenCalledOnce();
        }
        const start = vi.fn().mockResolvedValue(thread);
        const { sendMessage } = makeTools({ workspaceId: 'group-p', orchestrator: true, runtime: {
            projectThreads: { start, list: vi.fn() }, listServers: vi.fn().mockRejectedValue(new Error('boom')), projectRunOn: () => 'arm',
        } });
        expect(await sendMessage.handler!({ content: 'Port it' }, invocation)).toMatchObject({ threadId: 'rc1' });
    });

    it('checks two threads started at once one after the other, so the second sees the first', async () => {
        let busy = 0;
        const start = vi.fn(async () => { await new Promise(resolve => setTimeout(resolve, 5)); busy += 1; return thread; });
        const listServers = vi.fn(async () => [busy > 0 ? busyArm : row('arm', { busySandboxes: 0 })]);
        const { sendMessage } = makeTools({ workspaceId: 'group-p', orchestrator: true, runtime: { projectThreads: { start, list: vi.fn() }, listServers, projectRunOn: () => 'arm' } });
        const answers = await Promise.all([
            sendMessage.handler!({ content: 'Port git providers' }, invocation),
            sendMessage.handler!({ content: 'Port connector' }, invocation),
        ]);
        // Either call may get its turn first.
        expect(answers).toContainEqual(expect.objectContaining({ threadId: 'rc1' }));
        expect(answers).toContainEqual(expect.objectContaining({ dispatchState: 'not-started', error: expect.stringContaining('is busy') }));
        expect(start).toHaveBeenCalledOnce();
    });
});

describe('send_message attachments', () => {
    const wire = { name: `${PNG_ID}.png`, mimeType: 'image/png', size: expect.any(Number), dataUrl: PNG };

    it('attaches the named images to a new in-place thread', async () => {
        const { sendMessage, enqueueChat } = makeTools();
        await sendMessage.handler!({ content: 'Fix what the screenshot shows', attachments: [PNG_ID] }, invocation);
        expect(enqueueChat.mock.calls[0][0].payload.attachments).toEqual([wire]);
    });

    it('attaches the named images to a follow-up', async () => {
        const { sendMessage, deliver } = makeTools();
        await sendMessage.handler!({ thread: 'queue_target', content: 'here is the screenshot', attachments: [PNG_ID] }, invocation);
        expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ processId: 'queue_target', attachments: [wire] }));
    });

    it('passes image ids to a sandbox thread, which resolves them when its first message goes out', async () => {
        const start = vi.fn().mockResolvedValue(thread);
        const { sendMessage } = makeTools({ workspaceId: 'group-p', runtime: { projectThreads: { start, list: vi.fn() } } });
        await sendMessage.handler!({ content: 'Fix it', server: 'devbox', attachments: [PNG_ID, PNG_ID] }, invocation);
        expect(start).toHaveBeenCalledWith(expect.objectContaining({ parentProcessId: PARENT, imageIds: [PNG_ID] }));
    });

    it('sends nothing when an id is unknown or the target is a Ralph goal', async () => {
        const { sendMessage, enqueueChat, deliver } = makeTools();
        expect(await sendMessage.handler!({ content: 'x', attachments: ['img_0123456789'] }, invocation))
            .toMatchObject({ error: expect.stringContaining('Unknown attachment id'), dispatchState: 'not-started' });
        expect(await sendMessage.handler!({ thread: 'queue_target', content: 'x', attachments: ['/tmp/coc-attach-1/a.png'] }, invocation))
            .toMatchObject({ error: expect.stringContaining('Invalid attachment id') });
        expect(await sendMessage.handler!({ content: 'x', mode: 'ralph', attachments: [PNG_ID] }, invocation))
            .toMatchObject({ error: expect.stringContaining('Ralph') });
        expect(enqueueChat).not.toHaveBeenCalled();
        expect(deliver).not.toHaveBeenCalled();
    });

    it('omits attachments when none are named', async () => {
        const { sendMessage, enqueueChat } = makeTools();
        await sendMessage.handler!({ content: 'x', attachments: [] }, invocation);
        expect(enqueueChat.mock.calls[0][0].payload).not.toHaveProperty('attachments');
    });
});

describe('cancel_thread', () => {
    it('cancels through the runtime and names the result `thread`', async () => {
        const cancelConversation = vi.fn().mockResolvedValue({ processId: 'queue_target', cancelled: true, status: 'cancelled' });
        const { cancelThread } = makeTools({ runtime: { cancelConversation } });
        expect(await cancelThread.handler!({ thread: 'queue_target' }, invocation)).toEqual({ thread: 'queue_target', cancelled: true, status: 'cancelled' });
        expect(cancelConversation).toHaveBeenCalledWith('queue_target', undefined);
    });

    it('requires a thread', async () => {
        const { cancelThread } = makeTools();
        expect(await cancelThread.handler!({ thread: ' ' }, invocation)).toEqual({ error: 'cancel_thread requires a non-empty thread.' });
    });
});

describe('send_message from a project thread (threads never start threads)', () => {
    const projectThread = (chat?: string) => ({ projectChat: () => chat });

    it('refuses a new thread, in place or in a sandbox, and points at the project chat', async () => {
        const start = vi.fn();
        const { sendMessage, enqueueChat, deliver } = makeTools({
            workspaceId: 'group-p', projectThread: projectThread('queue_orch'), runtime: { projectThreads: { start, list: vi.fn() } },
        });
        for (const args of [{ content: 'Fix it' }, { content: 'Fix it', repos: [{ url: 'https://github.com/o/r' }] }, { content: 'Hi', project: 'other' }]) {
            const result = await sendMessage.handler!(args as never, invocation);
            expect(result).toMatchObject({ error: expect.stringContaining('thread: "project"'), dispatchState: 'not-started' });
        }
        expect(enqueueChat).not.toHaveBeenCalled();
        expect(start).not.toHaveBeenCalled();
        expect(deliver).not.toHaveBeenCalled();
    });

    it('sends `thread: "project"` to the project chat with the content and images only', async () => {
        const { sendMessage, deliver } = makeTools({ workspaceId: 'sandbox-sb', projectThread: projectThread('queue_orch') });
        const content = 'User message:\nAlso add dark mode.';
        const result = await sendMessage.handler!({ thread: 'project', content, attachments: [PNG_ID], mode: 'ralph', model: 'x' } as never, invocation);
        expect(deliver).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
            processId: 'queue_orch', content, deliveryMode: 'steer', attachments: [expect.objectContaining({ dataUrl: PNG })],
        }));
        expect(deliver.mock.calls[0][0]).not.toHaveProperty('mode');
        expect(deliver.mock.calls[0][0]).not.toHaveProperty('model');
        expect(result).toMatchObject({ thread: 'queue_orch' });
    });

    const TASK = 'Start the last layer 2 lib: port packages/devtunnel to Rust, delete the old TypeScript, and run it on the MacBook.';

    it('refuses to send the thread\'s own task back to the project chat', async () => {
        const { sendMessage, deliver } = makeTools({ workspaceId: 'sandbox-sb', projectThread: projectThread('queue_orch'), firstMessage: TASK });
        for (const content of [TASK, `Please start a thread:\n\n**${TASK.toUpperCase()}**`, TASK.slice(0, 90)]) {
            expect(await sendMessage.handler!({ thread: 'project', content }, invocation)).toMatchObject({
                error: expect.stringContaining('do it yourself'), dispatchState: 'not-started',
            });
        }
        expect(deliver).not.toHaveBeenCalled();
        // Separate work, a short excerpt, or a message to another thread still goes out.
        await sendMessage.handler!({ thread: 'project', content: 'User asked for a separate thread: add dark mode to the dashboard.' }, invocation);
        await sendMessage.handler!({ thread: 'project', content: 'port packages/devtunnel to Rust' }, invocation);
        await sendMessage.handler!({ thread: 'queue_other', content: TASK }, invocation);
        expect(deliver).toHaveBeenCalledTimes(3);
    });

    it('never treats a short first message or a failed store read as the thread\'s own task', async () => {
        const short = { getProcess: vi.fn().mockResolvedValue({ conversationTurns: [{ role: 'user', content: 'Fix it' }] }) } as never;
        expect(await isOwnTaskCopy(short, 'p', 'Fix it')).toBe(false);
        const failing = { getProcess: vi.fn().mockRejectedValue(new Error('boom')) } as never;
        expect(await isOwnTaskCopy(failing, 'p', TASK)).toBe(false);
        expect(await isOwnTaskCopy(short, undefined, TASK)).toBe(false);
        // A queue_ id falls back to its task id.
        const queued = { getProcess: vi.fn(async (id: string) => id === 't1' ? { conversationTurns: [{ role: 'user', content: TASK }] } : undefined) } as never;
        expect(await isOwnTaskCopy(queued, 'queue_t1', TASK)).toBe(true);
    });

    it('explains when the project chat is on another machine', async () => {
        const { sendMessage, deliver } = makeTools({ workspaceId: 'sandbox-sb', projectThread: projectThread(undefined) });
        expect(await sendMessage.handler!({ thread: 'project', content: 'Hi' }, invocation)).toMatchObject({
            error: expect.stringContaining('another machine'), dispatchState: 'not-started',
        });
        expect(deliver).not.toHaveBeenCalled();
    });

    describe('a thread hosted here for another server\'s project', () => {
        it('queues a project chat message for that server', async () => {
            const toOrigin = vi.fn(async () => undefined);
            const { sendMessage, deliver } = makeTools({ workspaceId: 'sandbox-sb', projectThread: { projectChat: () => undefined, toOrigin } });
            const result = await sendMessage.handler!({ thread: 'project', content: 'Hi', attachments: [PNG_ID] }, invocation);
            expect(toOrigin).toHaveBeenCalledExactlyOnceWith('project', 'Hi');
            expect(result).toMatchObject({ thread: 'project', delivery: 'pending', note: expect.stringContaining('Images are not sent') });
            expect(deliver).not.toHaveBeenCalled();
        });

        it('sends to a thread on another server through it, and to a chat here directly', async () => {
            const toOrigin = vi.fn(async () => undefined);
            const { sendMessage, deliver, store } = makeTools({ workspaceId: 'sandbox-sb', projectThread: { projectChat: () => undefined, toOrigin } });
            const known = (store.getProcess as ReturnType<typeof vi.fn>).getMockImplementation()!;
            (store.getProcess as ReturnType<typeof vi.fn>).mockImplementation(async (id: string) => id.endsWith('far') ? undefined : known(id));
            expect(await sendMessage.handler!({ thread: 'queue_far', content: 'My API changed.' }, invocation)).toMatchObject({ thread: 'queue_far', delivery: 'pending' });
            expect(toOrigin).toHaveBeenCalledExactlyOnceWith('queue_far', 'My API changed.');
            await sendMessage.handler!({ thread: 'queue_near', content: 'Hello' }, invocation);
            expect(deliver).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ processId: 'queue_near' }));
        });

        it('reports a message it could not queue', async () => {
            const toOrigin = vi.fn(async () => { throw new Error('disk full'); });
            const { sendMessage } = makeTools({ workspaceId: 'sandbox-sb', projectThread: { projectChat: () => undefined, toOrigin } });
            expect(await sendMessage.handler!({ thread: 'project', content: 'Hi' }, invocation)).toMatchObject({ error: 'Not sent: disk full', dispatchState: 'not-started' });
        });
    });

    it('still messages another thread by chat id', async () => {
        const { sendMessage, deliver } = makeTools({ workspaceId: 'group-p', projectThread: projectThread('queue_orch') });
        await sendMessage.handler!({ thread: 'queue_other', content: 'My API changed.' }, invocation);
        expect(deliver).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ processId: 'queue_other', content: 'My API changed.' }));
    });

    describe('reaching sibling threads on any server, as the project chat does', () => {
        const homeThread = { projectChat: () => 'queue_orch', projectId: 'group-p' };
        const remoteSibling = { ...thread, id: 'rc2', serverId: 'arm', serverLabel: 'ubuntu-arm', workspaceId: 'sandbox-arm', title: 'Port models', state: 'started', processId: 'queue_arm' };
        const localSibling = { ...thread, id: 'rc3', serverId: 'local', workspaceId: 'sandbox-mac', title: 'Port git', state: 'started', processId: 'queue_mac' };
        const preparing = { ...thread, id: 'rc4', title: 'Docs' };

        /** A thread in this server's own sandbox; only `queue_mac` (and the caller) are chats here. */
        function siblingTools(projectThread: { projectChat(): string | undefined; projectId?: string } = homeThread) {
            const postRemoteChat = vi.fn().mockResolvedValue({ processId: 'queue_arm', serverIdentity: 'arm-identity', turnIndex: 4, delivery: 'steered' });
            const remoteThread = vi.fn((projectId: string, target: { processId: string }) =>
                projectId === 'group-p' && target.processId === 'queue_arm' ? { serverId: 'arm', workspaceId: 'sandbox-arm', processId: 'queue_arm' } : undefined);
            const list = vi.fn().mockResolvedValue([remoteSibling, localSibling, preparing]);
            const tools = makeTools({ workspaceId: 'sandbox-own', projectThread, runtime: {
                projectThreads: { start: vi.fn(), list, remoteThread },
                workspaceDirectory: { list: vi.fn(), listRemoteChats: vi.fn(), startRemoteChat: vi.fn(), postRemoteChat },
            } });
            vi.mocked(tools.store.getProcess).mockImplementation(async id => id === PARENT
                ? { id, metadata: { workspaceId: 'sandbox-own', provider: 'copilot' }, conversationTurns: [{ role: 'user', content: 'see this', images: [PNG] }] } as never
                : id === 'queue_mac' ? { id, metadata: { workspaceId: 'sandbox-mac', provider: 'copilot' } } as never : undefined);
            return { ...tools, postRemoteChat, remoteThread, list };
        }

        it('sends to a thread on another server by its chat id, over that server like the project chat', async () => {
            const { sendMessage, deliver, postRemoteChat, remoteThread } = siblingTools();
            expect(await sendMessage.handler!({ thread: 'queue_arm', content: 'My API changed.' }, invocation)).toMatchObject({
                thread: 'queue_arm', delivery: 'steered', openLink: '#chat-references/arm-identity/sandbox-arm/queue_arm',
            });
            expect(remoteThread).toHaveBeenCalledWith('group-p', { processId: 'queue_arm' });
            expect(postRemoteChat).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
                serverId: 'arm', workspaceId: 'sandbox-arm', processId: 'queue_arm', content: 'My API changed.', deliveryMode: 'steer',
            }));
            expect(postRemoteChat.mock.calls[0][0]).not.toHaveProperty('mode');
            expect(deliver).not.toHaveBeenCalled();
        });

        it('sends by thread id to a thread on another server or this one', async () => {
            const { sendMessage, deliver, postRemoteChat } = siblingTools();
            expect(await sendMessage.handler!({ thread: 'rc2', content: 'Rebase on mine.' }, invocation)).toMatchObject({ thread: 'queue_arm', threadId: 'rc2' });
            expect(postRemoteChat).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ serverId: 'arm', workspaceId: 'sandbox-arm', processId: 'queue_arm' }));
            expect(await sendMessage.handler!({ thread: 'rc3', content: 'Rebase on mine.' }, invocation)).toMatchObject({ thread: 'queue_mac', threadId: 'rc3' });
            expect(deliver).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ processId: 'queue_mac', deliveryMode: 'steer' }));
            expect(await sendMessage.handler!({ thread: 'rc4', content: 'x' }, invocation)).toMatchObject({
                error: expect.stringContaining('has not started its chat'), dispatchState: 'not-started',
            });
        });

        it('still sends to a thread on this server by its chat id', async () => {
            const { sendMessage, deliver, postRemoteChat } = siblingTools();
            await sendMessage.handler!({ thread: 'queue_mac', content: 'Done with git.' }, invocation);
            expect(deliver).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ processId: 'queue_mac', content: 'Done with git.' }));
            expect(postRemoteChat).not.toHaveBeenCalled();
        });

        it('lists the project\'s threads when the target is unknown, and sends nothing', async () => {
            const { sendMessage, deliver, postRemoteChat } = siblingTools();
            const result = await sendMessage.handler!({ thread: 'queue_gone', content: 'Hi' }, invocation) as { error: string };
            expect(result).toMatchObject({ dispatchState: 'not-started' });
            expect(result.error).toContain('No thread \'queue_gone\' in this project; nothing was sent.');
            expect(result.error).toContain('`thread: "project"`');
            expect(result.error).toContain('- "Port models": thread "queue_arm" or "rc2" on ubuntu-arm');
            expect(result.error).toContain('- "Port git": thread "queue_mac" or "rc3" on this server');
            expect(result.error).toContain('- "Docs": "rc4" (not started yet: preparing) on devbox');
            expect(result.error).not.toContain('Conversation');
            expect(deliver).not.toHaveBeenCalled();
            expect(postRemoteChat).not.toHaveBeenCalled();
        });

        it('keeps the error when the thread list cannot be read', async () => {
            const { sendMessage, list } = siblingTools();
            list.mockRejectedValue(new Error('offline'));
            expect(await sendMessage.handler!({ thread: 'queue_gone', content: 'Hi' }, invocation)).toMatchObject({
                error: expect.stringMatching(/^No thread 'queue_gone' in this project; nothing was sent\. .*chat id or thread id\.$/), dispatchState: 'not-started',
            });
        });

        it('a thread hosted for another server\'s project reaches only chats on its server', async () => {
            const { sendMessage, deliver, postRemoteChat, remoteThread } = siblingTools({ projectChat: () => undefined });
            expect(await sendMessage.handler!({ thread: 'queue_arm', content: 'Hi' }, invocation)).toMatchObject({
                error: expect.stringContaining('reaches only chats on this server'), dispatchState: 'not-started',
            });
            expect(await sendMessage.handler!({ thread: 'rc2', content: 'Hi' }, invocation)).toMatchObject({ dispatchState: 'not-started' });
            expect(remoteThread).not.toHaveBeenCalled();
            expect(postRemoteChat).not.toHaveBeenCalled();
            await sendMessage.handler!({ thread: 'queue_mac', content: 'Same server.' }, invocation);
            expect(deliver).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ processId: 'queue_mac' }));
        });

        it('still never starts a thread', async () => {
            const { sendMessage, deliver, postRemoteChat } = siblingTools();
            expect(await sendMessage.handler!({ content: 'Start one' }, invocation)).toMatchObject({ error: expect.stringContaining('Threads do not start threads') });
            expect(deliver).not.toHaveBeenCalled();
            expect(postRemoteChat).not.toHaveBeenCalled();
        });
    });

    it('offers a thread-only schema that requires a target', () => {
        const { sendMessage } = makeTools({ projectThread: projectThread('queue_orch') });
        const schema = sendMessage.parameters as { properties: Record<string, unknown>; required: string[] };
        expect(Object.keys(schema.properties).sort()).toEqual(['attachments', 'content', 'thread']);
        expect(schema.required).toEqual(['thread', 'content']);
        expect(sendMessage.description).toContain('cannot start threads');
    });
});
