/**
 * Factory that creates the `send_to_conversation` custom tool.
 * Omitted `action` or `action: "send"` uses `processId` as the mode switch:
 *
 *   - `processId` omitted → **create mode**: start a brand-new chat
 *     (fire-and-forget) through the same in-process queue path that
 *     ChatService.CreateChat (`task`) uses (no HTTP self-call) so the conversation appears in
 *     the dashboard chat list and is picked up by the queue executor. Returns
 *     immediately with the queued conversation's identity.
 *     With `mode: "ralph"`, create mode instead launches a Ralph session
 *     straight into iteration 1 (no grilling) through the injected
 *     `launchRalph` capability — the same path `POST /api/ralph-launch` uses.
 *     `workspaceId` accepts a local ID, a remote clone key
 *     `remote:<serverId>:<workspaceId>`, or a repo name (`name@server` to
 *     disambiguate). Remote targets are started on that server's own
 *     ChatService.CreateChat `task` / `POST /api/ralph-launch` via the route-layer
 *     {@link WorkspaceDirectory}, with no local fallback.
 *   - `processId` provided → **post mode**: post `content` as a follow-up
 *     message into that existing conversation, wrapping the same delivery path
 *     `POST /api/processes/:id/message` uses (via the injected `sendMessage`
 *     capability). An explicit remote workspace clone key uses the destination's
 *     same REST delivery path, without local fallback. Returns the user-turn index
 *     (-1 while buffered). An omitted `mode`
 *     keeps the conversation's current mode (create mode defaults to `ask`).
 *   - `action: "cancel"` with `processId` stops local queued/running work through
 *     the shared process cancellation service, without content or a new turn.
 *
 * Per-invocation factory pattern: each AI call gets its own tool instance bound
 * to the store + enqueue/send capabilities + the caller's current workspace,
 * avoiding cross-request contamination.
 *
 * NOTE on `model` validation: legacy calls that only supply the existing `model`
 * argument keep the queue path's pass-through/coercion behavior. Calls that also
 * select a concrete provider or inherited-provider effort tier validate compatibility
 * before enqueueing. Auto defers compatibility until the target selects a provider.
 */

import { DEFAULT_CONFIG } from '../../config';
import { LOCAL_SANDBOX_SERVER_ID } from '@plusplusoneplusplus/coc-native';
import type { ServerListRow } from '../servers/server-list';
import type { AutoCompactSettingsRequest, RemoteProjectChat } from '@plusplusoneplusplus/coc-shared/coc';
import { isOrchestratorProcess } from '../executors/orchestrator-profile';
import { isOrchestratorMetadata, relayChatTitle, resolveRelaySender } from '../processes/relay-sender';
import type { ProjectThreadsCapability } from './project-threads-tool';
import { isRepoGroupWorkspaceId } from '../workspaces/repo-group-workspace';
import { crossProjectRefusal, projectRowsFor, resolveProjectRow, sendProjectMessage, type ProjectMessagesCapability } from './project-messages';
import { resolveChatImages } from '../processes/chat-image-ids';
import type { AttachmentPayload } from '../core/attachment-utils';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { defineTool } from '../../agents';
import type { AIProcess, ChatRelaySource, CreateTaskInput, ProcessStore } from '@plusplusoneplusplus/forge';
import type { StoredEffortTiersMap } from '../../agents';
import { isQueueProcessId, toQueueProcessId, toTaskId } from '@plusplusoneplusplus/forge';
import { mergeEffortTiersWithDefaults, resolveModelForProvider } from '../../agents';
import { validateAndParseTask } from '../routes/queue-shared';
import { resolveChatProvider, resolveChatProviderOrDefault, VALID_CHAT_PROVIDERS, type ChatProvider, type ReasoningEffort } from '../tasks/task-types';
import type { LaunchRalphFn } from '../ralph/ralph-launch-service';
import type { MessagingJobOrigin } from '../messaging/job-notices';
import { APIError } from '../errors';
import { buildDashboardChatReference } from '@plusplusoneplusplus/coc-native';
import type { ConversationCancellationResult } from '../processes/cancel-conversation';
import type { RepoGroupModelChoice } from '../workspaces/repo-group-workspace';
import {
    createWorkspaceDirectory,
    buildRemoteCloneKey,
    parseRemoteCloneKey,
    RemoteChatAdmissionError,
    RemoteServerOfflineError,
    RemoteStopUnknownError,
    type RemoteChatDispatchState,
    type WorkspaceDirectory,
} from '../servers/workspace-directory';

// ============================================================================
// Types
// ============================================================================

/** Chat modes a conversation may be started or continued in. */
export type SendToConversationChatMode = 'autopilot' | 'ask';

/** Modes this tool accepts. `ralph` is create-only; `plan` is rejected. */
export type SendToConversationMode = SendToConversationChatMode | 'ralph';

/** Delivery modes for post mode (an existing conversation). */
export type SendToConversationDeliveryMode = 'immediate' | 'enqueue' | 'steer';

/** Provider selection; `auto` requests the target server's automatic routing. */
export type SendToConversationProvider = ChatProvider | 'auto';

/** Provider-scoped effort tiers accepted by this tool. */
export type SendToConversationEffortTier = 'very-low' | 'low' | 'medium' | 'high';

export interface SendToConversationArgs {
    /** Omitted or `send` preserves create/post behavior; `cancel` requires processId only. */
    action?: 'send' | 'cancel';
    /** The message (post mode) / first prompt (create mode). Required for send only. */
    content?: string;
    /**
     * Mode switch. Omitted → create a new conversation; provided → post into
     * that existing conversation.
     */
    processId?: string;
    /**
     * Create mode: target workspace/repo — a local ID, a remote clone key
     * `remote:<serverId>:<workspaceId>`, or a repo name (`name@server`).
     * Defaults to the caller's workspace.
     * Post mode: use an explicit remote clone key with the destination's raw processId.
     */
    workspaceId?: string;
    /** `autopilot` | `ask` (default), or create-only `ralph` (launch a Ralph session with `content` as the goal). */
    mode?: SendToConversationMode;
    /** Create-only Ralph entry point; omission preserves direct execution. */
    entryPoint?: 'grill' | 'execute';
    /** Post mode: how the follow-up is delivered. Ignored in create mode. */
    deliveryMode?: SendToConversationDeliveryMode;
    /** Create mode: persistent custom title (trimmed, non-empty, max 80 characters). Optional; ignored in post mode. */
    title?: string;
    /** Overrides the AI model (both modes). */
    model?: string;
    /**
     * Create mode: explicit concrete provider or target-server Auto routing.
     * Post mode: accepted but ignored; the existing provider stays authoritative.
     */
    provider?: SendToConversationProvider;
    /**
     * Provider-scoped effort tier. Create mode passes it through queue
     * preparation; post mode expands it against the target conversation provider.
     */
    effortTier?: SendToConversationEffortTier;
    /** Create mode: queue priority. Default `normal`. */
    priority?: 'high' | 'normal' | 'low';
    /** Create mode, project chats only: run the new thread in a fresh sandbox of these repo URLs. */
    repos?: Array<{ url: string; baseRef?: string; readOnly?: boolean }>;
    /** Create mode, project chats only: machine for the sandbox (`local` or a remote id from `list_remote_servers`). */
    server?: string;
    /** Image ids (`img_…`) from the invoking chat to attach to the message. */
    attachments?: string[];
    /** Message another project's orchestrator: a project id from `list_projects`, a name, or `name@server`. */
    project?: string;
}

/**
 * Enqueue capability injected by the server/route layer where the
 * `MultiRepoQueueRouter` and `QueueGlobalState` live. Returns the new task id.
 *
 * The bound callback is expected to run the same machinery ChatService.CreateChat (`task`)
 * uses (`prepareTaskForEnqueue` + `enqueueViaBridge`) so the conversation shows
 * up in the chat list and is executed by the queue executor.
 */
export type EnqueueChatFn = (input: CreateTaskInput) => Promise<string>;

/**
 * Post-mode delivery capability injected by the route layer. Wraps the same
 * in-process delivery `POST /api/processes/:id/message` performs and returns the
 * appended user-turn index.
 */
export type SendMessageFn = (input: {
    processId: string;
    content: string;
    mode?: SendToConversationChatMode;
    model?: string;
    effort?: ReasoningEffort;
    deliveryMode?: SendToConversationDeliveryMode;
    /** The invoking chat; a local Sentinel parent may track this request's result. */
    parentProcessId?: string;
    /** Captured connector origin of the invoking turn, for result relay. */
    messagingOrigin?: MessagingJobOrigin;
    /** The invoking chat, shown on the posted turn as its sender. Display-only. */
    relayFrom?: ChatRelaySource;
    /** Images from the invoking chat, in wire (`dataUrl`) form. */
    attachments?: AttachmentPayload[];
    /** Correlates the queued turn with a tracked request whose answer returns to the sender. */
    relayRequestId?: string;
}) => Promise<{ turnIndex: number; delivery?: 'steered' | 'queued'; resultDelivery?: TrackedResultDelivery }>;

/** Post mode: this request's terminal result returns to the invoking Sentinel. */
export interface TrackedResultDelivery {
    remote?: { serverIdentity: string; requestId: string };
    status: 'tracked';
    jobId: string;
    /** Set when the requested steer was queued instead. */
    reason?: string;
}

/** Validate a concrete provider before an explicit create-mode selection enqueues. */
export type ValidateSendToConversationProviderFn = (provider: ChatProvider) => Promise<void> | void;

/** Read stored provider-specific effort-tier overrides; defaults are merged by the tool. */
export type GetSendToConversationEffortTiersFn = (provider: ChatProvider) => StoredEffortTiersMap | undefined;

