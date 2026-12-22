/**
 * `send_message` and `cancel_thread`: the one way an agent starts or continues
 * a thread, here or on a remote CoC server.
 *
 * - `send_message` without `thread` starts a new thread. Project orchestrators
 *   always start a project-owned sandbox. Other chats can explicitly request a
 *   sandbox with `repos` and/or `server`, or start in place.
 * - `send_message` with `thread` posts a follow-up. A mode other than the
 *   thread's current one starts a new turn; otherwise it steers when possible
 *   and queues when it cannot.
 * - `cancel_thread` stops a thread's running turn and keeps its history.
 *
 * Both are thin front ends over the create/post/cancel engine in
 * `send-to-conversation-tool.ts`, which keeps routing, tracking, remote
 * admission and result delivery in one place.
 */

import { defineTool } from '../../agents';
import { isQueueProcessId, toTaskId, type ProcessStore } from '@plusplusoneplusplus/forge';
import {
    createSendToConversationTool,
    type SendToConversationArgs,
    type SendToConversationResult,
    type SendToConversationToolOptions,
} from './send-to-conversation-tool';

export const SEND_MESSAGE_TOOL_NAME = 'send_message';
export const CANCEL_THREAD_TOOL_NAME = 'cancel_thread';

export interface SendMessageArgs extends Omit<SendToConversationArgs, 'action' | 'processId' | 'deliveryMode'> {
    /** Chat id, or the sandbox threadId returned to this project. Omit to start a new thread. */
    thread?: string;
}


export interface CancelThreadArgs {
    thread?: string;
    workspaceId?: string;
}

/** Engine results name the chat `processId`; these tools call it `thread`. */
type ThreadResult = Exclude<SendToConversationResult, { processId: string }> | (Omit<Extract<SendToConversationResult, { processId: string }>, 'processId'> & { thread: string })
    /** Queued for the project's server (a thread hosted here for another server's project). */
    | { thread: string; delivery: 'pending'; note: string };

function toThreadResult(result: SendToConversationResult): ThreadResult {
    if (!('processId' in result) || typeof result.processId !== 'string') return result as ThreadResult;
    const { processId, ...rest } = result;
    return { ...rest, thread: processId };
}

/** `send_message` `thread` value a project thread uses to reach its project chat. */
export const PROJECT_CHAT_THREAD = 'project';

const THREADS_DO_NOT_START_THREADS = 'Threads do not start threads; nothing was started. To get a separate thread, call send_message with '
    + '`thread: "project"` and the user\'s request copied verbatim: the project chat decides and starts it.';
const NO_PROJECT_CHAT_HERE = 'This thread\'s project chat is on another machine, so nothing was sent. Put the request in your reply: '
    + 'your finished run goes back to the project chat.';

const OWN_TASK_TO_PROJECT_CHAT = 'This is your own task (the first message the project chat sent you), so nothing was sent. '
    + 'You are the thread doing this work: do it yourself here, even when it says to start, port or run something on a machine. '
    + 'Message the project chat only about separate work, or put what you need in your reply.';

