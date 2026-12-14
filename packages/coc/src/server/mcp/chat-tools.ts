/**
 * CoC chat tools served to outside MCP clients by the local `/mcp` endpoint.
 *
 * Every tool speaks of one thing, a **chat**, identified by a single `chatId`
 * (the conversation process id). Queue tasks are an internal detail: a chat
 * started here is a queued chat task whose process id is `queue_<taskId>`, and
 * the tools map between the two. Each tool is a thin proxy over CoC's own REST
 * API through `CocClient`, the same path `coc queue` uses.
 *
 * Remote CoC servers registered in this server's Servers view are exposed one
 * level deep: their workspaces and chats carry ids of the form
 * `remote:<serverId>:<id>` (the clone key the dashboard already uses), and a
 * tool given such an id runs the same REST call against that server, then
 * qualifies every id it returns the same way. A remote's own remotes are never
 * listed, since its `/api/workspaces` only returns its own registry.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { defaultFollowUpDelivery } from '../processes/follow-up-delivery';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { Code, ConnectError } from '@connectrpc/connect';
import { ChatService, ChatState as RpcChatState, createChatReadsFacade, createCocClient, createCocTransport, createQueueFacade, type QueueFacade } from '@plusplusoneplusplus/coc-api';
import { CocApiError, type CreateSandboxRequest, type RemoteProjectChat, type SandboxInfo, type StartRemoteProjectChatRequest } from '@plusplusoneplusplus/coc-client';
import type {
    AIProcess,
    EnqueueTaskRequest,
    EnqueueTaskResponse,
    ProcessMessageRequest,
    ProcessMessageResponse,
    WorkspacesResponse,
} from '@plusplusoneplusplus/coc-client';
import { QUEUE_PROCESS_PREFIX, toQueueProcessId } from '@plusplusoneplusplus/forge';
import { z } from 'zod';
import { buildQueueSubmitRequest, formatQueueCliError } from '../../commands/queue';
import { buildRemoteCloneKey, parseRemoteCloneKey } from '../servers/workspace-directory';
import { LIST_REMOTE_SERVERS_DESCRIPTION, type ServerListRow } from '../servers/server-list';

/** The slice of `CocClient` the chat tools use. */
export interface ChatToolsClient {
    workspaces: {
        list(): Promise<WorkspacesResponse>;
    };
    queue: {
        enqueue(request: EnqueueTaskRequest): Promise<EnqueueTaskResponse>;
    };
    /** Queue task reads and cancel; defaults to ChatService on the client's server. */
    queueRpc?: Pick<QueueFacade, 'getTask' | 'cancel'>;
    processes: {
        sendMessage(processId: string, request: ProcessMessageRequest): Promise<ProcessMessageResponse>;
    };
    /** Chat reads; defaults to ChatService (GetChat/ListChats/ListMessages/SearchChats) on the client's server. */
    chatReads?: ChatToolsReads;
    /** Stop a chat's running work; defaults to ChatService.StopChat on the client's server. */
    stopChat?(chatId: string): Promise<{ state: string }>;
    /** REST base of the server, for its Connect services at `/rpc`. */
    options?: { baseUrl?: string; fetch?: typeof fetch; defaultHeaders?: ConstructorParameters<typeof Headers>[0] };
}

/** The chat read calls the tools make (the old `/api/processes` read shapes, over ChatService). */
export type ChatToolsReads = Pick<ReturnType<typeof createChatReadsFacade>, 'list' | 'get' | 'listTurns' | 'search'>;

/** ChatService on the server behind `client`, with the client's headers. */
function chatRpcOf(client: ChatToolsClient) {
    const { baseUrl, fetch: fetchImpl = globalThis.fetch, defaultHeaders } = client.options ?? {};
    return createCocClient(ChatService, createCocTransport({
        baseUrl,
        fetch: ((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
            const headers = new Headers(defaultHeaders);
            new Headers(init?.headers).forEach((value, key) => headers.set(key, value));
            return fetchImpl(input, { ...init, headers });
        }) as typeof fetch,
    }));
}