export interface SendToConversationRuntimeOptions {
    /** Typed events to other CoC servers: a hosted sandbox thread's messages to its project's server. */
    peers?: Pick<import('../peers/peer-channel').PeerChannel, 'send'>;
    getOrchestratorThreadAutoCompactTokens?: () => number;
    getRemoteResultsEnabled?: () => boolean;
    /** Installation identity supplied by server composition, never a transport alias. */
    serverIdentity?: string;
    /** Read-only discovery is late-bound because WebSocket infrastructure starts after routes. */
    getDashboardDiscovery?: () => import('@plusplusoneplusplus/coc-shared/coc').DashboardDiscoveryRuntime | undefined;
    /** Shared process/queue cancellation lifecycle, bound on the owning local server. */
    cancelConversation?: (processId: string, workspaceId?: string) => Promise<ConversationCancellationResult>;
    /** Capability check only; routing/quota errors must not trigger fallback. */
    isAutoProviderRoutingAvailable?: () => boolean;
    validateProvider?: ValidateSendToConversationProviderFn;
    getEffortTiersForProvider?: GetSendToConversationEffortTiersFn;
    /**
     * Local + remote repo directory (also backs `list_workspaces`). Absent →
     * a local-only directory over the store; remote targets are then unknown.
     */
    workspaceDirectory?: WorkspaceDirectory;
    /**
     * Per turn: the WhatsApp/Teams origin of the turn invoking the tool.
     * Local create-mode chats record it as `metadata.messagingOrigin` and are
     * tracked for completion notices. Mirrored desktop turns use their captured
     * request-scoped origin; other dashboard turns resolve undefined.
     */
    messagingOrigin?: () => MessagingJobOrigin | undefined;
    /** Registers a handed-off local chat for completion notices. */
    trackMessagingJob?: (job: { processId: string; workspaceId: string; origin: MessagingJobOrigin }) => void;
    /**
     * Project sandbox threads. A project orchestrator's untracked new chats in
     * its own project start here, each in a fresh sandbox, when the project
     * runs its chats in sandboxes.
     */
    projectThreads?: ProjectThreadsCapability;
    /** A project's default model for threads its orchestrator starts (project settings). */
    projectThreadModel?: (projectId: string) => RepoGroupModelChoice | undefined;
    /** Where a project's new threads run (its "Run chats on" server id); undefined = in the project folders. */
    projectRunOn?: (projectId: string) => string | undefined;
    /** Reads and writes a project's instructions; powers the orchestrator's `update_project_instructions`. */
    projectInstructions?: import('./update-project-instructions-tool').ProjectInstructionsCapability;
    /** Adds a repo or folder to a project once the user allowed it (the orchestrator's `add_project_repo`). */
    projectMembership?: Pick<import('../workspaces/repo-group-handler').RepoGroupMembership, 'addMember' | 'addFolder' | 'addRepo'>;
    /** This machine and the registered remotes with sandbox capacity; powers `list_remote_servers`. */
    listServers?: () => Promise<import('../servers/server-list').ServerListRow[]>;
    /** Runs an action (`reconnect`) on this machine's link to a remote; powers `update_remote_server`. */
    updateServer?: import('../servers/server-actions').UpdateRemoteServer;
    /** Lists, closes or deletes sandboxes on this server or a remote; powers `manage_sandbox`. */
    manageSandbox?: import('../servers/sandbox-actions').ManageSandbox;
    /** Start a sandbox thread on this server (sandbox + first chat once ready); powers `/mcp` `send_message` for other servers. */
    startSandboxThread?: (request: import('@plusplusoneplusplus/coc-shared/coc').CreateSandboxRequest) => Promise<import('@plusplusoneplusplus/coc-shared/coc').SandboxInfo>;
    /** Adds an available repo to a sandbox; powers `add_sandbox_repo` in sandbox chats. */
    sandboxRepos?: import('./add-sandbox-repo-tool').SandboxReposCapability;
    /** Local project orchestrators and tracked cross-project messages; powers `list_projects` and `send_message` `project`. */
    projectMessages?: ProjectMessagesCapability;
}

export interface SendToConversationToolOptions {
    /** ProcessStore instance — used to validate the target workspace exists. */
    store: ProcessStore;
    /** The caller's current workspace ID; the default create-mode target. */
    workspaceId?: string;
    /** Bound in-process enqueue capability (create mode). */
    enqueueChat: EnqueueChatFn;
    /** Bound in-process follow-up delivery capability (post mode). */
    sendMessage?: SendMessageFn;
    /** Bound in-process Ralph launch (create mode with `mode: "ralph"`). */
    launchRalph?: LaunchRalphFn;
    /** Runtime provider/tier helpers supplied by the server route layer. */
    runtime?: SendToConversationRuntimeOptions;
    /**
     * The parent chat's processId — the conversation in which this tool was
     * built/invoked. In create mode the handler reads the parent process
     * record's `provider` and, with an explicit model and no provider override,
     * `reasoningEffort` from its `metadata`. New chats without an explicit model
     * use the supplied tier or Medium. Mirrors the
     * `search_conversations` addon's `processId` threading.
     */
    parentProcessId?: string;
    /**
     * Set for a project thread (a project chat that is not the project chat
     * itself). Threads never start threads, as in the Claude app: `send_message`
     * without `thread` is refused, and `thread: "project"` asks the project chat
     * instead. `projectChat` resolves that chat's id when it lives on this server.
     */
    projectThread?: {
        projectChat(): string | undefined;
        /**
         * The thread's project when it lives on this server (a thread in one of
         * its sandboxes here, or in its folders). Its other threads, on any
         * server, are then reached the way the project chat reaches them.
         * Undefined for a thread in a sandbox another server's project asked for.
         */
        projectId?: string;
        /**
         * Set for a thread in a sandbox hosted here for another server's
         * project. That server holds the project chat and the other threads, and
         * this server cannot call it: the message is queued for it on the peer
         * channel and delivered when it next connects.
         */
        toOrigin?(target: string, content: string): Promise<void>;
    };
}

export interface SendToConversationSuccess {
    phase?: 'grilling' | 'executing';
    owner?: { workspaceId: string; serverId?: string };
    /** Conversation process id. */
    processId: string;
    /** Post mode: the project link used to address a sandbox chat. */
    threadId?: string;
    /** Canonical chat link; cancellation without a recorded owner omits it. */
    openLink?: string;
    /** Post mode only: appended user-turn index. */
    turnIndex?: number;
    /** Post mode only: `steered` joined the running turn; `queued` runs after it (or starts now when idle). */
    delivery?: 'steered' | 'queued';
    /** Ralph mode only: the launched Ralph session id. */
    sessionId?: string;
    /** Cancel only: false means the conversation was already terminal. */
    cancelled?: boolean;
    /** Cancel of a thread on another server: what the stop really did. */
    outcome?: 'stopped' | 'already-finished';
    /** Cancel only: resulting process/task status. */
    status?: ConversationCancellationResult['status'];
    /** Cancel only: the target's workspace, when recorded. */
    workspaceId?: string;
    /** Remote sends report unavailable until automatic result return is supported. */
    resultDelivery?: { status: 'unavailable'; reason: string } | TrackedResultDelivery;
    /** Post mode: the target chat's title, so the sender's transcript can name it. */
    title?: string;
    /** Post mode: true when the target is the project's orchestrator chat. */
    orchestrator?: true;
    /** `project` sends: the project messaged. */
    project?: string;
}

export interface SendToConversationError {
    error: string;
    code?: string;
    /** Remote admission only; uncertain execution must be reconciled, never resubmitted blindly. */
    dispatchState?: RemoteChatDispatchState;
    /** Cancel of a thread on another server whose server could not be reached. */
    outcome?: 'unreachable' | 'unknown';
}

/** An orchestrator's new thread, started in its own project sandbox. */
export interface SendToConversationProjectThread {
    threadId: string;
    state: string;
    note: string;
    /** Set when each finished run of the thread is handed back to the calling chat. */
    resultDelivery?: TrackedResultDelivery;
}

/** Result fields for a started project thread; it reports back only when the server watches it. */
function projectThreadResult(thread: { id: string; state: string; report?: unknown; attachmentWarning?: string; skillSnapshotWarning?: string }, note: string): SendToConversationProjectThread {
    if (thread.attachmentWarning) {note = `${note} ${thread.attachmentWarning}`;}
    if (thread.skillSnapshotWarning) {note = `${note} ${thread.skillSnapshotWarning}`;}
    return thread.report
        ? { threadId: thread.id, state: thread.state, note: `${note} It reports back to this chat each time it finishes a run; do not poll it.`,
            resultDelivery: { status: 'tracked', jobId: thread.id } }
        : { threadId: thread.id, state: thread.state, note };
}

export type SendToConversationResult = SendToConversationSuccess | SendToConversationProjectThread | SendToConversationError;

// ============================================================================
// Constants
// ============================================================================

/** Modes this tool may start — a strict subset of the queue's chat modes. */
const ALLOWED_MODES: ReadonlySet<string> = new Set<SendToConversationMode>(['autopilot', 'ask', 'ralph']);
const DEFAULT_MODE: SendToConversationMode = 'ask';

const ALLOWED_PRIORITIES: ReadonlySet<string> = new Set(['high', 'normal', 'low']);
const DEFAULT_PRIORITY = 'normal';

const ALLOWED_DELIVERY_MODES: ReadonlySet<string> = new Set<SendToConversationDeliveryMode>([
    'immediate',
    'enqueue',
    'steer',
]);

const ALLOWED_EFFORT_TIERS: ReadonlySet<string> = new Set<SendToConversationEffortTier>([
    'very-low',
    'low',
    'medium',
    'high',
]);

// ============================================================================
// Tool Factory
// ============================================================================

/**
 * Create a `send_to_conversation` custom tool definition for the Copilot SDK.
 *
 * @param options Tool options (store + caller workspace + enqueue/send capabilities).
 */
