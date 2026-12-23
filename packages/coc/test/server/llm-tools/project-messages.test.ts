/**
 * Projects messaging each other: `list_projects`, `send_message` `project`
 * (tracked locally and remotely), the reply's "Result from" payload,
 * `project_threads` `project`, and the refusal that keeps other projects'
 * chats out of reach otherwise.
 */

import { describe, it, expect, vi } from 'vitest';
import type { CreateTaskInput, ProcessStore } from '@plusplusoneplusplus/forge';
import { parseThreadResultPayload, THREAD_RESULT_PREFIX } from '@plusplusoneplusplus/coc-shared/coc';
import { createSendMessageTools } from '../../../src/server/llm-tools/send-message-tool';
import { createListProjectsTool, type ProjectMessagesCapability } from '../../../src/server/llm-tools/project-messages';
import { createProjectThreadsTool } from '../../../src/server/llm-tools/project-threads-tool';
import { projectReplyPrompt } from '../../../src/server/delegation/delegated-job-reviews';
import type { WorkspaceDirectory } from '../../../src/server/servers/workspace-directory';

const invocation = { sessionId: 's', toolCallId: 'c', toolName: 'send_message', arguments: {} } as never;
const ME = 'group-alpha';
const ORCH = 'queue_alpha-orch';

const directory = (extra: Partial<WorkspaceDirectory> = {}): WorkspaceDirectory => ({
    list: vi.fn().mockResolvedValue({
        entries: [
            { id: ME, name: 'Alpha', type: 'group', server: 'local', serverKind: 'local', online: true, members: [{ id: 'r1', name: 'web' }] },
            { id: 'group-beta', name: 'Beta', type: 'group', server: 'local', serverKind: 'local', online: true, members: [] },
            { id: 'group-empty', name: 'Empty', type: 'group', server: 'local', serverKind: 'local', online: true },
            { id: 'r1', name: 'web', type: 'repo', server: 'local', serverKind: 'local', online: true },
            { id: 'remote:vm:group-gamma', name: 'Gamma', type: 'group', server: 'vm', serverKind: 'url', online: true, orchestratorProcessId: 'queue_gamma-orch' },
        ],
        servers: [],
    }),
    listRemoteChats: vi.fn(),
    startRemoteChat: vi.fn(),
    ...extra,
});

function capability(): ProjectMessagesCapability & { register: ReturnType<typeof vi.fn>; abandon: ReturnType<typeof vi.fn> } {
    return {
        orchestrator: vi.fn(async (id: string) => ({ [ME]: ORCH, 'group-beta': 'queue_beta-orch' } as Record<string, string>)[id]),
        register: vi.fn(),
        abandon: vi.fn(),
    };
}

/** Chats: the caller (in Alpha), Beta's orchestrator, a Beta thread the caller started. */
const processes: Record<string, object> = {
    [ORCH]: { id: ORCH, title: 'Alpha chat', metadata: { workspaceId: ME, provider: 'copilot' } },
    'queue_beta-orch': { id: 'queue_beta-orch', metadata: { workspaceId: 'group-beta', provider: 'copilot' } },
    'queue_beta-child': { id: 'queue_beta-child', parentProcessId: ORCH, metadata: { workspaceId: 'group-beta', provider: 'copilot' } },
    'queue_alpha-thread': { id: 'queue_alpha-thread', metadata: { workspaceId: ME, provider: 'copilot' } },
    'queue_repo-chat': { id: 'queue_repo-chat', metadata: { workspaceId: 'r1', provider: 'copilot' } },
};

function makeTools(opts: { workspaceId?: string; dir?: WorkspaceDirectory; cap?: ProjectMessagesCapability; deliver?: ReturnType<typeof vi.fn> } = {}) {
    const workspaceId = opts.workspaceId ?? ME;
    const store = {
        getWorkspaces: vi.fn().mockResolvedValue([ME, 'group-beta', 'r1'].map(id => ({ id, name: id, rootPath: `/w/${id}` }))),
        getProcess: vi.fn(async (id: string) => processes[id] as never),
    } as Partial<ProcessStore> as ProcessStore;
    const enqueueChat = vi.fn(async (_input: CreateTaskInput) => 'task-1');
    const deliver = opts.deliver ?? vi.fn().mockResolvedValue({ turnIndex: 2, delivery: 'queued' });
    const cancelConversation = vi.fn().mockResolvedValue({ processId: 'x', cancelled: true, status: 'cancelled' });
    const tools = createSendMessageTools({
        store, workspaceId, enqueueChat, sendMessage: deliver, parentProcessId: ORCH,
        runtime: {
            serverIdentity: 'here', isAutoProviderRoutingAvailable: () => true, cancelConversation,
            workspaceDirectory: opts.dir ?? directory(), projectMessages: opts.cap ?? capability(),
        },
    });
    return { ...tools, deliver, enqueueChat, cancelConversation, store };
}