/** Queue task reads and cancel for `client`'s server. */
function queueOf(client: ChatToolsClient): Pick<QueueFacade, 'getTask' | 'cancel'> {
    return client.queueRpc ?? createQueueFacade(chatRpcOf(client));
}

function readsOf(client: ChatToolsClient): ChatToolsReads {
    return client.chatReads ?? createChatReadsFacade(chatRpcOf(client));
}

/** ChatService.StopChat on the server behind `client`. */
async function stopChat(client: ChatToolsClient, chatId: string): Promise<string> {
    if (client.stopChat) {return (await client.stopChat(chatId)).state;}
    const { chat } = await chatRpcOf(client).stopChat({ id: chatId });
    return chat ? RpcChatState[chat.state].toLowerCase() : 'idle';
}

/** A remote CoC server the tools can reach, one level deep. */
export interface ChatToolsRemote {
    /** Registry id; the `<serverId>` part of remote ids. */
    id: string;
    /** Display name (the server's label). */
    name: string;
    /** Client for the server's REST API; absent while it has no reachable endpoint. */
    client?: ChatToolsClient;
}

export interface ChatToolsOptions {
    /** Poll interval while `get_chat` waits for a chat to go idle. */
    pollIntervalMs?: number;
    /** Registered remote CoC servers, read on every call. */
    getRemotes?: () => ChatToolsRemote[];
    /** Per-server timeout for `list_workspaces` on remotes. */
    remoteListTimeoutMs?: number;
    /** This machine and the registered remotes with sandbox capacity; absent → no `list_remote_servers`. */
    listServers?: () => Promise<ServerListRow[]>;
    /** Start a sandbox thread on this server; absent → no `send_message`. */
    startSandboxThread?: (request: CreateSandboxRequest) => Promise<SandboxInfo>;
    /** Start a sandbox thread for one of this server's projects; resolves undefined when the project runs in its folder. */
    startProjectThread?: (request: StartProjectThreadRequest) => Promise<RemoteProjectChat | undefined>;
}

export type StartProjectThreadRequest = StartRemoteProjectChatRequest & { projectId: string };

/** Server name reported for this CoC server's own workspaces. */
export const LOCAL_SERVER = 'local';
export const DEFAULT_REMOTE_LIST_TIMEOUT_MS = 5000;

export const MAX_WAIT_SECONDS = 120;
const DEFAULT_POLL_INTERVAL_MS = 1000;
const ACTIVE_STATUSES = new Set(['queued', 'running', 'cancelling']);
const CHAT_STATUSES = ['queued', 'running', 'completed', 'failed', 'cancelled'] as const;

const chatTuning = {
    mode: z.enum(['ask', 'autopilot']).optional().describe('ask answers only; autopilot (default) may edit files and run commands.'),
    provider: z.enum(['copilot', 'codex', 'claude', 'opencode', 'freehand']).optional().describe('Agent provider. Defaults to the workspace default.'),
    model: z.string().optional().describe('Explicit model id.'),
    effortTier: z.enum(['low', 'medium', 'high']).optional(),
    reasoningEffort: z.enum(['low', 'medium', 'high', 'xhigh']).optional(),
    priority: z.enum(['low', 'normal', 'high']).optional(),
};