export function createSendToConversationTool(options: SendToConversationToolOptions) {
    const { store, workspaceId: callerWorkspaceId, enqueueChat, sendMessage, launchRalph, parentProcessId, runtime } = options;
    const directory = runtime?.workspaceDirectory ?? createWorkspaceDirectory({ store });

    const tool = defineTool<SendToConversationArgs>('send_to_conversation', {
        description:
            'With `processId`, post to an existing chat; without it, create a separate fire-and-forget chat. Non-project remote post needs workspaceId. ' +
            'Returns `{ processId, openLink, turnIndex? }`; reuse openLink unchanged. Supply a short, task-specific `title` for new chats. ' +
            '`mode: "ralph"` starts execution by default; `entryPoint: "grill"` interviews, then awaits user Start approval. Returns sessionId, phase and owner. `plan` is not supported. ' +
            'Prefer `provider: "auto"` unless a provider/model was requested. ' +
            '`resultDelivery.status`: "tracked" reports back later; remote "unavailable" needs `openLink`. ' +
            'Do not promise an automatic return or start a duplicate job. ' +
            'Use `{ action: "cancel", processId }` to stop work, retaining history. ' +
            'Omit send-only fields; optional `workspaceId` asserts ownership. Returns `cancelled` and `status`; ' +
            '`cancelled: false` means already terminal. Failures return errors.',
        parameters: {
            type: 'object',
            properties: {
                action: {
                    type: 'string',
                    enum: ['send', 'cancel'],
                    description: 'Default `send`; `cancel` stops a process without sending content.',
                },
                content: {
                    type: 'string',
                    description: 'Message or Ralph goal. Required for send; omit for cancel. ' +
                        'When forwarding a clear user request, copy the original message verbatim; do not add a spec, constraints or report format. ' +
                        'Keep essential factual context separate and labeled as not user instructions.',
                },
                processId: {
                    type: 'string',
                    description:
                        'Exact chat process ID (queue_<taskId> included) or a project threadId; project threads need nothing else, other remote chats also need workspaceId. Omit to create.',
                },
                workspaceId: {
                    type: 'string',
                    description: 'Create: ID from list_workspaces, remote:<serverId>:<workspaceId>, repo name, or name@server; default current repo. ' +
                        'Remote post: clone key; omit for project threads. Cancel: optional owner.',
                },
                mode: {
                    type: 'string',
                    enum: ['autopilot', 'ask', 'ralph'],
                    description: 'Ask: read-only; Autopilot: edit/run; Ralph: new goal loop only. ' +
                        'New-chat default: ask; project/sandbox threads: autopilot. Post default: unchanged.',
                },
                entryPoint: {
                    type: 'string', enum: ['grill', 'execute'],
                    description: 'Create-only Ralph: grill interviews and awaits user Start approval; omitted/execute starts execution.',
                },
                deliveryMode: {
                    type: 'string',
                    enum: ['immediate', 'enqueue', 'steer'],
                    description: 'Post mode: how the follow-up is delivered.',
                },
                title: {
                    type: 'string',
                    description: 'New-chat persistent title; trimmed, non-empty, max 80 characters. Omit for auto-title; ignored in post mode.',
                },
                model: {
                    type: 'string',
                    description: 'Overrides the AI model (both modes).',
                },
                provider: {
                    type: 'string',
                    enum: ['auto', 'copilot', 'codex', 'claude', 'freehand'],
                    description: 'New-chat provider. Auto uses destination routing without parent settings; unavailable Auto or omission uses the parent provider. Ignored in post mode.',
                },
                effortTier: {
                    type: 'string',
                    enum: ['very-low', 'low', 'medium', 'high'],
                    description: 'Provider-specific tier. New-chat default: medium. No post default. Explicit model wins.',
                },
                priority: {
                    type: 'string',
                    enum: ['high', 'normal', 'low'],
                    description: 'Create mode: queue priority. Default `normal`.',
                },
                attachments: {
                    type: 'array', items: { type: 'string' },
                    description: 'Images to send, by the img_… ids listed with the user\'s messages (max 5).',
                },
            },
            anyOf: [
                { properties: { action: { const: 'cancel' } }, required: ['action', 'processId'] },
                { properties: { action: { enum: ['send'] } }, required: ['content'] },
            ],
        },
        handler: async (args: SendToConversationArgs, invocation): Promise<SendToConversationResult> => {
            if (args.action !== undefined && args.action !== 'send' && args.action !== 'cancel') {
                return { error: `Unknown action: '${String(args.action)}'. Valid actions: send, cancel.` };
            }
            if (args.action === 'cancel') {
                if (typeof args.processId !== 'string' || !args.processId.trim()) {
                    return { error: 'Cancel requires a non-empty processId.' };
                }
                const processId = args.processId.trim();
                if (args.workspaceId !== undefined && typeof args.workspaceId !== 'string') {
                    return { error: 'Cancel workspaceId must be an exact local workspace ID.' };
                }
                if (processId.startsWith('remote:')) {
                    return { error: 'Use the exact chat id as thread; name its server with workspaceId remote:<serverId>:<workspaceId>.' };
                }
                const remoteKey = args.workspaceId?.startsWith('remote:') ? parseRemoteCloneKey(args.workspaceId) : null;
                if (args.workspaceId?.startsWith('remote:') ? !remoteKey : args.workspaceId?.includes('@')) {
                    return { error: 'Cancel workspaceId must be an exact local workspace ID or a remote clone key (remote:<serverId>:<workspaceId>).' };
                }
                if ((['content', 'mode', 'entryPoint', 'deliveryMode', 'title', 'model', 'provider', 'effortTier', 'priority', 'attachments'] as const)
                    .some(field => args[field] !== undefined)) {
                    return { error: 'Cancel does not accept send-only fields; use { action: "cancel", processId, workspaceId? }.' };
                }
                // A thread on another server is the project's own thread, found by its stored link;
                // a bare chat id only goes there when no local chat has that id.
                const lookup = runtime?.projectThreads?.remoteThread;
                const ownRemote = lookup && callerWorkspaceId && isRepoGroupWorkspaceId(callerWorkspaceId)
                    && (remoteKey || !(await resolveProcessForTool(store, processId)))
                    ? lookup.call(runtime!.projectThreads, callerWorkspaceId, { processId, ...(remoteKey ?? {}) }) : undefined;
                if (remoteKey && !ownRemote) {
                    return { error: 'That chat belongs to another project or is not a thread of this one; nothing was stopped.' };
                }
                if (ownRemote) {
                    if (!directory.cancelRemoteChat) return { error: 'Stopping a thread on another server is not available in this context.' };
                    try {
                        const result = await directory.cancelRemoteChat(ownRemote);
                        return {
                            processId: result.processId,
                            cancelled: result.outcome === 'stopped',
                            outcome: result.outcome,
                            status: result.status as ConversationCancellationResult['status'],
                            openLink: buildDashboardChatReference(result.serverIdentity, ownRemote.workspaceId, result.processId),
                        };
                    } catch (err) {
                        if (err instanceof RemoteServerOfflineError) {
                            return { error: `Server "${err.server}" is not reachable, so the thread was not stopped. It may still be running; try again when the server is back.`, outcome: 'unreachable' };
                        }
                        if (err instanceof RemoteStopUnknownError) {
                            return { error: `The stop was sent, but server "${err.server}" did not confirm it. It is unknown whether the thread stopped; \`project_threads\` shows its current state.`, outcome: 'unknown' };
                        }
                        return { error: `The server refused to stop the thread: ${err instanceof Error ? err.message : String(err)}` };
                    }
                }
                if (!runtime?.cancelConversation) {
                    return { error: 'Cancellation is not available in this context (no cancellation capability was wired).' };
                }
                const cancelTarget = await resolveProcessForTool(store, processId);
                const cancelRefusal = cancelTarget ? await crossProjectRefusal(store, callerWorkspaceId, parentProcessId,
                    { workspaceId: cancelTarget.metadata?.workspaceId, process: cancelTarget }) : undefined;
                if (cancelRefusal) return { error: cancelRefusal };
                try {
                    const result = await runtime.cancelConversation(processId, args.workspaceId);
                    return { ...result, ...(result.workspaceId && runtime.serverIdentity ? {
                        openLink: buildDashboardChatReference(runtime.serverIdentity, result.workspaceId, result.processId),
                    } : {}) };
                } catch (err) {
                    return {
                        error: `Failed to cancel conversation: ${err instanceof Error ? err.message : String(err)}`,
                        ...(err instanceof APIError ? { code: err.code } : {}),
                    };
                }
            }
            if (args.entryPoint !== undefined && (args.processId !== undefined || args.mode !== 'ralph'
                || !['grill', 'execute'].includes(args.entryPoint))) {
                return { error: 'entryPoint requires create-only mode ralph and must be grill or execute.' };
            }
            // --- content (required, non-empty) --------------------------------
            if (typeof args.content !== 'string' || !args.content.trim()) {
                return { error: 'Missing required field: content must be a non-empty string.' };
            }
            const content = args.content;

            // --- attachments (image ids from the invoking chat) -----------------
            if (args.attachments !== undefined && !Array.isArray(args.attachments)) {
                return { error: 'attachments must be a list of image ids (img_…).' };
            }
            if (args.attachments?.length && args.mode === 'ralph') {
                return { error: 'attachments are not supported for Ralph goals.' };
            }
            const images = await resolveChatImages(store, parentProcessId, args.attachments ?? []);
            if ('error' in images) return { error: images.error, dispatchState: 'not-started' };
            const imageIds = images.attachments.length > 0 ? [...new Set(args.attachments!)] : undefined;

            // --- project: message another project's orchestrator ---------------
            if (args.project !== undefined) {
                if (typeof args.project !== 'string' || !args.project.trim()) return { error: 'project must be a project id from list_projects, a name, or name@server.' };
                if ((['processId', 'workspaceId', 'repos', 'server', 'title', 'provider', 'priority', 'entryPoint'] as const).some(field => args[field] !== undefined)
                    || args.mode === 'ralph' || images.attachments.length > 0) {
                    return { error: 'project takes only content; omit thread, workspaceId, repos, server, mode ralph and attachments. Nothing was sent.', dispatchState: 'not-started' };
                }
                const rows = await projectRowsFor(directory, runtime?.projectMessages, callerWorkspaceId);
                if ('error' in rows) return { error: rows.error, dispatchState: 'not-started' };
                const row = resolveProjectRow(rows, args.project.trim());
                if ('error' in row) return { error: row.error, dispatchState: 'not-started' };
                return await sendProjectMessage({
                    row, rows, content, store, directory,
                    capability: runtime?.projectMessages,
                    serverIdentity: runtime?.serverIdentity,
                    callerWorkspaceId, parentProcessId,
                    relayFrom: await resolveRelaySender(store, parentProcessId, callerWorkspaceId),
                    ...(sendMessage ? { send: sendMessage } : {}),
                });
            }

            // --- mode (restricted to ask|autopilot) ---------------------------
            if (args.mode !== undefined && !ALLOWED_MODES.has(args.mode)) {
                return {
                    error:
                        `Invalid mode: '${String(args.mode)}'. ` +
                        `send_to_conversation only supports: ${[...ALLOWED_MODES].join(', ')}.`,
                };
            }

            // --- model (pass-through; reject empty/non-string) ----------------
            if (args.model !== undefined && (typeof args.model !== 'string' || !args.model.trim())) {
                return { error: 'Invalid model: must be a non-empty string when provided.' };
            }
            const model = args.model?.trim();

            // --- provider (create only; accepted+ignored in post mode) ----------
            const provider = args.provider;
            if (provider !== undefined && provider !== 'auto' && !resolveChatProvider(provider)) {
                return {
                    error:
                        `Invalid provider: '${String(args.provider)}'. ` +
                        `Valid providers: auto, ${[...VALID_CHAT_PROVIDERS].join(', ')}. ` +
                        'Note: provider only applies when creating a new conversation; in post mode the existing ' +
                        'conversation provider is unchanged.',
                };
            }

            // --- effortTier (both modes; model wins over tier resolution) -------
            const effortTier = args.effortTier;
            if (effortTier !== undefined && (typeof effortTier !== 'string' || !ALLOWED_EFFORT_TIERS.has(effortTier))) {
                return {
                    error:
                        `Invalid effortTier: '${String(args.effortTier)}'. ` +
                        `Valid tiers: ${[...ALLOWED_EFFORT_TIERS].join(', ')}. ` +
                        'Note: when `model` is also supplied, `model` wins and the tier is ignored.',
                };
            }

            // --- mode switch: processId provided → post into existing chat ----
            let targetProcessId =
                typeof args.processId === 'string' && args.processId.trim() ? args.processId.trim() : undefined;
            if (targetProcessId) {
                if (targetProcessId.startsWith('remote:')) {
                    return {
                        error:
                            'Remote processId prefixes are ambiguous. Use the exact remote processId and ' +
                            'workspaceId: remote:<serverId>:<workspaceId> from list_workspaces.',
                    };
                }
                if (args.mode === 'ralph') {
                    return {
                        error:
                            "Invalid mode: 'ralph' only applies when creating a new conversation. " +
                            'Omit `processId` to launch a Ralph session, or post with `ask` / `autopilot`.',
                    };
                }
                let postWorkspaceId = typeof args.workspaceId === 'string' ? args.workspaceId.trim() : undefined;
                let expectedWorkspaceId: string | undefined;
                let threadId: string | undefined;
                if (args.workspaceId !== undefined && (!postWorkspaceId || (!postWorkspaceId.startsWith('remote:') && postWorkspaceId.includes('@')))) {
                    return { error: 'Post workspaceId must be an exact workspace ID or remote clone key; repo names are create-only. No follow-up was sent.' };
                }
                // The project whose threads this chat may address: the project chat's own, or a thread's
                // project on this server (a thread in a sandbox here, or in the project's folders).
                const threadsProjectId = callerWorkspaceId && isRepoGroupWorkspaceId(callerWorkspaceId)
                    ? callerWorkspaceId : options.projectThread?.projectId;
                const localTarget = (threadsProjectId || options.projectThread) && args.workspaceId === undefined && !/^rc[0-9a-f]+$/.test(targetProcessId)
                    ? await resolveProcessForTool(store, targetProcessId).catch(() => undefined) : undefined;
                if (/^rc[0-9a-f]+$/.test(targetProcessId)) {
                    if (!threadsProjectId || !runtime?.projectThreads) {
                        return { error: 'A sandbox threadId must be continued from its owning project. No follow-up was sent.', dispatchState: 'not-started' };
                    }
                    let thread: RemoteProjectChat | undefined;
                    try {
                        thread = (await runtime.projectThreads.list(threadsProjectId)).find(link => link.id === targetProcessId);
                    } catch (error) {
                        return { error: `Could not resolve the project thread: ${error instanceof Error ? error.message : String(error)}. No follow-up was sent.`, dispatchState: 'not-started' };
                    }
                    if (!thread || thread.projectId !== threadsProjectId) {
                        return { error: 'That sandbox thread does not belong to this project. No follow-up was sent.', dispatchState: 'not-started' };
                    }
                    const owner = thread.serverId === LOCAL_SANDBOX_SERVER_ID ? thread.workspaceId
                        : buildRemoteCloneKey(thread.serverId, thread.workspaceId);
                    if (postWorkspaceId !== undefined && postWorkspaceId !== owner) {
                        return { error: 'workspaceId does not match the sandbox thread owner. Omit it when using a project threadId. No follow-up was sent.', dispatchState: 'not-started' };
                    }
                    if (!thread.processId || !thread.workspaceId) {
                        return { error: `The sandbox thread has not started its chat (state: ${thread.state}). No follow-up was sent; wait for it to start.`, dispatchState: 'not-started' };
                    }
                    targetProcessId = thread.processId;
                    postWorkspaceId = owner;
                    expectedWorkspaceId = thread.workspaceId;
                    threadId = thread.id;
                } else if (threadsProjectId && runtime?.projectThreads?.remoteThread
                    && (postWorkspaceId?.startsWith('remote:') || (postWorkspaceId === undefined && !localTarget))) {
                    // A remote thread of this project, by its chat id alone: its stored link names the server and workspace.
                    const link = runtime.projectThreads.remoteThread(threadsProjectId, { processId: targetProcessId });
                    if (link) {
                        const owner = buildRemoteCloneKey(link.serverId, link.workspaceId);
                        if (postWorkspaceId !== undefined && postWorkspaceId !== owner) {
                            return { error: `workspaceId '${postWorkspaceId}' does not match this project thread's owner (${owner}). `
                                + 'Omit workspaceId: the thread id alone is enough. No follow-up was sent.', dispatchState: 'not-started' };
                        }
                        postWorkspaceId = owner;
                    }
                }
                if (postWorkspaceId?.startsWith('remote:')) {
                    const target = parseRemoteCloneKey(postWorkspaceId);
                    if (!target) return { error: 'Invalid remote workspace clone key. No follow-up was sent.', dispatchState: 'not-started' };
                    if (args.deliveryMode !== undefined && !ALLOWED_DELIVERY_MODES.has(args.deliveryMode)) {
                        return { error: `Invalid deliveryMode: '${String(args.deliveryMode)}'.`, dispatchState: 'not-started' };
                    }
                    if (!directory.postRemoteChat) return { error: 'Remote follow-up transport is unavailable. No follow-up was sent.', dispatchState: 'not-started' };
                    // A project thread this chat started already reports each finished run back here.
                    const reportingThread = parentProcessId && callerWorkspaceId
                        ? runtime?.projectThreads?.reportingThread?.(callerWorkspaceId, { ...target, processId: targetProcessId, parentProcessId })
                        : undefined;
                    try {
                        const result = await directory.postRemoteChat({
                            ...target, processId: targetProcessId, content,
                            ...(images.attachments.length > 0 ? { attachments: images.attachments } : {}),
                            ...(args.mode ? { mode: args.mode } : {}),
                            ...(model ? { model } : {}),
                            ...(!model && effortTier ? { effortTier } : {}),
                            ...(args.deliveryMode ? { deliveryMode: args.deliveryMode } : {}),
                            // Tracked admission carries no files, so a follow-up with images is sent untracked.
                            // Not for a reporting project thread: its result would arrive twice.
                            ...(!reportingThread && runtime?.getRemoteResultsEnabled && parentProcessId && callerWorkspaceId && images.attachments.length === 0 ? { resultOrigin: {
                                parent: { workspaceId: callerWorkspaceId, processId: parentProcessId },
                                title: 'Remote follow-up',
                                requestId: remoteRequestId(parentProcessId, callerWorkspaceId, invocation.toolCallId),
                                ...(runtime.getRemoteResultsEnabled() ? { messagingOrigin: runtime.messagingOrigin?.() } : {}),
                            } } : {}),
                        });
                        return {
                            processId: result.processId,
                            ...(threadId ? { threadId } : {}),
                            turnIndex: result.turnIndex,
                            ...(result.delivery ? { delivery: result.delivery } : {}),
                            openLink: buildDashboardChatReference(result.serverIdentity, target.workspaceId, result.processId),
                            resultDelivery: result.resultDelivery ?? (reportingThread ? { status: 'tracked', jobId: reportingThread } : undefined) ?? { status: 'unavailable', reason: 'The remote follow-up was admitted, but automatic result return to the originating conversation '
                                + '(including WhatsApp/Teams) is unavailable. Use openLink to inspect its outcome; do not send a duplicate follow-up.' },
                        };
                    } catch (error) {
                        return { error: error instanceof RemoteChatAdmissionError ? error.message : 'Remote follow-up failed. Inspect the remote chat before retrying; do not send a duplicate follow-up.',
                            ...(error instanceof RemoteChatAdmissionError ? { dispatchState: error.dispatchState } : {}) };
                    }
                }
                // A project thread addressing a chat that is neither here nor one of its project's threads.
                if (options.projectThread && !localTarget && !expectedWorkspaceId) {
                    return { error: await unknownThreadTargetError(targetProcessId, threadsProjectId, runtime?.projectThreads), dispatchState: 'not-started' };
                }
                const result = await postToExistingConversation({
                    serverIdentity: runtime?.serverIdentity,
                    store,
                    sendMessage,
                    processId: targetProcessId,
                    expectedWorkspaceId,
                    content,
                    // Omitted → the delivery path keeps the conversation's mode.
                    mode: args.mode,
                    model,
                    effortTier: model ? undefined : effortTier,
                    getEffortTiersForProvider: runtime?.getEffortTiersForProvider,
                    deliveryMode: args.deliveryMode,
                    parentProcessId,
                    callerWorkspaceId,
                    messagingOrigin: runtime?.messagingOrigin?.(),
                    attachments: images.attachments,
                });
                if (!('processId' in result)) return result;
                // A local sandbox thread this chat started reports its runs here again, even once resolved.
                if (parentProcessId && callerWorkspaceId && runtime?.projectThreads?.reportingThread) {
                    const workspaceId = expectedWorkspaceId ?? (await resolveProcessForTool(store, targetProcessId).catch(() => undefined))?.metadata?.workspaceId;
                    if (workspaceId) {
                        runtime.projectThreads.reportingThread(callerWorkspaceId,
                            { serverId: LOCAL_SANDBOX_SERVER_ID, workspaceId, processId: targetProcessId, parentProcessId });
                    }
                }
                return threadId ? { ...result, threadId } : result;
            }

            // --- create mode: start a brand-new conversation ------------------
            let fromOrchestrator = false;
            if (callerWorkspaceId && parentProcessId) {
                try {
                    fromOrchestrator = await isOrchestratorProcess(store, parentProcessId, callerWorkspaceId, isRepoGroupWorkspaceId(callerWorkspaceId));
                } catch {
                    return { error: 'Could not verify the invoking project chat; no thread was started.', dispatchState: 'not-started' };
                }
            }
            const autoCompact = fromOrchestrator ? {
                enabled: true,
                thresholdTokens: runtime?.getOrchestratorThreadAutoCompactTokens?.() ?? DEFAULT_CONFIG.chat.orchestratorThreadAutoCompactTokens,
            } : undefined;
            if (fromOrchestrator && args.workspaceId !== undefined && args.workspaceId !== callerWorkspaceId) {
                return { error: 'Project orchestrators cannot target another workspace for a new thread; omit workspaceId and use repos to select sandbox repositories.', dispatchState: 'not-started' };
            }
            if (fromOrchestrator && args.mode === 'ralph') {
                return { error: 'Project orchestrator threads must run in a sandbox; mode ralph is only available in place.', dispatchState: 'not-started' };
            }
            if (args.repos !== undefined || args.server !== undefined) {
                return startSandboxThread(args, content, { callerWorkspaceId, parentProcessId, runtime, provider, model, effortTier, imageIds, autoCompact, fromOrchestrator });
            }
            // A thread the orchestrator starts without naming a provider, model or
            // tier uses the project's default thread model (project settings).
            const projectModel = fromOrchestrator && provider === undefined && !model && effortTier === undefined
                ? runtime?.projectThreadModel?.(callerWorkspaceId!) : undefined;
            const threadProvider = projectModel
                ? (projectModel.autoProviderRouting ? 'auto' : projectModel.provider as SendToConversationProvider | undefined)
                : provider;
            const threadTier = projectModel ? projectModel.effortTier as SendToConversationEffortTier | undefined : effortTier;
            const threadModel = projectModel && !threadTier ? projectModel.model : model;
            const threadEffort = projectModel && !threadTier ? projectModel.reasoningEffort : undefined;
            if (fromOrchestrator) {
                if (!runtime?.projectThreads) {
                    return { error: 'Project sandbox threads are unavailable; no thread was started.', dispatchState: 'not-started' };
                }
                const projectThreads = runtime.projectThreads;
                return withPlacementLock(callerWorkspaceId!, async (): Promise<SendToConversationResult> => {
                    const held = await defaultHostBusy(runtime, callerWorkspaceId!, true);
                    if (held) return held;
                    try {
                        const thread = await projectThreads.start({
                            projectId: callerWorkspaceId!,
                            parentProcessId: parentProcessId!,
                            requireSandbox: true,
                            content,
                            ...(autoCompact ? { autoCompact } : {}),
                            mode: args.mode === 'ask' ? 'ask' : 'autopilot',
                            ...(typeof threadProvider === 'string' && threadProvider !== 'auto' ? { provider: threadProvider } : {}),
                            ...(threadModel ? { model: threadModel } : {}),
                            ...(threadEffort ? { reasoningEffort: threadEffort } : {}),
                            ...(!threadModel && threadTier ? { effortTier: threadTier } : {}),
                            ...(typeof args.title === 'string' && args.title.trim() ? { title: args.title.trim() } : {}),
                            ...(imageIds ? { imageIds } : {}),
                        });
                        if (thread) {
                            return projectThreadResult(thread, 'Started as a project thread in its own sandbox. Its chat starts once the sandbox is ready; '
                                + '`project_threads` reports its chat and state.');
                        }
                        return { error: 'Could not start the project sandbox thread; no thread was started.', dispatchState: 'not-started' };
                    } catch (error) {
                        return { error: `Could not start the project thread: ${error instanceof Error ? error.message : String(error)}. `
                            + 'Tell the user and ask before starting it on another machine or in place.' };
                    }
                });
            }
            return createNewConversation({
                serverIdentity: runtime?.serverIdentity,
                store,
                directory,
                callerWorkspaceId,
                enqueueChat,
                launchRalph,
                parentProcessId,
                args,
                autoCompact,
                ...(args.entryPoint === 'grill' ? { requestId: grillingAdmissionId(parentProcessId ?? invocation.sessionId,
                    callerWorkspaceId, invocation.toolCallId) } : {}),
                content,
                attachments: images.attachments,
                mode: args.mode ?? DEFAULT_MODE,
                model: threadModel,
                explicitProvider: threadProvider,
                reasoningEffort: threadEffort,
                effortTier: threadModel ? undefined : threadTier ?? 'medium',
                validateProvider: runtime?.validateProvider,
                isAutoProviderRoutingAvailable: runtime?.isAutoProviderRoutingAvailable,
                getEffortTiersForProvider: runtime?.getEffortTiersForProvider,
                messagingOrigin: runtime?.messagingOrigin,
                trackMessagingJob: runtime?.trackMessagingJob,
                remoteRequestId: runtime?.getRemoteResultsEnabled
                    ? remoteRequestId(parentProcessId ?? invocation.sessionId, callerWorkspaceId, invocation.toolCallId) : undefined,
                remoteResultsAvailable: runtime?.getRemoteResultsEnabled !== undefined,
                remoteResultsEnabled: runtime?.getRemoteResultsEnabled?.() === true,
            });
        },
    });

    return { tool };
}

