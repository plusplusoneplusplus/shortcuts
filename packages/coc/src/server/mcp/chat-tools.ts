/**
 * CoC chat tools served to outside MCP clients by the local `/mcp` endpoint.
 *
 * Every tool speaks of one thing, a **chat**, identified by a single `chatId`
 * (the conversation process id). Queue tasks are an internal detail: a chat
 * started here is a queued chat task whose process id is `queue_<taskId>`, and
 * the tools map between the two. Each tool is a thin proxy over CoC's own
 * ChatService and ProjectService RPCs, the same path `coc queue` uses.
 *
 * Remote CoC servers registered in this server's Servers view are exposed one
 * level deep: their workspaces and chats carry ids of the form
 * `remote:<serverId>:<id>` (the clone key the dashboard already uses), and a
 * tool given such an id runs the same RPC against that server, then
 * qualifies every id it returns the same way. A remote's own remotes are never
 * listed, since its ListRepos only returns its own registry.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { timestampDate, type Timestamp } from '@bufbuild/protobuf/wkt';
import {
    ChatMode,
    ChatService,
    ChatState as RpcChatState,
    ChatView,
    createCocClient,
    createCocTransport,
    DeliveryMode,
    ProjectService,
    Role,
    type Chat,
    type Message,
} from '@plusplusoneplusplus/coc-api';
import type { CreateSandboxRequest, RemoteProjectChat, SandboxInfo, StartRemoteProjectChatRequest } from '@plusplusoneplusplus/coc-shared/coc';
import { QUEUE_PROCESS_PREFIX, toQueueProcessId } from '@plusplusoneplusplus/forge';
import { Code, ConnectError, type Client } from '@connectrpc/connect';
import { z } from 'zod';
import { buildQueueSubmitRequest, formatQueueCliError, listRepoWorkspaces } from '../../commands/queue';
import { createQueueTasksClient, type QueueTasksClient } from '../../commands/queue-tasks-rpc';
import { buildRemoteCloneKey, parseRemoteCloneKey } from '../servers/workspace-directory';
import { LIST_REMOTE_SERVERS_DESCRIPTION, type ServerListRow } from '../servers/server-list';
import { REMOTE_SERVER_ACTIONS, UPDATE_REMOTE_SERVER_DESCRIPTION, type UpdateRemoteServer } from '../servers/server-actions';
import { MANAGE_SANDBOX_DESCRIPTION, SANDBOX_ACTIONS, type ManageSandbox } from '../servers/sandbox-actions';
import { parseSandboxPluginSnapshot } from '../sandboxes/sandbox-plugins';

/** The RPCs of one CoC server the chat tools use. */
export interface ChatToolsClient {
    chat: Pick<Client<typeof ChatService>, 'listChats' | 'getChat' | 'listMessages' | 'sendMessage' | 'searchChats' | 'stopChat'>;
    repos: Pick<Client<typeof ProjectService>, 'listRepos'>;
    /** Queue enqueue, task reads and cancel (over ChatService). */
    queue: Pick<QueueTasksClient, 'enqueue' | 'getTask' | 'cancel'>;
    supportsFollowUpModeBoundary?: () => Promise<boolean>;
}

/** Chat tools client for the CoC server at `baseUrl`. */
export function createChatToolsClient(baseUrl: string, fetchImpl?: typeof fetch): ChatToolsClient {
    const transport = createCocTransport({ baseUrl, ...(fetchImpl ? { fetch: fetchImpl } : {}) });
    const chat = createCocClient(ChatService, transport);
    return {
        chat, repos: createCocClient(ProjectService, transport), queue: createQueueTasksClient(chat),
        supportsFollowUpModeBoundary: async () => {
            const response = await (fetchImpl ?? fetch)(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(DEFAULT_REMOTE_LIST_TIMEOUT_MS) });
            if (!response.ok) { return false; }
            const health: unknown = await response.json();
            return typeof health === 'object' && health !== null && 'followUpModeBoundary' in health
                && health.followUpModeBoundary === true;
        },
    };
}

/** ChatService.StopChat on the server behind `client`. */
async function stopChat(client: ChatToolsClient, chatId: string): Promise<string> {
    const { chat } = await client.chat.stopChat({ id: chatId });
    return chat ? RpcChatState[chat.state].toLowerCase() : 'idle';
}