/** Build an MCP server exposing the CoC chat tools over `client`. */
export function createChatToolsServer(client: ChatToolsClient, options: ChatToolsOptions = {}): McpServer {
    const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    const remoteListTimeoutMs = options.remoteListTimeoutMs ?? DEFAULT_REMOTE_LIST_TIMEOUT_MS;
    const getRemotes = options.getRemotes ?? (() => []);
    const route = (id: string): Target => resolveTarget(client, getRemotes, id);
    const server = new McpServer({ name: 'coc', version: '1.0.0' });

    server.registerTool('list_workspaces', {
        title: 'List workspaces',
        description: 'List the workspaces registered in CoC, plus the workspaces of the remote CoC servers it connects to '
            + '(ids starting with remote:). Every chat runs in one workspace. `servers` reports which remote servers answered.',
        annotations: { readOnlyHint: true },
    }, () => run(async () => {
        const remotes = getRemotes();
        const [local, ...remoteResults] = await Promise.all([
            client.workspaces.list(),
            ...remotes.map(remote => listRemoteWorkspaces(remote, remoteListTimeoutMs)),
        ]);
        const workspaces: Record<string, unknown>[] = local.workspaces.map(w => ({ id: w.id, name: w.name, rootPath: w.rootPath, server: LOCAL_SERVER }));
        const servers: Record<string, unknown>[] = [{ server: LOCAL_SERVER, online: true }];
        remoteResults.forEach((result, i) => {
            workspaces.push(...result.workspaces);
            servers.push({ server: remotes[i].name, serverId: remotes[i].id, online: result.online });
        });
        return { workspaces, servers };
    }));

    const listServers = options.listServers;
    if (listServers) {
        server.registerTool('list_remote_servers', {
            title: 'List remote servers',
            description: LIST_REMOTE_SERVERS_DESCRIPTION,
            annotations: { readOnlyHint: true },
        }, () => run(async () => ({ servers: await listServers() })));
    }

    const startSandboxThread = options.startSandboxThread;
    const startProjectThread = options.startProjectThread;
    server.registerTool('send_message', {
        title: 'Send message',
        description: 'Start a thread or continue one. With `thread`, posts a follow-up (`delivery`: steer, the default, joins the running turn; queue runs after it. '
            + 'Changing mode, model or reasoningEffort queues unless you pass steer; providers that cannot steer queue). '
            + 'Without it, starts a new thread: in `workspaceId` (in place, local or remote), in a fresh sandbox of `project` (its repos, or `repos`; '
            + 'on `server` or the project\'s "Run chats on"), or, with `repos` alone, in a fresh sandbox on this server. '
            + 'New threads return right away; use get_chat with waitSeconds to wait for the reply. A sandbox start retried with the same `requestId` within 24 hours returns the same thread.',
        inputSchema: {
            content: z.string().min(1).describe('The message.'),
            thread: z.string().optional().describe('Chat id to continue (local, or remote:<serverId>:<id>). Omit to start a new thread.'),
            delivery: z.enum(['queue', 'steer']).optional().describe('Follow-ups only. Default steer.'),
            workspaceId: z.string().optional().describe('New thread in place: workspace id from list_workspaces, local or remote.'),
            project: z.string().optional().describe('New sandbox thread for this project (its id on this server).'),
            server: z.string().optional().describe('With project: `local` or a server id from list_remote_servers.'),
            repos: z.array(z.object({
                url: z.string().min(1),
                baseRef: z.string().optional(),
                readOnly: z.boolean().optional(),
                setupCommand: z.string().optional().describe('Run in the worktree once it is checked out, e.g. npm ci.'),
            })).min(1).optional().describe('New sandbox thread: repos to check out, GitHub or Azure DevOps URLs; never local paths.'),
            title: z.string().optional().describe('Short label for a new thread.'),
            requestId: z.string().optional().describe('Retry key for a sandbox start.'),
            origin: z.object({
                server: z.string().min(1),
                project: z.string().optional(),
                instructions: z.string().optional(),
            }).optional().describe('Sandbox start for another CoC server: the server and project that asked.'),
            attachments: z.array(z.record(z.string(), z.unknown())).optional().describe('Sandbox start: task attachments for uploads the content names.'),
            ...chatTuning,
        },
        annotations: { readOnlyHint: false, destructiveHint: false },
    }, args => run(async () => {
        const newOnly = ['workspaceId', 'project', 'server', 'repos', 'title', 'requestId', 'origin', 'attachments'] as const;
        if (args.thread !== undefined) {
            const extra = newOnly.filter(key => args[key] !== undefined);
            if (extra.length > 0) {throw new Error(`${extra.join(', ')} only apply to a new thread; omit thread.`);}
            const target = route(args.thread);
            const response = await target.client.processes.sendMessage(target.id, {
                content: args.content,
                // `immediate` (not `steer`): older servers only accept immediate/enqueue.
                deliveryMode: (args.delivery ?? defaultFollowUpDelivery({ mode: args.mode, model: args.model, effort: args.reasoningEffort })) === 'steer'
                    ? 'immediate' as const : 'enqueue' as const,
                ...(args.mode ? { mode: args.mode } : {}),
                ...(args.model ? { model: args.model } : {}),
                ...(args.reasoningEffort ? { reasoningEffort: args.reasoningEffort } : {}),
            });
            return { thread: args.thread, delivery: response.delivery ?? 'queued' };
        }
        if (args.delivery !== undefined) {throw new Error('delivery applies to follow-ups only; pass thread or omit delivery.');}
        const places = [args.workspaceId !== undefined, args.project !== undefined, args.repos !== undefined && args.project === undefined].filter(Boolean).length;
        if (places !== 1) {throw new Error('A new thread needs exactly one place: workspaceId, project, or repos.');}
        if (args.server !== undefined && args.project === undefined) {throw new Error('server applies with project only.');}
        const firstChat = {
            content: args.content, mode: args.mode ?? 'autopilot',
            ...(args.provider ? { provider: args.provider } : {}),
            ...(args.model ? { model: args.model } : {}),
            ...(args.effortTier ? { effortTier: args.effortTier } : {}),
            ...(args.reasoningEffort ? { reasoningEffort: args.reasoningEffort } : {}),
        };
        if (args.project !== undefined) {
            if (!startProjectThread) {throw new Error('This server cannot start project threads.');}
            const thread = await startProjectThread({
                projectId: args.project, ...firstChat,
                ...(args.title ? { title: args.title } : {}),
                ...(args.repos ? { repos: args.repos } : {}),
                ...(args.server ? { serverId: args.server } : {}),
            });
            if (!thread) {throw new Error(`Project '${args.project}' runs its chats in its folder; start the thread with its workspaceId instead.`);}
            return { threadId: thread.id, state: thread.state, ...(thread.processId ? { thread: thread.processId } : {}) };
        }
        if (args.repos !== undefined) {
            if (!startSandboxThread) {throw new Error('This server does not host sandboxes.');}
            const sandbox = await startSandboxThread({
                repos: args.repos,
                ...(args.title ? { title: args.title } : {}),
                ...(args.requestId ? { requestId: args.requestId } : {}),
                ...(args.origin ? { origin: args.origin } : {}),
                firstChat: { ...firstChat, ...(args.attachments?.length ? { attachments: args.attachments } : {}) },
            });
            return { sandbox };
        }
        const target = route(args.workspaceId!);
        const request = await buildQueueSubmitRequest(args.content, {
            ...args,
            workspaceId: target.id,
            displayName: args.title,
        }, target.client, process.cwd());
        const { task } = await target.client.queue.enqueue(request);
        return { thread: target.qualify(toQueueProcessId(task.id)), status: task.status ?? 'queued' };
    }));
    server.registerTool('list_chats', {
        title: 'List chats',
        description: 'List recent CoC chats, newest first. Without workspaceId, lists chats on this CoC server only.',
        inputSchema: {
            workspaceId: z.string().optional().describe('Local or remote workspace id from list_workspaces.'),
            status: z.enum(CHAT_STATUSES).optional(),
            limit: z.number().int().min(1).max(100).optional().describe('Default 20.'),
        },
        annotations: { readOnlyHint: true },
    }, args => run(async () => {
        const target = args.workspaceId ? route(args.workspaceId) : localTarget(client);
        const { processes } = await readsOf(target.client).list({
            workspace: args.workspaceId ? target.id : undefined,
            status: args.status,
            limit: args.limit ?? 20,
            exclude: ['conversation', 'toolCalls'],
        });
        return processes.map(proc => toChatSummary(proc as unknown as AIProcess, target));
    }));

    server.registerTool('get_chat', {
        title: 'Get chat',
        description: `Get a chat's status and its latest messages. Set waitSeconds (max ${MAX_WAIT_SECONDS}) to wait until the chat stops working.`,
        inputSchema: {
            chatId: z.string().min(1),
            waitSeconds: z.number().min(0).max(MAX_WAIT_SECONDS).optional(),
            lastMessages: z.number().int().min(1).max(50).optional().describe('How many recent messages to return. Default 2 (the last prompt and reply).'),
        },
        annotations: { readOnlyHint: true },
    }, args => run(async () => {
        const target = route(args.chatId);
        const deadline = Date.now() + (args.waitSeconds ?? 0) * 1000;
        let chat = await readChat(target);
        while (ACTIVE_STATUSES.has(chat.status) && Date.now() < deadline) {
            await sleep(Math.min(pollIntervalMs, Math.max(0, deadline - Date.now())));
            chat = await readChat(target);
        }
        if (!chat.started) {
            return { ...chat.summary, messages: [] };
        }
        const page = await readsOf(target.client).listTurns(target.id, { limit: args.lastMessages ?? 2 });
        const messages = page.turns.map(turn => ({ role: turn.role, content: turn.content }));
        return { ...chat.summary, messages };
    }));

    server.registerTool('search_chats', {
        title: 'Search chats',
        description: 'Full-text search across CoC chat messages. Without workspaceId, searches this CoC server only.',
        inputSchema: {
            query: z.string().min(1),
            workspaceId: z.string().optional().describe('Local or remote workspace id from list_workspaces.'),
            limit: z.number().int().min(1).max(100).optional().describe('Default 20.'),
        },
        annotations: { readOnlyHint: true },
    }, args => run(async () => {
        const target = args.workspaceId ? route(args.workspaceId) : localTarget(client);
        const { results } = await readsOf(target.client).search({
            q: args.query,
            workspace: args.workspaceId ? target.id : undefined,
            limit: args.limit ?? 20,
        });
        return results.map(r => ({
            chatId: target.qualify(r.processId),
            title: r.processTitle || r.promptPreview,
            status: r.processStatus,
            workspaceId: target.qualify(r.workspaceId),
            snippet: r.snippet,
        }));
    }));

    server.registerTool('cancel_thread', {
        title: 'Cancel thread',
        description: 'Stop a thread\'s queued or running work, keeping its history.',
        inputSchema: {
            thread: z.string().min(1).describe('Chat id, local or remote:<serverId>:<id>.'),
            reason: z.string().optional(),
        },
        annotations: { readOnlyHint: false, destructiveHint: true },
    }, args => run(async () => {
        const target = route(args.thread);
        const taskId = queueTaskId(target.id);
        if (taskId) {
            try {
                await queueOf(target.client).cancel(taskId, args.reason ? { reason: args.reason } : undefined);
                return { thread: args.thread, cancelled: true };
            } catch (error) {
                // The first turn's queue task may already be done while a
                // follow-up turn runs; fall through to the conversation.
                if (!(error instanceof CocApiError) && !(error instanceof ConnectError)) {throw error;}
            }
        }
        return { thread: args.thread, cancelled: true, status: await stopChat(target.client, target.id) };
    }));

    return server;
}