// ============================================================================
// Post mode — deliver into an existing conversation
// ============================================================================


async function postToExistingConversation(params: {
    serverIdentity?: string;
    store: ProcessStore;
    sendMessage?: SendMessageFn;
    processId: string;
    expectedWorkspaceId?: string;
    content: string;
    mode?: SendToConversationChatMode;
    model?: string;
    effortTier?: SendToConversationEffortTier;
    getEffortTiersForProvider?: GetSendToConversationEffortTiersFn;
    deliveryMode?: SendToConversationDeliveryMode;
    parentProcessId?: string;
    callerWorkspaceId?: string;
    messagingOrigin?: MessagingJobOrigin;
    attachments?: AttachmentPayload[];
}): Promise<SendToConversationResult> {
    const { store, sendMessage, processId, content, mode, model, effortTier, getEffortTiersForProvider, deliveryMode,
        parentProcessId, callerWorkspaceId, messagingOrigin, attachments } = params;

    if (deliveryMode !== undefined && !ALLOWED_DELIVERY_MODES.has(deliveryMode)) {
        return {
            error:
                `Invalid deliveryMode: '${String(deliveryMode)}'. ` +
                `Valid delivery modes: ${[...ALLOWED_DELIVERY_MODES].join(', ')}. ` +
                'Note: deliveryMode only applies when posting into an existing conversation.',
        };
    }

    if (!sendMessage) {
        return {
            error:
                'Posting to an existing conversation is not available in this context ' +
                '(no message-delivery capability was wired).',
        };
    }

    try {
        const tierOverride = effortTier
            ? await resolvePostModeEffortTier({
                store,
                processId,
                effortTier,
                getEffortTiersForProvider,
            })
            : {};
        if ('error' in tierOverride) {
            return { error: tierOverride.error };
        }

        const target = await resolveProcessForTool(store, processId);
        if (!target) return { error: `Conversation '${processId}' not found; no message was sent.` };
        if (params.expectedWorkspaceId && target.metadata?.workspaceId !== params.expectedWorkspaceId) {
            return { error: 'Conversation does not belong to the requested workspace. No follow-up was sent.', dispatchState: 'not-started' };
        }
        const refusal = await crossProjectRefusal(store, callerWorkspaceId, parentProcessId, { workspaceId: target.metadata?.workspaceId, process: target });
        if (refusal) return { error: refusal };
        const openLink = buildDashboardChatReference(params.serverIdentity, target.metadata?.workspaceId, target.id);
        const relayFrom = await resolveRelaySender(store, parentProcessId, callerWorkspaceId);
        const targetTitle = relayChatTitle(target);
        const { turnIndex, delivery, resultDelivery } = await sendMessage({
            processId,
            content,
            ...(mode ? { mode } : {}),
            ...(model ? { model } : {}),
            ...tierOverride,
            ...(deliveryMode ? { deliveryMode } : {}),
            ...(parentProcessId ? { parentProcessId } : {}),
            ...(messagingOrigin ? { messagingOrigin } : {}),
            ...(relayFrom ? { relayFrom } : {}),
            ...(attachments?.length ? { attachments } : {}),
        });
        return {
            processId,
            openLink,
            turnIndex,
            ...(delivery ? { delivery } : {}),
            ...(resultDelivery ? { resultDelivery } : {}),
            ...(targetTitle ? { title: targetTitle } : {}),
            ...(isOrchestratorMetadata(target) ? { orchestrator: true as const } : {}),
        };
    } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        return { error: `Failed to post message to conversation '${processId}': ${reason}` };
    }
}

