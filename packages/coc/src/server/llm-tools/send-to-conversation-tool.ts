/**
 * The engine behind `send_message` and `cancel_thread`: start a chat, post a
 * follow-up into one, or stop one, here or on a remote CoC server. What it
 * does is native (`rust/core/src/llm_tools/send`); this file binds the calling
 * chat, the store, the queue and the other servers to it.
 */

import { DEFAULT_CONFIG } from '../../config';
import { getStoppedChatResumeUnavailableMessage, type MessagingJobOrigin, type AttachmentPayload } from '@plusplusoneplusplus/coc-native';
import type { AutoCompactSettingsRequest } from '@plusplusoneplusplus/coc-shared/coc';
import type { AIProcess, ChatRelaySource, CreateTaskInput, ProcessStore } from '@plusplusoneplusplus/forge';
import { isQueueProcessId, toTaskId } from '@plusplusoneplusplus/forge';
import { mergeEffortTiersWithDefaults, resolveModelForProvider, type StoredEffortTiersMap } from '../../agents';
import { APIError } from '../errors';
import { isOrchestratorProcess } from '../executors/orchestrator-profile';
import { resolveActiveSessionId } from '../processes/active-provider-session';
import type { ConversationCancellationResult } from '../processes/cancel-conversation';
import { resolveChatImages } from '../processes/chat-image-ids';
import { chatTimeZone, isOrchestratorMetadata, relayChatTitle, resolveRelaySender } from '../processes/relay-sender';
import type { LaunchRalphFn } from '../ralph/ralph-launch-service';
import { validateAndParseTask } from '../routes/queue-shared';
import {
    createWorkspaceDirectory,
    RemoteChatAdmissionError,
    RemoteServerOfflineError,
    RemoteStopUnknownError,
    type RemoteChatDispatchState,
    type WorkspaceDirectory,
} from '../servers/workspace-directory';
import type { ChatProvider, ReasoningEffort } from '../tasks/task-types';
import { isRepoGroupWorkspaceId, type RepoGroupModelChoice } from '../workspaces/repo-group-workspace';
import { callNativeTool, callNativeToolSync, nativeTool, type NativeToolBinding } from './native-tool';
import type { ProjectMessagesCapability } from './project-messages';
import type { ProjectThreadsCapability } from './project-threads-tool';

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
    messagingOrigin?: () => MessagingJobOrigin | undefined | Promise<MessagingJobOrigin | undefined>;
    /** Registers a handed-off local chat for completion notices. */
    trackMessagingJob?: (job: { processId: string; workspaceId: string; origin: MessagingJobOrigin }) => void | Promise<void>;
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
    /** This server's name in {@link listServers}. */
    localServerName?: string;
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

export type SendToConversationResult = SendToConversationSuccess | SendToConversationProjectThread | SendToConversationError;

// ============================================================================
// Binding
// ============================================================================

/** What the native tools read about a stored chat. */
export function chatFacts(process: AIProcess | undefined) {
    if (!process) return undefined;
    const { id, status, parentProcessId, metadata } = process;
    return {
        id, status, parentProcessId,
        workspaceId: metadata?.workspaceId,
        provider: metadata?.provider,
        reasoningEffort: metadata?.reasoningEffort,
        orchestrator: isOrchestratorMetadata(process),
        title: relayChatTitle(process),
        sessionId: resolveActiveSessionId(process),
        resumeUnavailable: getStoppedChatResumeUnavailableMessage(process),
    };
}

async function findChat(store: ProcessStore, id: string): Promise<AIProcess | undefined> {
    return await store.getProcess(id) ?? (isQueueProcessId(id) ? await store.getProcess(toTaskId(id)) : undefined);
}

/** `chats.firstTask`: the first message of a chat. */
export async function firstTask(store: ProcessStore, id: string): Promise<string | undefined> {
    return (await findChat(store, id))?.conversationTurns?.find(turn => turn.role === 'user')?.content;
}