/** Where one call runs: the client, the id as that server knows it, and how to qualify ids it returns. */
interface Target {
    client: ChatToolsClient;
    id: string;
    qualify<T extends string | undefined>(id: T): T;
}

function localTarget(client: ChatToolsClient, id = ''): Target {
    return { client, id, qualify: id => id };
}

/** Route a local or `remote:<serverId>:<id>` id to the server that owns it. */
function resolveTarget(client: ChatToolsClient, getRemotes: () => ChatToolsRemote[], id: string): Target {
    const remoteId = parseRemoteCloneKey(id);
    if (!remoteId) {return localTarget(client, id);}
    const remote = getRemotes().find(r => r.id === remoteId.serverId);
    if (!remote) {
        throw new Error(`Remote CoC server '${remoteId.serverId}' is not registered. Call list_workspaces to see available workspaces.`);
    }
    if (!remote.client) {
        throw new Error(`Remote CoC server "${remote.name}" is offline.`);
    }
    const serverId = remote.id;
    return {
        client: remote.client,
        id: remoteId.workspaceId,
        qualify: <T extends string | undefined>(value: T): T => (value ? buildRemoteCloneKey(serverId, value) : value) as T,
    };
}

async function listRemoteWorkspaces(remote: ChatToolsRemote, timeoutMs: number): Promise<{ online: boolean; workspaces: Record<string, unknown>[] }> {
    if (!remote.client) {return { online: false, workspaces: [] };}
    try {
        const { workspaces } = await withTimeout(remote.client.workspaces.list(), timeoutMs);
        return {
            online: true,
            // Remote root paths live on another machine, so they are left out.
            workspaces: workspaces.map(w => ({ id: buildRemoteCloneKey(remote.id, w.id), name: w.name, server: remote.name })),
        };
    } catch {
        return { online: false, workspaces: [] };
    }
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out after ${timeoutMs}ms`)), timeoutMs);
        timer.unref?.();
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

interface ChatState {
    status: string;
    started: boolean;
    summary: Record<string, unknown>;
}

/** Read a chat, falling back to its queue task before the conversation exists. */
async function readChat(target: Target): Promise<ChatState> {
    try {
        const { process: rec } = await readsOf(target.client).get(target.id, { exclude: 'conversation' });
        const proc = rec as unknown as AIProcess;
        return { status: proc.status, started: true, summary: toChatSummary(proc, target) };
    } catch (error) {
        const taskId = queueTaskId(target.id);
        if (!taskId || !isNotFound(error)) {throw error;}
        const { task } = await queueOf(target.client).getTask(taskId);
        const status = typeof task.status === 'string' ? task.status : 'queued';
        return {
            status,
            started: false,
            summary: compact({ chatId: target.qualify(target.id), title: task.displayName, status, error: task.error }),
        };
    }
}

function isNotFound(error: unknown): boolean {
    return (error instanceof CocApiError && error.status === 404) || (error instanceof ConnectError && error.code === Code.NotFound);
}

function toChatSummary(proc: AIProcess, target: Pick<Target, 'qualify'>): Record<string, unknown> {
    const workspaceId = proc.metadata?.workspaceId;
    return compact({
        chatId: target.qualify(proc.id),
        title: proc.title || proc.promptPreview,
        status: proc.status,
        workspaceId: typeof workspaceId === 'string' ? target.qualify(workspaceId) : undefined,
        startTime: toIso(proc.startTime),
        endTime: toIso(proc.endTime),
        error: proc.error,
    });
}

function queueTaskId(chatId: string): string | undefined {
    return chatId.startsWith(QUEUE_PROCESS_PREFIX) ? chatId.slice(QUEUE_PROCESS_PREFIX.length) : undefined;
}

function toIso(value: unknown): string | undefined {
    if (value === undefined || value === null) {return undefined;}
    const date = new Date(value as string | number | Date);
    return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function compact(record: Record<string, unknown>): Record<string, unknown> {
    return Object.fromEntries(Object.entries(record).filter(([, v]) => v !== undefined && v !== ''));
}

async function run(fn: () => Promise<unknown>): Promise<CallToolResult> {
    try {
        const result = await fn();
        return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    } catch (error) {
        return { content: [{ type: 'text', text: formatQueueCliError(error) }], isError: true };
    }
}

function sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
}