// ============================================================================
// Create mode — start a brand-new conversation
// ============================================================================

async function createNewConversation(params: {
    remoteResultsAvailable?: boolean;
    remoteResultsEnabled?: boolean;
    remoteRequestId?: string;
    serverIdentity?: string;
    requestId?: string;
    store: ProcessStore;
    directory: WorkspaceDirectory;
    callerWorkspaceId?: string;
    enqueueChat: EnqueueChatFn;
    launchRalph?: LaunchRalphFn;
    parentProcessId?: string;
    args: SendToConversationArgs;
    autoCompact?: AutoCompactSettingsRequest;
    content: string;
    /** Images from the invoking chat, in wire (`dataUrl`) form. */
    attachments?: AttachmentPayload[];
    mode: SendToConversationMode;
    model?: string;
    explicitProvider?: SendToConversationProvider;
    /** Exact effort for `model` (project default thread model); otherwise inherited from the parent. */
    reasoningEffort?: string;
    effortTier?: SendToConversationEffortTier;
    validateProvider?: ValidateSendToConversationProviderFn;
    isAutoProviderRoutingAvailable?: () => boolean;
    getEffortTiersForProvider?: GetSendToConversationEffortTiersFn;
    messagingOrigin?: SendToConversationRuntimeOptions['messagingOrigin'];
    trackMessagingJob?: SendToConversationRuntimeOptions['trackMessagingJob'];
}): Promise<SendToConversationResult> {
    const {
        store,
        directory,
        callerWorkspaceId,
        enqueueChat,
        launchRalph,
        parentProcessId,
        args,
        content,
        mode,
        model,
        explicitProvider,
        effortTier,
        validateProvider,
        isAutoProviderRoutingAvailable,
        getEffortTiersForProvider,
        messagingOrigin,
        trackMessagingJob,
    } = params;

    if (args.title !== undefined && (typeof args.title !== 'string' || !args.title.trim())) {
        return { error: 'Invalid title: must be a non-empty string when provided.' };
    }
    const title = args.title?.trim();
    if (title !== undefined && title.length > 80) {
        return { error: 'Invalid title: exceeds 80 characters.' };
    }

    // --- workspace (default to caller's; local ID, clone key, or name) -----
    const target = await resolveCreateTarget({
        store,
        directory,
        requested: typeof args.workspaceId === 'string' ? args.workspaceId.trim() : undefined,
        callerWorkspaceId,
    });
    if ('error' in target) {
        return target;
    }
    const createRefusal = target.kind === 'local' ? await crossProjectRefusal(store, callerWorkspaceId, undefined, { workspaceId: target.workspaceId }) : undefined;
    if (createRefusal) return { error: createRefusal };

    // --- priority (default normal) ----------------------------------------
    const priority = args.priority ?? DEFAULT_PRIORITY;
    if (!ALLOWED_PRIORITIES.has(priority)) {
        return {
            error:
                `Invalid priority: '${String(args.priority)}'. ` +
                `Valid priorities: ${[...ALLOWED_PRIORITIES].join(', ')}.`,
        };
    }

    if (target.kind === 'remote') {
        return createRemoteConversation({
            directory, target, content, mode, title, priority, model, autoCompact: params.autoCompact, attachments: params.attachments,
            explicitProvider, effortTier, store, parentProcessId, entryPoint: args.entryPoint, requestId: params.requestId,
            // Tracked admission carries no files, so a chat started with images is sent untracked.
            resultOrigin: params.remoteResultsAvailable && parentProcessId && callerWorkspaceId && !params.attachments?.length ? {
                parent: { workspaceId: callerWorkspaceId, processId: parentProcessId },
                title: title ?? 'Remote delegated work', requestId: params.remoteRequestId,
                ...(params.remoteResultsEnabled ? { messagingOrigin: params.messagingOrigin?.() } : {}),
            } : undefined,
        });
    }
    const requestedWorkspaceId = target.workspaceId;
    if (!params.serverIdentity) return { error: 'Chat link unavailable: owning server identity is required. The chat was not started.' };

    // --- resolve provider/model/reasoningEffort ---------------------------
    // The tool is built per chat turn, so `parentProcessId` identifies the
    // conversation in which this tool was invoked. Read the parent's resolved
    // values from its process metadata (the same authoritative fields the
    // follow-up executor reads — see follow-up-executor.ts). An explicit provider
    // selects that provider's defaults instead of inheriting parent model/effort.
    const parent = parentProcessId ? await store.getProcess(parentProcessId) : undefined;
    const parentProvider = resolveChatProvider(parent?.metadata?.provider);
    const parentEffort =
        typeof parent?.metadata?.reasoningEffort === 'string' ? parent.metadata.reasoningEffort : undefined;

    const autoRequested = explicitProvider === 'auto' && isAutoProviderRoutingAvailable?.() === true;
    // Disabled/missing Auto capability uses ordinary parent inheritance. Never
    // reinterpret routing, quota, validation or dispatch errors as a fallback.
    const concreteOverride = explicitProvider !== 'auto' ? explicitProvider : undefined;
    const resolvedProvider = autoRequested ? undefined : concreteOverride ?? parentProvider;
    const resolvedModel = model;
    const resolvedEffort = params.reasoningEffort ?? (autoRequested || concreteOverride || effortTier ? undefined : parentEffort);

    // Omitted provider requires parent context; explicit Auto can route without it.
    // Absent inherited model/effort use provider defaults.
    if (!resolvedProvider && !autoRequested) {
        return {
            error:
                'Cannot determine a provider for the new conversation: no parent chat ' +
                'context was available to inherit from. Supply a concrete `provider` or enable Auto routing.',
        };
    }

    if (resolvedProvider && explicitProvider && validateProvider) {
        try {
            await validateProvider(resolvedProvider);
        } catch (err) {
            const reason = err instanceof Error ? err.message : String(err);
            return { error: `Provider '${resolvedProvider}' is not available for send_to_conversation: ${reason}` };
        }
    }

    if (resolvedProvider && (explicitProvider || effortTier)) {
        const compatibility = validateRequestedModelAndTier({
            provider: resolvedProvider,
            model: resolvedModel,
            effortTier,
            getEffortTiersForProvider,
        });
        if (compatibility) {
            return { error: compatibility };
        }
    }

    // Remote targets returned above. Ralph captures routing for session results only.
    const origin = mode === 'ralph' || trackMessagingJob ? messagingOrigin?.() : undefined;

    if (mode === 'ralph') {
        return launchRalphConversation({
            serverIdentity: params.serverIdentity,
            launchRalph,
            entryPoint: args.entryPoint,
            requestId: params.requestId,
            autoCompact: params.autoCompact,
            goalSpec: content,
            workspaceId: requestedWorkspaceId,
            title,
            parentProcessId,
            messagingOrigin: origin,
            provider: resolvedProvider,
            autoProviderRouting: autoRequested,
            model: resolvedModel,
            reasoningEffort: resolvedEffort,
            effortTier,
        });
    }

    // --- build + validate the task spec, then enqueue in-process ----------
    // Setting `payload.provider` makes the enqueue path treat the provider as
    // explicit, so inherited/selected concrete providers suppress Auto routing.
    // Explicit Auto omits the provider and carries the existing routing marker.
    // Resolved model goes onto `config.model` (with the `payload.model` mirror),
    // inherited effort onto `config.reasoningEffort`,
    // and the selected/default tier onto `config.effortTier` for queue preparation.
    const taskSpec = buildChatTaskSpec({
        workspaceId: requestedWorkspaceId,
        mode,
        content,
        priority,
        title,
        provider: resolvedProvider,
        autoProviderRouting: autoRequested,
        model: resolvedModel,
        reasoningEffort: resolvedEffort,
        effortTier,
        // Spawn link: persist the calling chat's processId onto the spawned
        // process's top-level `parentProcessId` so the chat list can nest
        // spawned descendants under their root.
        spawnedFromProcessId: parentProcessId,
        messagingOrigin: origin,
        autoCompact: params.autoCompact,
    });

    // Reuse the canonical enqueue validation/normalization (config shape, model
    // resolution, display-name generation). Our up-front checks above already
    // reject the cases this path would silently coerce (unknown workspace,
    // plan mode).
    const validation = validateAndParseTask(taskSpec);
    if (!validation.valid || !validation.input) {
        return { error: validation.error ?? 'Failed to build the new conversation task.' };
    }
    if (params.requestId) validation.input.id = params.requestId;
    // Decoded into the new chat's own uploads when it is enqueued.
    if (params.attachments?.length) (validation.input.payload as Record<string, unknown>).attachments = params.attachments;

    const taskId = await enqueueChat(validation.input);
    const processId = toQueueProcessId(taskId);
    if (origin) {
        try {
            trackMessagingJob!({ processId, workspaceId: requestedWorkspaceId, origin });
        } catch (error) {
            console.error('[send_to_conversation] Could not track the completion notice:', error);
        }
    }

    return {
        processId,
        openLink: buildDashboardChatReference(params.serverIdentity, requestedWorkspaceId, processId),
    };
}