/** An error the native side words by its kind. */
async function orFailed<T>(run: () => Promise<T>): Promise<T | { failed: object }> {
    try {
        return await run();
    } catch (error) {
        return { failed: {
            message: error instanceof Error ? error.message : String(error),
            ...(error instanceof RemoteChatAdmissionError ? { dispatchState: error.dispatchState } : {}),
            ...(error instanceof RemoteServerOfflineError ? { kind: 'offline', server: error.server } : {}),
            ...(error instanceof RemoteStopUnknownError ? { kind: 'unknown', server: error.server } : {}),
            ...(error instanceof APIError ? { code: error.code } : {}),
        } };
    }
}

/** Binds one chat's sends; its operations are listed in `rust/core/src/llm_tools/send/mod.rs`. */
export function sendBinding(options: SendToConversationToolOptions): NativeToolBinding {
    const { store, workspaceId, parentProcessId, enqueueChat, sendMessage, launchRalph, projectThread, runtime } = options;
    const directory = runtime?.workspaceDirectory ?? createWorkspaceDirectory({ store });
    const threads = runtime?.projectThreads;
    const readImages = async (ids: string[]): Promise<AttachmentPayload[]> => {
        const found = await resolveChatImages(store, parentProcessId, ids);
        if ('error' in found) {throw new Error(found.error);}
        return found.attachments;
    };
    return {
        served: true,
        context: invocation => ({
            workspaceId,
            parentProcessId,
            sessionId: invocation?.sessionId,
            toolCallId: invocation?.toolCallId,
            serverIdentity: runtime?.serverIdentity,
            projectThread: projectThread && { projectId: projectThread.projectId, toOrigin: !!projectThread.toOrigin },
            can: {
                post: !!sendMessage,
                cancel: !!runtime?.cancelConversation,
                ralph: !!launchRalph,
                origin: !!runtime?.messagingOrigin,
                trackJobs: !!runtime?.trackMessagingJob,
                validateProvider: !!runtime?.validateProvider,
                projects: !!runtime?.projectMessages,
                remoteProjects: !!runtime?.projectMessages?.sendRemote,
                threads: !!threads,
                remoteThread: !!threads?.remoteThread,
                reporting: !!threads?.reportingThread,
                threadModel: !!runtime?.projectThreadModel,
                runOn: !!runtime?.projectRunOn,
                servers: !!runtime?.listServers,
                remotePost: !!directory.postRemoteChat,
                remoteCancel: !!directory.cancelRemoteChat,
                remoteAuto: !!directory.isRemoteAutoProviderRoutingAvailable,
                remoteValidate: !!directory.validateRemoteProvider,
            },
        }),
        host: {
            'chats.get': async (id: string, workspace?: string) => chatFacts(await (workspace ? store.getProcess(id, workspace) : store.getProcess(id))),
            'chats.find': async id => chatFacts(await findChat(store, id)),
            'chats.firstTask': id => firstTask(store, id),
            'chats.isOrchestrator': () => isOrchestratorProcess(store, parentProcessId, workspaceId, isRepoGroupWorkspaceId(workspaceId!)),
            'chats.autoCompactTokens': () => runtime?.getOrchestratorThreadAutoCompactTokens?.() ?? DEFAULT_CONFIG.chat.orchestratorThreadAutoCompactTokens,
            'chats.sender': () => resolveRelaySender(store, parentProcessId, workspaceId),
            'chats.cancel': (id, workspace) => orFailed(() => runtime!.cancelConversation!(id, workspace ?? undefined)),
            'ralph.launch': request => launchRalph!(request),
            'jobs.track': async job => {
                try {
                    await runtime!.trackMessagingJob!(job);
                } catch (error) {
                    console.error('[send_to_conversation] Could not track the completion notice:', error);
                }
            },
            'messaging.origin': () => runtime!.messagingOrigin!(),
            'workspaces.registered': async id => (await store.getWorkspaces()).some(ws => ws.id === id),
            'directory.list': () => directory.list(),
            'directory.cancelChat': target => orFailed(() => directory.cancelRemoteChat!(target)),
            'servers.autoRouting': id => directory.isRemoteAutoProviderRoutingAvailable!(id),
            'servers.validateProvider': (id, provider) => directory.validateRemoteProvider!(id, provider),
            'servers.list': () => runtime!.listServers!(),
            'threads.start': request => threads!.start(request),
            'threads.list': project => threads!.list(project),
            'threads.remote': (project, target) => threads!.remoteThread!(project, target),
            'threads.reporting': (project, target) => threads!.reportingThread!(project, target),
            'threads.projectChat': () => projectThread!.projectChat(),
            'origin.send': (target, content) => projectThread!.toOrigin!(target, content),
            'projects.orchestrator': id => runtime!.projectMessages!.orchestrator(id),
            'projects.register': job => runtime!.projectMessages!.register(job),
            'projects.abandon': (workspace, job, reason) => runtime!.projectMessages!.abandon(workspace, job, reason),
            'projects.sendRemote': message => orFailed(() => runtime!.projectMessages!.sendRemote!(message)),
            'projects.threadModel': id => runtime!.projectThreadModel!(id),
            'projects.runOn': id => runtime!.projectRunOn!(id),
            'providers.autoRouting': () => runtime?.isAutoProviderRoutingAvailable?.(),
            'providers.validate': provider => runtime!.validateProvider!(provider),
            'providers.fits': (provider, model) => !resolveModelForProvider(provider, model).coerced,
            'providers.tier': (provider: ChatProvider, name: SendToConversationEffortTier) => {
                const tier = mergeEffortTiersWithDefaults(provider, runtime?.getEffortTiersForProvider?.(provider))[name];
                const resolution = tier && resolveModelForProvider(provider, tier.model);
                return tier && { ...tier, resolved: resolution!.model, coerced: resolution!.coerced };
            },
        },
        // The images of one call stay here; only their number crosses. coc-server
        // asks one operation at a time, so it names them again (`ids`).
        invocationHost: () => {
            let images: AttachmentPayload[] = [];
            const withImages = async (ids?: string[] | null) => {
                const found = ids?.length ? await readImages(ids) : images;
                return found.length > 0 ? { attachments: found } : {};
            };
            return {
                'chats.images': async (ids: string[]) => {
                    const found = await resolveChatImages(store, parentProcessId, ids);
                    if ('error' in found) return found;
                    images = found.attachments;
                    return { count: images.length };
                },
                'chats.post': async (input, ids) => sendMessage!({ ...input, ...await withImages(ids) }),
                'chats.start': async (spec, requestId?: string | null, ids?: string[] | null) => {
                    const { valid, input, error } = validateAndParseTask(spec);
                    if (!valid || !input) return { error: error ?? 'Failed to build the new conversation task.' };
                    if (requestId) input.id = requestId;
                    // Decoded into the new chat's own uploads when it is enqueued.
                    const timeZone = await chatTimeZone(store, parentProcessId);
                    Object.assign(input.payload as object, await withImages(ids), timeZone ? { timeZone } : {});
                    return { taskId: await enqueueChat(input) };
                },
                'directory.postChat': (input, ids) => orFailed(async () => directory.postRemoteChat!({ ...input, ...await withImages(ids) })),
                'directory.startChat': (input, ids) => orFailed(async () => directory.startRemoteChat(
                    input.body.payload ? { ...input, body: { ...input.body, payload: { ...input.body.payload, ...await withImages(ids) } } } : input)),
            };
        },
    };
}

/** The engine as a tool of its own; chats get `send_message` and `cancel_thread`. */
export function createSendToConversationTool(options: SendToConversationToolOptions) {
    return { tool: nativeTool<SendToConversationArgs>('send_to_conversation', sendBinding(options)) };
}

/** The ChatService.CreateChat (`task`) chat task body, shared by local and remote chats. */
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
    timeZone?: string;
}): Record<string, unknown> {
    return callNativeToolSync('chats.taskSpec', params);
}
