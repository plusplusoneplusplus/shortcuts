/**
 * `send_message` and `cancel_thread`: the one way an agent starts or continues
 * a thread, here or on a remote CoC server.
 *
 * - `send_message` without `thread` starts a new thread. With `repos` and/or
 *   `server` (project chats only) it runs in a fresh sandbox made by that
 *   machine's sandbox manager; otherwise it runs in place, in the caller's
 *   checkout (or an explicit registered `workspaceId`).
 * - `send_message` with `thread` posts a follow-up. By default it steers: it
 *   joins the target's running turn (`delivery: "steer"`), or starts a turn
 *   when the target is idle. Providers that cannot steer (OpenCode, ACP)
 *   queue it instead. A follow-up that changes mode, model or effort
 *   defaults to `"queue"`, since those only apply to a fresh turn.
 * - `cancel_thread` stops a thread's running turn and keeps its history.
 *
 * Both are thin front ends over the create/post/cancel engine in
 * `send-to-conversation-tool.ts`, which keeps routing, tracking, remote
 * admission and result delivery in one place.
 */

import { defineTool } from '@plusplusoneplusplus/coc-agent-sdk';
import { defaultFollowUpDelivery } from '../processes/follow-up-delivery';
import {
    createSendToConversationTool,
    type SendToConversationArgs,
    type SendToConversationResult,
    type SendToConversationToolOptions,
} from './send-to-conversation-tool';

export const SEND_MESSAGE_TOOL_NAME = 'send_message';
export const CANCEL_THREAD_TOOL_NAME = 'cancel_thread';

export interface SendMessageArgs extends Omit<SendToConversationArgs, 'action' | 'processId' | 'deliveryMode'> {
    /** Thread to continue (a chat id, or `remote:<serverId>:<id>` with its remote `workspaceId`). Omit to start a new thread. */
    thread?: string;
    /** Follow-ups only: `steer` (default) joins the running turn; `queue` runs after it. */
    delivery?: 'queue' | 'steer';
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

const DELIVERY: Record<string, 'enqueue' | 'steer'> = { queue: 'enqueue', steer: 'steer' };

export function createSendMessageTools(options: SendToConversationToolOptions) {
    const { tool: engine } = createSendToConversationTool(options);
    const handler = engine.handler!;
    const run = async (args: SendToConversationArgs, invocation: unknown): Promise<ThreadResult> =>
        toThreadResult(await handler(args, invocation as Parameters<typeof handler>[1]) as SendToConversationResult);

    const sendMessage = defineTool<SendMessageArgs>(SEND_MESSAGE_TOOL_NAME, {
        description:
            'Start a thread or continue one. Without `thread`, starts a new fire-and-forget thread: in place (your own checkout, or a registered `workspaceId`), '
            + 'or, from a chat in a project, in a fresh sandbox when you pass `repos` (GitHub or Azure DevOps URLs) and/or `server` (`local` or an id from `list_remote_servers`; '
            + 'default: the project\'s "Run chats on"). With `thread`, posts a follow-up that steers into the running turn by default (`delivery: "queue"` waits for it to end; '
            + 'changing mode, model or effortTier queues unless you pass steer). Returns `{ thread, openLink, turnIndex?, delivery? }` (`delivery`: steered or queued), or `{ threadId, state }` for a sandbox thread still preparing (`project_threads` reports its chat). '
            + 'Supply a short, task-specific `title` for new threads. `mode: "ralph"` starts a Ralph goal loop in place; `entryPoint: "grill"` interviews first. '
            + 'Prefer `provider: "auto"` unless a provider/model was requested. `resultDelivery.status: "tracked"` reports back later. '
            + 'Do not promise an automatic return or start a duplicate job. Stop a thread with `cancel_thread`. '
            + 'With `project` (an id from `list_projects`), sends `content` to another project\'s project chat instead; a project on this server answers back here as a "Result from" message, a remote one keeps its answer (read it via openLink). '
            + 'Chats of other projects are reachable only this way. Failures return errors.',
        parameters: {
            type: 'object',
            properties: {
                project: { type: 'string', description: 'Another project to message (its project chat): id from list_projects, name, or name@server. Takes only content.' },
                thread: { type: 'string', description: 'Thread to continue: exact chat id (queue_<taskId> included); remote follow-ups also need the remote workspaceId. Omit to start a new thread.' },
                content: { type: 'string', description: 'The message, or the Ralph goal. Concise Markdown: Task, Context, Deliverable, Constraints. Ask for reports as Outcome, Findings, Evidence, Gaps.' },
                delivery: { type: 'string', enum: ['queue', 'steer'], description: 'Follow-ups: steer (default) joins the running turn; queue runs after it. Providers that cannot steer queue.' },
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
            const { thread, delivery, ...rest } = args ?? {} as SendMessageArgs;
            if (delivery !== undefined && !DELIVERY[delivery]) {
                return { error: `Invalid delivery: '${String(delivery)}'. Use queue or steer.`, dispatchState: 'not-started' as const };
            }
            if (delivery !== undefined && thread === undefined) {
                return { error: 'delivery applies to follow-ups only; pass thread or omit delivery.' };
            }
            if (rest.project !== undefined && (thread !== undefined || delivery !== undefined)) {
                return { error: 'project sends to another project\'s project chat; omit thread and delivery.', dispatchState: 'not-started' as const };
            }
            if (thread !== undefined && (rest.repos !== undefined || rest.server !== undefined)) {
                return { error: 'repos and server only apply to a new thread; omit thread.' };
            }
            const followUpDelivery = thread === undefined ? undefined
                : delivery ?? defaultFollowUpDelivery({ mode: rest.mode, model: rest.model, effort: rest.effortTier });
            return run({
                ...rest,
                ...(thread !== undefined ? { processId: thread } : {}),
                ...(followUpDelivery !== undefined ? { deliveryMode: DELIVERY[followUpDelivery] } : {}),
            }, invocation);
        },
    });

    const cancelThread = defineTool<CancelThreadArgs>(CANCEL_THREAD_TOOL_NAME, {
        description: 'Stop a thread\'s queued or running work on this server, keeping its history. Returns `{ thread, cancelled, status }`; '
            + '`cancelled: false` means it had already finished. Remote threads cannot be cancelled from here.',
        parameters: {
            type: 'object',
            properties: {
                thread: { type: 'string', description: 'Exact local chat id.' },
                workspaceId: { type: 'string', description: 'Optional local workspace id the thread must belong to.' },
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
