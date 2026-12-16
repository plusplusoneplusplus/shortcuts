/**
 * `send_message` and `cancel_thread`: the one way an agent starts or continues
 * a thread, here or on a remote CoC server.
 *
 * - `send_message` without `thread` starts a new thread. With `repos` and/or
 *   `server` (project chats only) it runs in a fresh sandbox made by that
 *   machine's sandbox manager; otherwise it runs in place, in the caller's
 *   checkout (or an explicit registered `workspaceId`).
 * - `send_message` with `thread` posts a follow-up, always as a steer: it
 *   joins the target's running turn, or starts a turn when the target is
 *   idle. A mode, model or effort change rides along for the target's next
 *   turn. Only providers that cannot steer (OpenCode, ACP) hold it until the
 *   running turn ends.
 * - `cancel_thread` stops a thread's running turn and keeps its history.
 *
 * Both are thin front ends over the create/post/cancel engine in
 * `send-to-conversation-tool.ts`, which keeps routing, tracking, remote
 * admission and result delivery in one place.
 */

import { defineTool } from '@plusplusoneplusplus/coc-agent-sdk';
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
type ThreadResult = Exclude<SendToConversationResult, { processId: string }> | (Omit<Extract<SendToConversationResult, { processId: string }>, 'processId'> & { thread: string });

function toThreadResult(result: SendToConversationResult): ThreadResult {
    if (!('processId' in result) || typeof result.processId !== 'string') return result as ThreadResult;
    const { processId, ...rest } = result;
    return { ...rest, thread: processId };
}

export function createSendMessageTools(options: SendToConversationToolOptions) {
    const { tool: engine } = createSendToConversationTool(options);
    const handler = engine.handler!;
    const run = async (args: SendToConversationArgs, invocation: unknown): Promise<ThreadResult> =>
        toThreadResult(await handler(args, invocation as Parameters<typeof handler>[1]) as SendToConversationResult);

    const sendMessage = defineTool<SendMessageArgs>(SEND_MESSAGE_TOOL_NAME, {
        description:
            'Start a thread or continue one. Without `thread`, starts a new fire-and-forget thread: in place (your own checkout, or a registered `workspaceId`), '
            + 'or, from a chat in a project, in a fresh sandbox when you pass `repos` (GitHub or Azure DevOps URLs) and/or `server` (`local` or an id from `list_remote_servers`; '
            + 'default: the project\'s "Run chats on"). With `thread`, posts a follow-up that steers into the thread\'s running turn (or starts a turn when it is idle). Returns `{ thread, openLink, turnIndex?, delivery? }` (`delivery`: steered or queued), or `{ threadId, state }` for a sandbox thread still preparing (`project_threads` reports its chat). '
            + 'Supply a short, task-specific `title` for new threads. `mode: "ralph"` starts a Ralph goal loop in place; `entryPoint: "grill"` interviews first. '
            + 'Prefer `provider: "auto"` unless a provider/model was requested. `resultDelivery.status: "tracked"` reports back later. '
            + 'Do not promise an automatic return or start a duplicate job. Stop a thread with `cancel_thread` (a message to a running thread may wait for its current turn and never stops it). '
            + 'With `project` (an id from `list_projects`), sends `content` to another project\'s project chat instead; a project on this server answers back here as a "Result from" message, a remote one keeps its answer (read it via openLink). '
            + 'Chats of other projects are reachable only this way. Failures return errors.',
        parameters: {
            type: 'object',
            properties: {
                project: { type: 'string', description: 'Another project to message (its project chat): id from list_projects, name, or name@server. Takes only content.' },
                thread: { type: 'string', description: 'Thread to continue: exact chat id (queue_<taskId> included), or a returned sandbox threadId from its owning project (resolves its owner once started). Remote chat ids also need the remote workspaceId. Omit to start a new thread.' },
                content: { type: 'string', description: 'The message, or the Ralph goal. Concise Markdown: Task, Context, Deliverable, Constraints. Ask for reports as Outcome, Findings, Evidence, Gaps.' },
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
                workspaceId: { type: 'string', description: 'New in-place thread: id from list_workspaces, remote:<serverId>:<workspaceId>, repo name or name@server; default your own workspace. Remote follow-up: required clone key.' },
                mode: { type: 'string', enum: ['autopilot', 'ask', 'ralph'], description: 'ask: read-only; autopilot: edit and run; ralph: new in-place goal loop. New-thread default: ask (autopilot for sandbox threads). Follow-up default: unchanged.' },
                entryPoint: { type: 'string', enum: ['grill', 'execute'], description: 'Ralph only: grill interviews and waits for Start; execute (default) starts.' },
                title: { type: 'string', description: 'New thread title, max 80 characters.' },
                model: { type: 'string', description: 'Overrides the AI model.' },
                provider: { type: 'string', enum: ['auto', 'copilot', 'codex', 'claude', 'opencode', 'freehand'], description: 'New-thread provider. Auto routes on the destination. Ignored for follow-ups.' },
                effortTier: { type: 'string', enum: ['very-low', 'low', 'medium', 'high'], description: 'Provider-specific tier. Explicit model wins.' },
                priority: { type: 'string', enum: ['high', 'normal', 'low'], description: 'New in-place thread: queue priority. Default normal.' },
                attachments: {
                    type: 'array', items: { type: 'string' },
                    description: 'Images to send with the message, by the img_… ids listed with the user\'s messages (max 5). The thread sees them as attached images. Never paste image paths instead.',
                },
            },
            required: ['content'],
        },
        handler: async (args: SendMessageArgs, invocation) => {
            const { thread, ...rest } = args ?? {} as SendMessageArgs;
            // Older callers may still pass `delivery`; every follow-up steers.
            delete (rest as { delivery?: unknown }).delivery;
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
                return { ...result, note: 'The message waits for the thread\'s current turn to end; it does not interrupt or stop it. Use `cancel_thread` to stop the thread.' };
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