/** The ChatService.CreateChat (`task`) chat task body, shared by local and remote create mode. */
export function buildChatTaskSpec(params: {
    workspaceId: string;
    mode: SendToConversationChatMode;
    content: string;
    priority: string;
    title?: string;
    provider?: ChatProvider;
    autoProviderRouting?: boolean;
    model?: string;
    reasoningEffort?: string;
    effortTier?: SendToConversationEffortTier;
    spawnedFromProcessId?: string;
    autoCompact?: AutoCompactSettingsRequest;
    messagingOrigin?: MessagingJobOrigin;
}): Record<string, unknown> {
    const { workspaceId, mode, content, priority, title, provider, autoProviderRouting, model, reasoningEffort, effortTier, spawnedFromProcessId, messagingOrigin } = params;
    const config: Record<string, unknown> = {
        ...(model ? { model } : {}),
        ...(reasoningEffort ? { reasoningEffort } : {}),
        ...(effortTier ? { effortTier } : {}),
    };
    return {
        type: 'chat',
        priority,
        workspaceId,
        ...(title ? { displayName: title } : {}),
        payload: {
            kind: 'chat',
            mode,
            prompt: content,
            workspaceId,
            ...(provider ? { provider } : {}),
            ...(title ? { customTitle: title } : {}),
            ...(model ? { model } : {}),
            ...(spawnedFromProcessId || messagingOrigin || autoProviderRouting || params.autoCompact ? {
                context: {
                    ...(params.autoCompact ? { autoCompact: params.autoCompact } : {}),
                    ...(autoProviderRouting ? { autoProviderRouting: { requested: true } } : {}),
                    ...(spawnedFromProcessId ? { spawnedFromProcessId } : {}),
                    ...(messagingOrigin ? { messagingOrigin } : {}),
                },
            } : {}),
        },
        ...(Object.keys(config).length > 0 ? { config } : {}),
    };
}

export type CreateTarget =
    | { kind: 'local'; workspaceId: string }
    | { kind: 'remote'; serverId: string; workspaceId: string; cloneKey: string };

/**
 * Resolve create-mode `workspaceId`: omitted → caller workspace; a remote clone
 * key → that remote; a registered local ID → local; otherwise a
 * case-insensitive repo name (exact, then `name@server`) over the directory.
 */