/** A remote CoC server the tools can reach, one level deep. */
export interface ChatToolsRemote {
    /** Registry id; the `<serverId>` part of remote ids. */
    id: string;
    /** Display name (the server's label). */
    name: string;
    /** Client for the server's RPCs; absent while it has no reachable endpoint. */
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
    /** Run an action on this machine's link to a remote; absent → no `update_remote_server`. */
    updateServer?: UpdateRemoteServer;
    /** List, close or delete sandboxes here or on a remote; absent → no `manage_sandbox`. */
    manageSandbox?: ManageSandbox;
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
    mode: z.enum(['ask', 'autopilot']).optional().describe('ask answers only; autopilot may edit and run. New threads default to autopilot; follow-ups retain their mode when omitted. A follow-up mode that differs from the current one starts a new turn.'),
    provider: z.enum(['copilot', 'codex', 'claude', 'freehand']).optional().describe('Agent provider. Defaults to the workspace default.'),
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
            listRepoWorkspaces(client.repos),
            ...remotes.map(remote => listRemoteWorkspaces(remote, remoteListTimeoutMs)),
        ]);
        const workspaces: Record<string, unknown>[] = local.map(w => ({ id: w.id, name: w.name, rootPath: w.rootPath, server: LOCAL_SERVER }));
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

    const updateServer = options.updateServer;
    if (updateServer) {
        server.registerTool('update_remote_server', {
            title: 'Update remote server',
            description: UPDATE_REMOTE_SERVER_DESCRIPTION,
            inputSchema: {
                server: z.string().describe('A remote server id from list_remote_servers.'),
                action: z.enum(REMOTE_SERVER_ACTIONS),
            },
            annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
        }, ({ server: id, action }) => run(() => updateServer(id, action)));
    }

    const manageSandbox = options.manageSandbox;
    if (manageSandbox) {
        server.registerTool('manage_sandbox', {
            title: 'Manage sandbox',
            description: MANAGE_SANDBOX_DESCRIPTION,
            inputSchema: {
                server: z.string().optional().describe('`local` (default) or a remote server id from list_remote_servers.'),
                action: z.enum(SANDBOX_ACTIONS),
                sandbox: z.string().optional().describe('Sandbox id; required for close and delete.'),
                force: z.boolean().optional().describe('close: stop running chats first. delete: skip the lost-work check.'),
            },
            annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
        }, ({ server: id, action, sandbox, force }) => run(() => manageSandbox({ server: id ?? 'local', action, sandbox, force })));
    }

    const startSandboxThread = options.startSandboxThread;
    const startProjectThread = options.startProjectThread;
    server.registerTool('send_message', {
        title: 'Send message',
        description: 'Start a thread or continue one. With `thread`, posts a follow-up that steers into the running turn, or queues a new turn when it switches the thread to another mode. '
            + 'Without it, starts a new thread: in `workspaceId` (in place, local or remote), in a fresh sandbox of `project` (its repos, or `repos`; '
            + 'on `server` or the project\'s "Run chats on"), or, with `repos` alone, in a fresh sandbox on this server. '
            + 'New threads return right away; use get_chat with waitSeconds to wait for the reply. A sandbox start retried with the same `requestId` within 24 hours returns the same thread.',
        inputSchema: {
            content: z.string().min(1).describe('The message.'),
            thread: z.string().optional().describe('Chat id to continue (local, or remote:<serverId>:<id>). Omit to start a new thread.'),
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
            projectExtensions: z.object({
                mcpServers: z.record(z.string(), z.unknown()).optional(),
                mcpOff: z.array(z.string()).optional(),
                skillsOff: z.array(z.string()).optional(),
                skills: z.array(z.object({
                    name: z.string().min(1),
                    files: z.array(z.object({ path: z.string().min(1), content: z.string() })),
                })).optional(),
            }).optional().describe('Sandbox start for another CoC server: the asking project\'s own MCP servers and skills and its off lists.'),
            pluginSnapshot: z.unknown().optional().describe('Sandbox start for another CoC server: enabled plugins and Global skills.'),
            autoCompact: z.object({ enabled: z.boolean(), thresholdTokens: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) }).optional().describe('Initial per-thread auto-compaction settings.'),
            attachments: z.array(z.record(z.string(), z.unknown())).optional().describe('Sandbox start: task attachments for uploads the content names.'),
            ...chatTuning,
        },
        annotations: { readOnlyHint: false, destructiveHint: false },
    }, args => run(async () => {
        const newOnly = ['workspaceId', 'project', 'server', 'repos', 'title', 'requestId', 'origin', 'projectExtensions', 'pluginSnapshot', 'attachments', 'autoCompact'] as const;
        if (args.thread !== undefined) {
            const extra = newOnly.filter(key => args[key] !== undefined);
            if (extra.length > 0) {throw new Error(`${extra.join(', ')} only apply to a new thread; omit thread.`);}
            const target = route(args.thread);
            if (args.mode && parseRemoteCloneKey(args.thread)
                && !(await target.client.supportsFollowUpModeBoundary?.())) {
                throw new Error('Remote server does not support safe follow-up mode changes. No follow-up was sent.');
            }
            const { message, chat } = await target.client.chat.sendMessage({
                chatId: target.id,
                text: args.content,
                delivery: DeliveryMode.STEER,
                ...(args.mode ? { mode: args.mode === 'ask' ? ChatMode.ASK : ChatMode.AUTOPILOT } : {}),
                ...(args.mode ? { options: { modeBoundary: true } } : {}),
                ...(args.model || args.reasoningEffort ? { model: { model: args.model ?? '', effort: args.reasoningEffort ?? '' } } : {}),
            });
            // A message still waiting for the running turn is queued; anything else joined it.
            const queued = !message || !!chat?.queued.some(q => q.id === message.id);
            return { thread: args.thread, delivery: queued ? 'queued' : 'steered' };
        }
        const places = [args.workspaceId !== undefined, args.project !== undefined, args.repos !== undefined && args.project === undefined].filter(Boolean).length;
        if (places !== 1) {throw new Error('A new thread needs exactly one place: workspaceId, project, or repos.');}
        if (args.server !== undefined && args.project === undefined) {throw new Error('server applies with project only.');}
        const firstChat = {
            ...(args.autoCompact ? { autoCompact: args.autoCompact } : {}),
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
                ...(args.projectExtensions ? { projectExtensions: args.projectExtensions } : {}),
                ...(args.pluginSnapshot !== undefined ? { pluginSnapshot: parseSandboxPluginSnapshot(args.pluginSnapshot) } : {}),
                firstChat: { ...firstChat, ...(args.attachments?.length ? { attachments: args.attachments } : {}) },
            });
            return { sandbox };
        }
        const target = route(args.workspaceId!);
        const request = await buildQueueSubmitRequest(args.content, {
            ...args,
            workspaceId: target.id,
            displayName: args.title,
        }, { listWorkspaces: () => listRepoWorkspaces(target.client.repos) }, process.cwd());
        const { task } = await target.client.queue.enqueue(request);
        return { thread: target.qualify(toQueueProcessId(String(task.id))), status: task.status ?? 'queued' };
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
        const { chats } = await target.client.chat.listChats({
            allWorkspaces: true,
            includeDetail: true,
            workspaceId: args.workspaceId ? target.id : '',
            statusIn: args.status ? [args.status] : [],
            pageSize: args.limit ?? 20,
        });
        return chats.map(chat => toChatSummary(chat, target));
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
        const page = await target.client.chat.listMessages({ chatId: target.id, pageSize: args.lastMessages ?? 2, toolOutputMaxBytes: 0, omitAttachmentData: true });
        const messages = page.messages.map(toToolMessage);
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
        const { results } = await target.client.chat.searchChats({
            query: args.query,
            messagesOnly: true,
            workspaceId: args.workspaceId ? target.id : '',
            limit: args.limit ?? 20,
        });
        return results.map(r => compact({
            chatId: target.qualify(r.chat?.id ?? ''),
            title: r.chat?.title || r.chat?.detail?.promptPreview,
            status: r.chat?.detail?.status,
            workspaceId: target.qualify(r.chat?.detail?.workspaceId ?? ''),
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
                await target.client.queue.cancel(taskId, args.reason ? { reason: args.reason } : undefined);
                return { thread: args.thread, cancelled: true };
            } catch (error) {
                // The first turn's queue task may already be done while a
                // follow-up turn runs; fall through to the conversation.
                if (!(error instanceof ConnectError)) {throw error;}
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
        const workspaces = await withTimeout(listRepoWorkspaces(remote.client.repos), timeoutMs);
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
        const { chat } = await target.client.chat.getChat({ id: target.id, view: ChatView.RECORD });
        if (!chat) {throw new ConnectError(`chat ${target.id} not found`, Code.NotFound);}
        const summary = toChatSummary(chat, target);
        return { status: String(summary.status ?? ''), started: true, summary };
    } catch (error) {
        const taskId = queueTaskId(target.id);
        if (!taskId || !(error instanceof ConnectError) || error.code !== Code.NotFound) {throw error;}
        const { task } = await target.client.queue.getTask(taskId);
        const status = typeof task.status === 'string' ? task.status : 'queued';
        return {
            status,
            started: false,
            summary: compact({ chatId: target.qualify(target.id), title: task.displayName, status, error: task.error }),
        };
    }
}

function toChatSummary(chat: Chat, target: Pick<Target, 'qualify'>): Record<string, unknown> {
    const detail = chat.detail;
    return compact({
        chatId: target.qualify(chat.id),
        title: chat.title || detail?.promptPreview,
        status: detail?.status || RpcChatState[chat.state].toLowerCase(),
        workspaceId: detail?.workspaceId ? target.qualify(detail.workspaceId) : undefined,
        startTime: toIso(chat.createdAt),
        endTime: toIso(detail?.endedAt),
        error: detail?.error,
    });
}

/** A message as the tools return it: role and its text. */
function toToolMessage(message: Message): { role: string; content: string } {
    const content = message.parts.map(part => (part.kind.case === 'text' ? part.kind.value : '')).filter(Boolean).join('\n');
    return { role: message.role === Role.ASSISTANT ? 'assistant' : 'user', content };
}

function queueTaskId(chatId: string): string | undefined {
    return chatId.startsWith(QUEUE_PROCESS_PREFIX) ? chatId.slice(QUEUE_PROCESS_PREFIX.length) : undefined;
}

function toIso(value: Timestamp | undefined): string | undefined {
    return value ? timestampDate(value).toISOString() : undefined;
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