describe('list_projects', () => {
    it('lists local and remote projects with their project chats and marks the current one', async () => {
        const tool = createListProjectsTool({ directory: directory(), projects: capability(), workspaceId: ME });
        const result = await tool.handler!({}, invocation) as any;
        expect(result.projects).toEqual([
            { id: ME, name: 'Alpha', server: 'local', online: true, orchestrator: ORCH, repos: ['web'], current: true },
            { id: 'group-beta', name: 'Beta', server: 'local', online: true, orchestrator: 'queue_beta-orch', repos: [] },
            { id: 'group-empty', name: 'Empty', server: 'local', online: true, repos: [] },
            { id: 'remote:vm:group-gamma', name: 'Gamma', server: 'vm', online: true, orchestrator: 'queue_gamma-orch', repos: [] },
        ]);
    });
});

describe('send_message project', () => {
    it('registers a tracked request, then queues the message on the other project chat', async () => {
        const cap = capability();
        const { sendMessage, deliver } = makeTools({ cap });
        const result = await sendMessage.handler!({ project: 'Beta', content: 'Is the API frozen?' }, invocation) as any;

        expect(cap.register).toHaveBeenCalledTimes(1);
        const job = cap.register.mock.calls[0][0];
        expect(job).toMatchObject({
            kind: 'project-message', title: 'Beta',
            parent: { workspaceId: ME, processId: ORCH },
            child: { workspaceId: 'group-beta', processId: 'queue_beta-orch', requestId: job.id },
        });
        expect(cap.register.mock.invocationCallOrder[0]).toBeLessThan(deliver.mock.invocationCallOrder[0]);
        expect(deliver).toHaveBeenCalledWith(expect.objectContaining({
            processId: 'queue_beta-orch', deliveryMode: 'enqueue', relayRequestId: job.id, parentProcessId: ORCH,
            content: expect.stringContaining('Message from project "Alpha"'),
        }));
        expect(deliver.mock.calls[0][0].content).toContain('Is the API frozen?');
        expect(result).toMatchObject({ project: 'Beta', thread: 'queue_beta-orch', delivery: 'queued', resultDelivery: { status: 'tracked', jobId: job.id } });
    });

    it('marks the request undelivered when delivery fails', async () => {
        const cap = capability();
        const deliver = vi.fn().mockRejectedValue(new Error('chat is archived'));
        const { sendMessage } = makeTools({ cap, deliver });
        const result = await sendMessage.handler!({ project: 'group-beta', content: 'hi' }, invocation) as any;
        expect(result.error).toContain('chat is archived');
        expect(cap.abandon).toHaveBeenCalledWith(ME, cap.register.mock.calls[0][0].id, 'chat is archived');
    });

    it('asks a remote project chat to return its reply to the sending chat', async () => {
        const postRemoteChat = vi.fn().mockResolvedValue({ serverIdentity: 'vm-id', processId: 'queue_gamma-orch', turnIndex: -1,
            resultDelivery: { status: 'tracked', jobId: 'remote:abc', remote: { serverIdentity: 'vm-id', requestId: 'abc' } } });
        const cap = capability();
        const { sendMessage, deliver } = makeTools({ cap, dir: directory({ postRemoteChat }) });
        const result = await sendMessage.handler!({ project: 'Gamma@vm', content: 'ping' }, invocation) as any;
        const sent = postRemoteChat.mock.calls[0][0];
        expect(sent).toMatchObject({ serverId: 'vm', workspaceId: 'group-gamma', processId: 'queue_gamma-orch', deliveryMode: 'enqueue',
            resultOrigin: { parent: { workspaceId: ME, processId: expect.any(String) }, title: 'Gamma', purpose: 'project-message' } });
        expect(sent.content).toContain('ping');
        expect(sent.content).toContain('sent back automatically');
        expect(sent.resultOrigin.requestId).toMatch(/^[0-9a-f-]{36}$/);
        expect(cap.register).not.toHaveBeenCalled();
        expect(deliver).not.toHaveBeenCalled();
        expect(result).toMatchObject({ project: 'Gamma', thread: 'queue_gamma-orch', resultDelivery: { status: 'tracked', jobId: 'remote:abc' } });
    });

    it('reports a remote project that cannot return replies as delivered untracked', async () => {
        const postRemoteChat = vi.fn().mockResolvedValue({ serverIdentity: 'vm-id', processId: 'queue_gamma-orch', turnIndex: -1, delivery: 'queued',
            resultDelivery: { status: 'unavailable', code: 'unsupported', reason: 'Destination does not support sender-polling remote result return; upgrade the destination server.' } });
        const { sendMessage } = makeTools({ dir: directory({ postRemoteChat }) });
        const result = await sendMessage.handler!({ project: 'Gamma@vm', content: 'ping' }, invocation) as any;
        expect(result).toMatchObject({ resultDelivery: { status: 'unavailable', reason: expect.stringContaining('upgrade the destination') } });
    });

    it('refuses its own project, a project without a chat, unknown projects and extra fields', async () => {
        const { sendMessage, deliver } = makeTools();
        expect((await sendMessage.handler!({ project: ME, content: 'x' }, invocation) as any).error).toContain('your own project');
        expect((await sendMessage.handler!({ project: 'Empty', content: 'x' }, invocation) as any).error).toContain('no project chat');
        expect((await sendMessage.handler!({ project: 'Nope', content: 'x' }, invocation) as any).error).toContain('list_projects');
        expect((await sendMessage.handler!({ project: 'Beta', thread: 'queue_x', content: 'x' }, invocation) as any).error).toContain('omit thread');
        expect((await sendMessage.handler!({ project: 'Beta', workspaceId: 'r1', content: 'x' }, invocation) as any).error).toContain('takes only content');
        expect(deliver).not.toHaveBeenCalled();
    });
});