export async function resolveCreateTarget(params: {
    store: ProcessStore;
    directory: WorkspaceDirectory;
    requested?: string;
    callerWorkspaceId?: string;
}): Promise<CreateTarget | SendToConversationError> {
    const { store, directory, callerWorkspaceId } = params;
    const requested = params.requested || callerWorkspaceId;
    if (!requested) {
        return {
            error: 'No target workspace: provide `workspaceId` or invoke this tool from a workspace context.',
        };
    }

    const clone = parseRemoteCloneKey(requested);
    if (clone) {
        return { kind: 'remote', ...clone, cloneKey: requested };
    }

    const workspaces = await store.getWorkspaces();
    if (workspaces.some(ws => ws.id === requested)) {
        return { kind: 'local', workspaceId: requested };
    }

    const { entries } = await directory.list();
    const lower = requested.toLowerCase();
    let candidates = entries.filter(e => e.name.toLowerCase() === lower);
    const at = requested.lastIndexOf('@');
    if (candidates.length === 0 && at > 0 && at < requested.length - 1) {
        const name = lower.slice(0, at);
        const server = lower.slice(at + 1);
        candidates = entries.filter(e => e.name.toLowerCase() === name && e.server.toLowerCase() === server);
    }

    if (candidates.length === 0) {
        return {
            error:
                `Unknown workspaceId: '${requested}' is not a registered workspace ID or a known repo name. ` +
                'Call `list_workspaces` to find the right id.',
        };
    }
    if (candidates.length > 1) {
        return {
            error:
                `Ambiguous workspace name '${requested}' matches ${candidates.length} repos: ` +
                candidates.map(c => `${c.id} (server: ${c.server})`).join(', ') +
                '. Retry with one of these ids, or use `name@server`.',
        };
    }

    const match = candidates[0];
    const remote = parseRemoteCloneKey(match.id);
    if (!remote) {
        return { kind: 'local', workspaceId: match.id };
    }
    if (!match.online) {
        return {
            error: `Remote server "${match.server}" is offline, so '${match.name}' cannot be reached. The chat was not started.`,
        };
    }
    return { kind: 'remote', ...remote, cloneKey: match.id };
}

/**
 * Start the new conversation on a remote CoC server through its own queue (or
 * Ralph launch) API. Explicit overrides travel; disabled Auto selects the parent
 * concrete provider after destination capability validation. Remote defaults
 * own model/effort inheritance. The local parent's spawn link stays local.
 */
async function createRemoteConversation(params: {
    resultOrigin?: import('../delegation/remote-delegation-return').RemoteResultOrigin;
    requestId?: string;
    entryPoint?: 'grill' | 'execute';
    directory: WorkspaceDirectory;
    target: Extract<CreateTarget, { kind: 'remote' }>;
    autoCompact?: AutoCompactSettingsRequest;
    content: string;
    mode: SendToConversationMode;
    title?: string;
    priority: string;
    model?: string;
    explicitProvider?: SendToConversationProvider;
    effortTier?: SendToConversationEffortTier;
    store: ProcessStore;
    parentProcessId?: string;
    attachments?: AttachmentPayload[];
}): Promise<SendToConversationResult> {
    const { directory, target, content, mode, title, priority, model, explicitProvider, effortTier } = params;
    let provider = explicitProvider;
    if (provider === 'auto') {
        try {
            const available = await directory.isRemoteAutoProviderRoutingAvailable?.(target.serverId);
            if (!available) {
                const parent = params.parentProcessId ? await params.store.getProcess(params.parentProcessId) : undefined;
                const parentProvider = resolveChatProvider(parent?.metadata?.provider);
                if (!parentProvider) {
                    return { error: 'Cannot determine a provider for the new conversation: Auto is unavailable and no concrete parent provider is available.' };
                }
                provider = parentProvider;
                // Validate against the destination, never against local services
                // or effort tiers. Remote defaults own model/effort inheritance.
                if (!directory.validateRemoteProvider) {
                    return { error: 'Remote provider validation is unavailable; the chat was not started.' };
                }
                await directory.validateRemoteProvider(target.serverId, provider);
                const compatibility = validateRequestedModelAndTier({ provider, model });
                if (compatibility) {
                    return { error: compatibility };
                }
            }
        } catch (err) {
            return { error: err instanceof Error ? err.message : String(err) };
        }
    }
    const body = mode === 'ralph'
        ? {
            goalSpec: content.trim(),
            ...(params.autoCompact ? { autoCompact: params.autoCompact } : {}),
            ...(params.entryPoint ? { entryPoint: params.entryPoint } : {}),
            ...(params.requestId ? { requestId: params.requestId } : {}),
            workspaceId: target.workspaceId,
            ...(provider === 'auto' ? { autoProviderRouting: true } : provider ? { provider } : {}),
            config: {
                ...(model ? { model } : {}),
                ...(effortTier ? { effortTier } : {}),
            },
            ...(title ? { title } : {}),
        }
        : buildChatTaskSpec({
            workspaceId: target.workspaceId,
            mode,
            content,
            autoCompact: params.autoCompact,
            priority,
            title,
            provider: provider === 'auto' ? undefined : provider,
            autoProviderRouting: provider === 'auto',
            model,
            effortTier,
        });
    if (params.attachments?.length && 'payload' in body) (body.payload as Record<string, unknown>).attachments = params.attachments;
    try {
        const result = await directory.startRemoteChat({
            serverId: target.serverId,
            kind: mode === 'ralph' ? 'ralph' : 'queue',
            body,
            ...(params.resultOrigin ? { resultOrigin: params.resultOrigin } : {}),
        });
        return {
            processId: result.processId,
            openLink: buildDashboardChatReference(result.serverIdentity, target.workspaceId, result.processId),
            resultDelivery: result.resultDelivery ?? {
                status: 'unavailable',
                reason: 'The remote job was started, but automatic result return to the originating conversation '
                    + '(including WhatsApp/Teams) is unavailable. Use openLink to inspect its outcome; do not launch a duplicate job.',
            },
            ...(result.sessionId ? { sessionId: result.sessionId } : {}),
            ...(params.entryPoint === 'grill' ? { phase: 'grilling' as const,
                owner: { workspaceId: target.workspaceId, serverId: target.serverId } } : {}),
        };
    } catch (err) {
        return {
            error: err instanceof Error ? err.message : String(err),
            ...(err instanceof RemoteChatAdmissionError ? { dispatchState: err.dispatchState } : {}),
        };
    }
}

/**
 * Launch a Ralph session through the shared launch service. The AI selection
 * is the one create mode resolved (inherited or explicit-provider defaults);
 * no worktree is requested and max iterations come from repo preferences.
 */
async function launchRalphConversation(params: {
    serverIdentity?: string;
    requestId?: string;
    entryPoint?: 'grill' | 'execute';
    launchRalph?: LaunchRalphFn;
    goalSpec: string;
    autoCompact?: AutoCompactSettingsRequest;
    workspaceId: string;
    title?: string;
    parentProcessId?: string;
    messagingOrigin?: MessagingJobOrigin;
    provider?: ChatProvider;
    autoProviderRouting?: boolean;
    model?: string;
    reasoningEffort?: string;
    effortTier?: SendToConversationEffortTier;
}): Promise<SendToConversationResult> {
    const { launchRalph, goalSpec, workspaceId, title, parentProcessId, messagingOrigin, provider, autoProviderRouting, model, reasoningEffort, effortTier } = params;
    if (!launchRalph) {
        return {
            error: "Launching a Ralph session is not available in this context (no Ralph launch capability was wired).",
        };
    }

    try {
        const result = await launchRalph({
            goalSpec: goalSpec.trim(),
            ...(params.autoCompact ? { autoCompact: params.autoCompact } : {}),
            ...(params.entryPoint ? { entryPoint: params.entryPoint } : {}),
            ...(params.requestId ? { requestId: params.requestId } : {}),
            workspaceId,
            aiSelection: {
                ...(provider ? { provider } : {}),
                ...(autoProviderRouting ? { autoProviderRouting: true } : {}),
                config: {
                    ...(model ? { model } : {}),
                    ...(reasoningEffort ? { reasoningEffort } : {}),
                    ...(effortTier ? { effortTier } : {}),
                },
            },
            ...(title ? { title } : {}),
            ...(parentProcessId ? { spawnedFromProcessId: parentProcessId } : {}),
            ...(messagingOrigin ? { messagingOrigin } : {}),
        });
        if (!result.ok) {
            return { error: `Failed to launch Ralph session: ${result.error}` };
        }
        return {
            processId: result.processId,
            sessionId: result.sessionId,
            ...(params.entryPoint === 'grill' ? { phase: 'grilling' as const, owner: { workspaceId } } : {}),
            openLink: buildDashboardChatReference(params.serverIdentity, workspaceId, result.processId),
        };
    } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        return { error: `Failed to launch Ralph session: ${reason}` };
    }
}

async function resolvePostModeEffortTier(params: {
    store: ProcessStore;
    processId: string;
    effortTier: SendToConversationEffortTier;
    getEffortTiersForProvider?: GetSendToConversationEffortTiersFn;
}): Promise<{ model?: string; effort?: ReasoningEffort } | { error: string }> {
    const { store, processId, effortTier, getEffortTiersForProvider } = params;
    const proc = await resolveProcessForTool(store, processId);
    if (!proc) {
        return { error: `Cannot resolve effortTier '${effortTier}': process '${processId}' was not found.` };
    }

    const provider = normalizeProcessProvider(proc);
    const tier = resolveTierForProvider(provider, effortTier, getEffortTiersForProvider);
    if (!tier) {
        return { error: `No effort tier '${effortTier}' is configured for provider '${provider}'.` };
    }

    const modelResolution = resolveModelForProvider(provider, tier.model);
    if (modelResolution.coerced) {
        return {
            error:
                `Effort tier '${effortTier}' resolves to model '${tier.model}', ` +
                `which is not compatible with provider '${provider}'.`,
        };
    }

    return {
        model: modelResolution.model,
        ...(tier.reasoningEffort ? { effort: tier.reasoningEffort as ReasoningEffort } : {}),
    };
}

