/**
 * Unit tests for `send_message` / `cancel_thread`: argument mapping onto the
 * create/post/cancel engine, the `thread` result field, the sandbox branch
 * (`repos` / `server`), and the validation that keeps them apart.
 */

import { describe, it, expect, vi } from 'vitest';
import type { CreateTaskInput, ProcessStore } from '@plusplusoneplusplus/forge';
import { createSendMessageTools } from '../../../src/server/llm-tools/send-message-tool';
import type { SendToConversationRuntimeOptions } from '../../../src/server/llm-tools/send-to-conversation-tool';
import { chatImageId } from '../../../src/server/processes/chat-image-ids';

const invocation = { sessionId: 's', toolCallId: 'c', toolName: 'send_message', arguments: {} } as never;
const PARENT = 'queue_parent';
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==';
const PNG_ID = chatImageId(PNG);

function makeTools(opts: { workspaceId?: string; orchestrator?: boolean; runtime?: SendToConversationRuntimeOptions } = {}) {
    const workspaceId = opts.workspaceId ?? 'ws-1';
    const store = {
        getWorkspaces: vi.fn().mockResolvedValue([{ id: workspaceId, name: workspaceId, rootPath: `/repo/${workspaceId}` }]),
        getProcess: vi.fn(async (id: string) => ({ id, metadata: { workspaceId, provider: 'copilot', ...(id === PARENT && opts.orchestrator ? { orchestrator: true } : {}) },
            // The invoking chat holds one user-attached image.
            ...(id === PARENT ? { conversationTurns: [{ role: 'user', content: 'see this', images: [PNG] }] } : {}) }) as never),
    } as Partial<ProcessStore> as ProcessStore;
    const enqueueChat = vi.fn(async (_input: CreateTaskInput) => 'task-1');
    const deliver = vi.fn().mockResolvedValue({ turnIndex: 3 });
    const tools = createSendMessageTools({
        store, workspaceId, enqueueChat, sendMessage: deliver, parentProcessId: PARENT,
        runtime: { serverIdentity: 'local-installation', isAutoProviderRoutingAvailable: () => true, ...opts.runtime },
    });
    return { ...tools, enqueueChat, deliver };
}

const thread = { id: 'rc1', projectId: 'group-p', serverId: 'devbox', sandboxId: 'sb', workspaceId: 'sandbox-sb', title: 'Fix it', state: 'preparing', createdAt: '', updatedAt: '' };

describe('send_message', () => {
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