/** Lowercase words only, so whitespace, punctuation and markdown do not hide a copy. */
function normalizeForCompare(text: string): string {
    return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

/**
 * True when `content` is essentially the thread's own task: it contains the
 * thread's first user message, or is most of it. Short first messages and
 * store failures never match, so ordinary messages always go through.
 */
export async function isOwnTaskCopy(store: ProcessStore, threadProcessId: string | undefined, content: string | undefined): Promise<boolean> {
    if (!threadProcessId || typeof content !== 'string') {return false;}
    try {
        const proc = await store.getProcess(threadProcessId)
            ?? (isQueueProcessId(threadProcessId) ? await store.getProcess(toTaskId(threadProcessId)) : undefined);
        const firstTask = proc?.conversationTurns?.find(turn => turn.role === 'user')?.content;
        if (typeof firstTask !== 'string') {return false;}
        const task = normalizeForCompare(firstTask);
        const sent = normalizeForCompare(content);
        if (task.length < 40 || sent.length === 0) {return false;}
        return sent.includes(task) || (task.includes(sent) && sent.length >= task.length * 0.6);
    } catch {
        return false;
    }
}

async function isLocalChat(store: ProcessStore, processId: string): Promise<boolean> {
    try {
        return !!(await store.getProcess(processId) ?? (isQueueProcessId(processId) ? await store.getProcess(toTaskId(processId)) : undefined));
    } catch {
        return false;
    }
}

/** A hosted sandbox thread's message, queued for its project's server. */
async function sendToOrigin(
    toOrigin: (target: string, content: string) => Promise<void>,
    target: string,
    args: { content?: string; attachments?: unknown },
): Promise<ThreadResult> {
    if (typeof args.content !== 'string' || !args.content.trim()) return { error: 'send_message requires non-empty content.', dispatchState: 'not-started' as const };
    try {
        await toOrigin(target, args.content);
    } catch (error) {
        return { error: `Not sent: ${error instanceof Error ? error.message : String(error)}`, dispatchState: 'not-started' as const };
    }
    const images = Array.isArray(args.attachments) && args.attachments.length > 0;
    return {
        thread: target,
        delivery: 'pending',
        note: 'Your project chat is on another server. The message is queued and is delivered when that server next connects (usually within seconds); its answer comes back here as a message.'
            + (images ? ' Images are not sent between servers: describe them in the text if they matter.' : ''),
    };
}

/** A project thread's `send_message`: the Claude app rule (threads ask the project chat; they never start threads). */
const PROJECT_THREAD_DESCRIPTION =
    'Message your project chat or another thread of this project. You are a project thread: you cannot start threads. '
    + 'Your first message is your own task, even when it says to start or port something: do it yourself and never send it back to the project chat. '
    + 'When the user asks for separate or unrelated work, send it to the project chat with `thread: "project"`, copying the user\'s message verbatim '
    + '(add labeled context only if the request needs it), then tell the user in one line; the project chat decides whether to start a thread. '
    + 'Message another thread (its chat id or thread id, on any server) only when your work depends on its work, or its work depends on yours. '
    + 'A message steers a running thread when possible, else queues. Returns `{ thread, openLink, turnIndex?, delivery? }`. Failures return errors.';

/** A project thread's `send_message` takes only a target, the message and images. */
function threadParameters<T extends { properties: Record<string, unknown> }>(full: T): T {
    const { thread, content, attachments } = full.properties as Record<string, { description?: string }>;
    return {
        ...full,
        properties: {
            thread: { ...thread, description: '`project` for your project chat, or another thread\'s exact chat id or thread id, wherever it runs. Required: threads cannot start threads.' },
            content,
            attachments,
        },
        required: ['thread', 'content'],
    };
}

export function createSendMessageTools(options: SendToConversationToolOptions) {
    const { tool: engine } = createSendToConversationTool(options);
    const handler = engine.handler!;
    const run = async (args: SendToConversationArgs, invocation: unknown): Promise<ThreadResult> =>
        toThreadResult(await handler(args, invocation as Parameters<typeof handler>[1]) as SendToConversationResult);

    const { projectThread } = options;
    const parameters = {
        type: 'object',
        properties: {
            project: { type: 'string', description: 'Another project to message (its project chat): id from list_projects, name, or name@server. Takes only content.' },
            thread: { type: 'string', description: 'Thread to continue: exact chat id (queue_<taskId> included), or a returned sandbox threadId. For this project\'s threads (from project_threads or an earlier send) the id alone is enough: omit workspaceId. Other remote chats also need the remote workspaceId. Omit to start a new thread.' },
            content: { type: 'string', description: 'The message, or the Ralph goal. When forwarding a clear user request, copy the original message verbatim; do not add a spec, constraints or report format. Keep essential factual context separate and labeled as not user instructions.' },
            repos: {
                type: 'array',
                description: 'New thread in a fresh sandbox: repos to check out, GitHub or Azure DevOps URLs (never local paths). Project chats only.',
                items: {
                    type: 'object',
                    properties: {
                        url: { type: 'string' },
                        baseRef: { type: 'string', description: 'Branch, tag or commit to start from. Default: the default branch.' },
                        readOnly: { type: 'boolean', description: 'Check out for reading only.' },
                    },
                    required: ['url'],
                },
            },
            server: { type: 'string', description: 'New sandbox thread: `local` or a server id from list_remote_servers. Default: the project\'s "Run chats on". Without repos, uses the project\'s repos.' },
            workspaceId: { type: 'string', description: 'New in-place thread (not project orchestrators): id from list_workspaces, remote:<serverId>:<workspaceId>, repo name or name@server; default your own workspace. Follow-up to a remote chat that is not one of this project\'s threads: its clone key.' },
            mode: { type: 'string', enum: ['autopilot', 'ask', 'ralph'], description: 'ask: read-only; autopilot: edit and run; ralph: new in-place goal loop only. A follow-up mode that differs from the current one runs in a new turn; omitted or unchanged steers and keeps the current mode. New-thread default: ask (autopilot for sandbox threads).' },
            entryPoint: { type: 'string', enum: ['grill', 'execute'], description: 'Ralph only: grill interviews and waits for Start; execute (default) starts.' },
            title: { type: 'string', description: 'New thread title, max 80 characters.' },
            model: { type: 'string', description: 'Overrides the AI model.' },
            provider: { type: 'string', enum: ['auto', 'copilot', 'codex', 'claude', 'freehand'], description: 'New-thread provider. Auto routes on the destination. Ignored for follow-ups.' },
            effortTier: { type: 'string', enum: ['very-low', 'low', 'medium', 'high'], description: 'Provider-specific tier. Explicit model wins.' },
            priority: { type: 'string', enum: ['high', 'normal', 'low'], description: 'New in-place thread: queue priority. Default normal.' },
            attachments: {
                type: 'array', items: { type: 'string' },
                description: 'Images to send with the message, by the img_… ids listed with the user\'s messages (max 5). The thread sees them as attached images. Never paste image paths instead.',
            },
        },
        required: ['content'],
    };
    const sendMessage = defineTool<SendMessageArgs>(SEND_MESSAGE_TOOL_NAME, {
        description: projectThread ? PROJECT_THREAD_DESCRIPTION :
            'Start a thread or continue one. Without `thread`, project orchestrators start a fresh project-owned sandbox; other chats start in place (your checkout or a registered `workspaceId`), '
            + 'or in a fresh sandbox from a project chat when you pass `repos` (GitHub or Azure DevOps URLs) and/or `server` (`local` or an id from `list_remote_servers`). '
            + 'Sandbox threads default to the project\'s "Run chats on", or local if unset for an orchestrator. With `thread`, posts a follow-up: a mode other than the thread\'s current one queues a new turn; otherwise it steers when possible. Returns `{ thread, openLink, turnIndex?, delivery? }` (`delivery`: steered or queued), or `{ threadId, state }` for a sandbox thread still preparing (`project_threads` reports its chat). '
            + 'Supply a short, task-specific `title` for new threads. `mode: "ralph"` starts a Ralph goal loop in place; `entryPoint: "grill"` interviews first. '
            + 'Prefer `provider: "auto"` unless a provider/model was requested. `resultDelivery.status: "tracked"` reports back later. '
            + 'Do not promise an automatic return or start a duplicate job. Stop a thread with `cancel_thread` (a message to a running thread may wait for its current turn and never stops it). '
            + 'With `project` (an id from `list_projects`), sends `content` to another project\'s project chat instead; a project on this server answers back here as a "Result from" message, a remote one keeps its answer (read it via openLink). '
            + 'Chats of other projects are reachable only this way. Failures return errors.',
        parameters: projectThread ? threadParameters(parameters) : parameters,
        handler: async (args: SendMessageArgs, invocation) => {
            const { thread, ...rest } = args ?? {} as SendMessageArgs;
            // Older callers may still pass `delivery`; admission owns the mode boundary.
            delete (rest as { delivery?: unknown }).delivery;
            if (projectThread) {
                if (thread === undefined) return { error: THREADS_DO_NOT_START_THREADS, dispatchState: 'not-started' as const };
                // Only the thread schema's fields: a thread never sets up or redirects another chat's turn.
                const message = { content: rest.content, ...(rest.attachments !== undefined ? { attachments: rest.attachments } : {}), deliveryMode: 'steer' as const };
                const toOrigin = projectThread.toOrigin;
                if (thread !== PROJECT_CHAT_THREAD) {
                    // A sibling thread on another server: through the project's server.
                    if (toOrigin && !(await isLocalChat(options.store, thread))) return sendToOrigin(toOrigin, thread, rest);
                    return run({ ...message, processId: thread }, invocation);
                }
                if (await isOwnTaskCopy(options.store, options.parentProcessId, rest.content)) {
                    return { error: OWN_TASK_TO_PROJECT_CHAT, dispatchState: 'not-started' as const };
                }
                if (toOrigin) return sendToOrigin(toOrigin, PROJECT_CHAT_THREAD, rest);
                const projectChat = projectThread.projectChat();
                if (!projectChat) return { error: NO_PROJECT_CHAT_HERE, dispatchState: 'not-started' as const };
                return run({ ...message, processId: projectChat }, invocation);
            }
            if (rest.project !== undefined && thread !== undefined) {
                return { error: 'project sends to another project\'s project chat; omit thread.', dispatchState: 'not-started' as const };
            }
            if (thread !== undefined && (rest.repos !== undefined || rest.server !== undefined)) {
                return { error: 'repos and server only apply to a new thread; omit thread.' };
            }
            const result = await run({
                ...rest,
                ...(thread !== undefined ? { processId: thread, deliveryMode: 'steer' as const } : {}),
            }, invocation);
            if (thread !== undefined && 'delivery' in result && result.delivery === 'queued') {
                return { ...result, note: 'The message is queued for a separate turn; it does not interrupt or stop a running turn. Use `cancel_thread` to stop the thread.' };
            }
            return result;
        },
    });

    const cancelThread = defineTool<CancelThreadArgs>(CANCEL_THREAD_TOOL_NAME, {
        description: 'Stop a thread\'s queued or running work, keeping its history. Works for local chats and, from a project chat, for threads of its own project on any server '
            + '(the same call as the Stop button). Returns `{ thread, cancelled, status, outcome? }`: `cancelled: true` stopped; `cancelled: false` already finished; '
            + 'an error with `outcome: "unreachable"` means the thread\'s server could not be reached and nothing was stopped. Threads of other projects are refused.',
        parameters: {
            type: 'object',
            properties: {
                thread: { type: 'string', description: 'Exact chat id (a project thread\'s chat id works wherever it runs).' },
                workspaceId: { type: 'string', description: 'Optional workspace id the thread must belong to: local id, or remote:<serverId>:<workspaceId> for a thread on another server.' },
            },
            required: ['thread'],
        },
        handler: async (args: CancelThreadArgs, invocation) => {
            if (typeof args?.thread !== 'string' || !args.thread.trim()) return { error: 'cancel_thread requires a non-empty thread.' };
            return run({ action: 'cancel', processId: args.thread, ...(args.workspaceId !== undefined ? { workspaceId: args.workspaceId } : {}) }, invocation);
        },
    });

    return { sendMessage, cancelThread };
}