describe('cross-project scoping', () => {
    it('refuses follow-ups and cancels into another project outside `project`', async () => {
        const { sendMessage, cancelThread, deliver, cancelConversation } = makeTools();
        expect((await sendMessage.handler!({ thread: 'queue_beta-orch', content: 'x' }, invocation) as any).error).toContain('another project');
        expect((await cancelThread.handler!({ thread: 'queue_beta-orch' }, invocation) as any).error).toContain('another project');
        expect(deliver).not.toHaveBeenCalled();
        expect(cancelConversation).not.toHaveBeenCalled();
    });

    it('still reaches its own project, plain repo chats and chats it started', async () => {
        const { sendMessage, deliver } = makeTools();
        for (const thread of ['queue_alpha-thread', 'queue_repo-chat', 'queue_beta-child']) {
            expect(await sendMessage.handler!({ thread, content: 'x' }, invocation)).not.toHaveProperty('error');
        }
        expect(deliver).toHaveBeenCalledTimes(3);
    });

    it('leaves chats outside a project unrestricted', async () => {
        const { sendMessage, deliver } = makeTools({ workspaceId: 'r1' });
        expect(await sendMessage.handler!({ thread: 'queue_beta-orch', content: 'x' }, invocation)).not.toHaveProperty('error');
        expect(deliver).toHaveBeenCalledTimes(1);
    });

    it('refuses starting a chat in another project folder', async () => {
        const { sendMessage, enqueueChat } = makeTools();
        const result = await sendMessage.handler!({ content: 'x', workspaceId: 'group-beta' }, invocation) as any;
        expect(result.error).toContain('another project');
        expect(enqueueChat).not.toHaveBeenCalled();
    });

    it('allows a chat to answer its own parent in another project', async () => {
        processes[ORCH] = { ...processes[ORCH], parentProcessId: 'queue_beta-orch' };
        try {
            const { sendMessage, deliver } = makeTools();
            expect(await sendMessage.handler!({ thread: 'queue_beta-orch', content: 'Done' }, invocation)).toMatchObject({ thread: 'queue_beta-orch' });
            expect(deliver).toHaveBeenCalledOnce();
        } finally {
            delete (processes[ORCH] as { parentProcessId?: string }).parentProcessId;
        }
    });
});

describe('project reply', () => {
    it('comes back in the thread-result shape the dashboard shows as "Result from"', () => {
        const content = projectReplyPrompt({
            id: 'project-message-1', kind: 'project-message', title: 'Beta', createdAt: '2026-12-15T00:00:00.000Z',
            parent: { workspaceId: ME, processId: ORCH },
            child: { workspaceId: 'group-beta', processId: 'queue_beta-orch', requestId: 'project-message-1' },
            terminal: { result: { terminalEventId: 't', outcome: 'completed', summary: 'Yes, frozen until Friday.', links: [] }, delivery: { state: 'pending' } },
        }, 'here');
        expect(content).toContain(THREAD_RESULT_PREFIX);
        expect(parseThreadResultPayload(content)).toMatchObject({
            title: 'Beta', outcome: 'completed', summary: 'Yes, frozen until Friday.',
            thread: { serverIdentity: 'here', workspaceId: 'group-beta', processId: 'queue_beta-orch', threadId: 'project-message-1' },
        });
    });
});

describe('project_threads project', () => {
    const store = {
        getProcessSummaries: vi.fn(async ({ workspaceId }: { workspaceId: string }) => ({
            entries: workspaceId === 'group-beta'
                ? [{ id: 'queue_beta-orch', status: 'running' }, { id: 'queue_b1', promptPreview: 'Beta work', status: 'running' }]
                : [{ id: 'queue_a1', promptPreview: 'Alpha work', status: 'running' }],
            total: 1,
        })),
    } as unknown as ProcessStore;
    const tool = createProjectThreadsTool({
        projectId: ME, orchestratorProcessId: ORCH, store,
        threads: { list: vi.fn().mockResolvedValue([]) },
        otherProject: async id => id === 'group-beta' ? { orchestratorProcessId: 'queue_beta-orch' } : undefined,
    });

    it('lists another local project read-only, without its project chat', async () => {
        const result = await tool.handler!({ project: 'group-beta' }, invocation) as any;
        expect(result.threads.map((row: any) => row.title)).toEqual(['Beta work']);
    });

    it('refuses projects it cannot read', async () => {
        expect((await tool.handler!({ project: 'remote:vm:group-gamma' }, invocation) as any).error).toContain('not a project on this server');
    });
});