function validateRequestedModelAndTier(params: {
    provider: ChatProvider;
    model?: string;
    effortTier?: SendToConversationEffortTier;
    getEffortTiersForProvider?: GetSendToConversationEffortTiersFn;
}): string | undefined {
    const { provider, model, effortTier, getEffortTiersForProvider } = params;
    if (model) {
        const modelResolution = resolveModelForProvider(provider, model);
        if (modelResolution.coerced) {
            return `Model '${model}' is not compatible with provider '${provider}'.`;
        }
        return undefined;
    }
    if (!effortTier) return undefined;

    const tier = resolveTierForProvider(provider, effortTier, getEffortTiersForProvider);
    if (!tier) {
        return `No effort tier '${effortTier}' is configured for provider '${provider}'.`;
    }
    const modelResolution = resolveModelForProvider(provider, tier.model);
    if (modelResolution.coerced) {
        return (
            `Effort tier '${effortTier}' resolves to model '${tier.model}', ` +
            `which is not compatible with provider '${provider}'.`
        );
    }
    return undefined;
}

function resolveTierForProvider(
    provider: ChatProvider,
    effortTier: SendToConversationEffortTier,
    getEffortTiersForProvider?: GetSendToConversationEffortTiersFn,
) {
    const tiers = mergeEffortTiersWithDefaults(provider, getEffortTiersForProvider?.(provider));
    return tiers[effortTier];
}

/** How many of the project's threads an unknown-target error lists. */
const UNKNOWN_TARGET_LISTED_THREADS = 12;

/**
 * Error text for a project thread's message to a chat that is neither on this
 * server nor one of its project's threads: the addressable threads, by name
 * and id, so the next call can name one.
 */
async function unknownThreadTargetError(target: string, projectId: string | undefined, threads: ProjectThreadsCapability | undefined): Promise<string> {
    const head = `No thread '${target}' in this project; nothing was sent.`;
    if (!projectId) {
        return `${head} This thread runs on a server its project does not live on, so it reaches only chats on this server. `
            + 'Put what the other thread needs in your reply: your finished run goes back to the project chat, which can pass it on.';
    }
    let rows: RemoteProjectChat[] = [];
    try {
        rows = threads ? (await threads.list(projectId)).filter(row => row.projectId === projectId) : [];
    } catch {
        // The list is only a hint; the error stands without it.
    }
    const lines = rows.slice(0, UNKNOWN_TARGET_LISTED_THREADS).map(row => `- ${JSON.stringify(row.title)}: `
        + (row.processId ? `thread "${row.processId}" or "${row.id}"` : `"${row.id}" (not started yet: ${row.state})`)
        + ` on ${row.serverId === LOCAL_SANDBOX_SERVER_ID ? 'this server' : row.serverLabel || row.serverId}`);
    return `${head} Use \`thread: "project"\` for the project chat, or another thread's chat id or thread id`
        + (lines.length > 0 ? `:\n${lines.join('\n')}${rows.length > lines.length ? `\n…and ${rows.length - lines.length} more.` : ''}` : '.');
}

async function resolveProcessForTool(store: ProcessStore, processId: string): Promise<AIProcess | undefined> {
    const direct = await store.getProcess(processId);
    if (direct) return direct;
    if (isQueueProcessId(processId)) {
        return store.getProcess(toTaskId(processId));
    }
    return undefined;
}

function normalizeProcessProvider(proc: AIProcess): ChatProvider {
    return resolveChatProviderOrDefault(proc.metadata?.provider);
}

/** Same provider invocation retries share queue admission; separate calls remain separate jobs. */
function grillingAdmissionId(parent: string, workspaceId: string | undefined, toolCallId: string): string {
    const hex = createHash('sha256').update(JSON.stringify([parent, workspaceId, toolCallId])).digest('hex').slice(0, 32);
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function remoteRequestId(parent: string, workspaceId: string | undefined, toolCallId: string): string {
    const candidate = grillingAdmissionId(parent, workspaceId, toolCallId);
    // Preserve valid durable identities so invocation replay cannot admit another job.
    if (z.uuid().safeParse(candidate).success) return candidate;
    const hex = candidate.replace(/-/g, '');
    const variant = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20)}`;
}


/** Create mode with `repos` and/or `server`: a project thread in a fresh sandbox. */
async function startSandboxThread(
    args: SendToConversationArgs,
    content: string,
    ctx: {
        callerWorkspaceId?: string;
        parentProcessId?: string;
        runtime?: SendToConversationRuntimeOptions;
        provider?: SendToConversationProvider;
        model?: string;
        effortTier?: SendToConversationEffortTier;
        imageIds?: string[];
        autoCompact?: AutoCompactSettingsRequest;
        fromOrchestrator?: boolean;
    },
): Promise<SendToConversationResult> {
    if (args.workspaceId !== undefined && !(ctx.fromOrchestrator && args.workspaceId === ctx.callerWorkspaceId)) return { error: 'Pass either repos/server (a fresh sandbox) or workspaceId (an existing folder), not both.' };
    if (args.mode === 'ralph') return { error: 'Ralph runs in place only; omit repos and server.' };
    if (args.repos !== undefined && (!Array.isArray(args.repos) || args.repos.length === 0
        || args.repos.some(repo => !repo || typeof repo.url !== 'string' || !repo.url.trim()))) {
        return { error: 'repos must be a non-empty list of { url, baseRef?, readOnly? } with GitHub or Azure DevOps URLs.' };
    }
    if (args.server !== undefined && (typeof args.server !== 'string' || !args.server.trim())) {
        return { error: 'server must be `local` or a server id from list_remote_servers.' };
    }
    if (!ctx.runtime?.projectThreads || !ctx.callerWorkspaceId || !ctx.parentProcessId) {
        return { error: 'Sandbox threads start only from chats in a project.' };
    }
    const { projectThreads } = ctx.runtime;
    const projectId = ctx.callerWorkspaceId;
    return withPlacementLock(projectId, async (): Promise<SendToConversationResult> => {
        // An explicit server is the caller's choice; only default placement checks the machine's load.
        const held = args.server === undefined ? await defaultHostBusy(ctx.runtime, projectId, ctx.fromOrchestrator === true) : undefined;
        if (held) return held;
        try {
            const thread = await projectThreads.start({
                projectId,
                parentProcessId: ctx.parentProcessId,
                ...(ctx.fromOrchestrator ? { requireSandbox: true } : {}),
                content,
                ...(ctx.autoCompact ? { autoCompact: ctx.autoCompact } : {}),
                mode: args.mode === 'ask' ? 'ask' : 'autopilot',
                ...(typeof ctx.provider === 'string' && ctx.provider !== 'auto' ? { provider: ctx.provider } : {}),
                ...(ctx.model ? { model: ctx.model } : {}),
                ...(!ctx.model && ctx.effortTier ? { effortTier: ctx.effortTier } : {}),
                ...(typeof args.title === 'string' && args.title.trim() ? { title: args.title.trim() } : {}),
                ...(args.repos ? { repos: args.repos.map(repo => ({
                    url: repo.url.trim(),
                    ...(typeof repo.baseRef === 'string' && repo.baseRef.trim() ? { baseRef: repo.baseRef.trim() } : {}),
                    ...(repo.readOnly === true ? { readOnly: true } : {}),
                })) } : {}),
                ...(args.server ? { serverId: args.server.trim() } : {}),
                ...(ctx.imageIds ? { imageIds: ctx.imageIds } : {}),
            });
            if (!thread) return { error: 'Sandbox threads start only from chats in a project.' };
            return projectThreadResult(thread, 'Started in its own sandbox. Its chat starts once the sandbox is ready; `project_threads` reports its chat and state.');
        } catch (error) {
            return { error: `Could not start the sandbox thread: ${error instanceof Error ? error.message : String(error)}` };
        }
    });
}

/** Per-project chain, so two threads started at once see each other's sandbox when checking the machine's load. */
const placementLocks = new Map<string, Promise<unknown>>();

function withPlacementLock<T>(projectId: string, run: () => Promise<T>): Promise<T> {
    const next = (placementLocks.get(projectId) ?? Promise.resolve()).catch(() => undefined).then(run);
    placementLocks.set(projectId, next);
    void next.catch(() => undefined).finally(() => {
        if (placementLocks.get(projectId) === next) placementLocks.delete(projectId);
    });
    return next;
}

/**
 * A new sandbox thread placed by default (no `server`: the project's "Run
 * chats on", else this machine for an orchestrator) is not started while that
 * machine is busy (see `hostBusyReason`); the refusal names the machines with
 * room. Undefined to go ahead, also when the load is unknown (older servers,
 * an unreachable status): the check never blocks on missing data.
 */
async function defaultHostBusy(runtime: SendToConversationRuntimeOptions | undefined, projectId: string, fromOrchestrator: boolean): Promise<SendToConversationResult | undefined> {
    const target = runtime?.projectRunOn?.(projectId) ?? (fromOrchestrator ? LOCAL_SANDBOX_SERVER_ID : undefined);
    if (!target || !runtime?.listServers) return undefined;
    const rows = await runtime.listServers().catch(() => []);
    const row = rows.find(r => r.id === target);
    const busy = row?.sandboxes?.machine?.busy;
    if (!row || !busy) return undefined;
    const room = rows.filter(r => r.id !== target && r.connection === 'online' && r.sandboxes?.state === 'ok'
        && r.sandboxes.machine && !r.sandboxes.machine.busy);
    const describe = (r: ServerListRow) => {
        const m = r.sandboxes!.machine!;
        return `${r.name} (\`server: "${r.id}"\`, ${m.cpus} CPUs${m.memGb.available !== undefined ? `, ${m.memGb.available} GB memory free` : ''}, ${m.busySandboxes}/${m.maxBusy} busy)`;
    };
    return {
        error: `No thread was started: ${row.name}, where this project's threads run, is busy: ${busy}. `
            + (room.length > 0 ? `Machines with room: ${room.map(describe).join('; ')}. ` : 'No other machine has room now. ')
            + 'Tell the user in one line and offer: start it once a thread there reports back, or on a machine with room (pass its `server`). '
            + `If the user wants it on ${row.name} now anyway, pass \`server: "${target}"\`.`,
        dispatchState: 'not-started',
    };
}
