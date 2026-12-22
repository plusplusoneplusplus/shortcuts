/**
 * Project sandbox chats: a project (repo group) with a `runOn` starts each new
 * chat in a fresh sandbox, on a remote CoC server (`runOn.serverId` = its
 * registry id) or on this server (`runOn.serverId` = `local`).
 *
 * Starting a chat:
 *   1. collect the members' repo URLs (`WorkspaceInfo.remoteUrl`) and read-only flags,
 *   2. create the sandbox with `origin = {server: <this server's identity>, project}`:
 *      `SandboxService.CreateSandbox` on the remote, or this server's `SandboxService` in-process
 *      (`local: true`, so the hosting switch doesn't apply),
 *   3. record a link here (`documents` collection `remote-project-chats`, keyed by project),
 *   4. once the sandbox is `ready`, queue the first message in its workspace: on a remote
 *      added by URL through the workspace directory's guarded `startRemoteChat` (identity
 *      checks, no blind retry), locally through the normal queue.
 *
 * A remote reached through a tunnel (`devtunnel`, `ssh`) does 2 and 4 itself: one
 * `send_message` call on its `/mcp` makes the sandbox with the first message, which
 * the remote queues once it is ready; the link reads the outcome from `sandbox.firstChat`.
 *
 * Every sandbox has its own workspace and so its own queue: a project's chats
 * run side by side, each in its own worktrees.
 *
 * Step 4 runs from one background job (`remote-project-chats:advance`) that
 * polls every preparing link, so it survives restarts. The first message stays
 * in the link only until it is queued. Listing merges the links with the
 * remote's live `SandboxService.ListSandboxes(origin)` answer; an unreachable remote
 * leaves the links as last known, flagged offline.
 */

import { EnvironmentStore, environmentRepoKey } from '../environments/environment-store';
import { resolveRelaySender } from '../processes/relay-sender';
import { randomBytes } from 'crypto';
import type { AIProcess, ProcessStore } from '@plusplusoneplusplus/forge';
import { ChatService, ChatView, MessageView, turnFromProto } from '@plusplusoneplusplus/coc-api';
import type { ApplySandboxRequest, CreateSandboxRequest, SandboxApplyResult, RemoteProjectChat, SandboxChat, SandboxInfo, SandboxPluginSnapshot, SandboxPullRequestState, SandboxRepoRequest, StartRemoteProjectChatRequest } from '@plusplusoneplusplus/coc-shared/coc';
import { DocumentCollection } from '../storage/document-collection';
import type { BackgroundScheduler } from '../schedule/background-scheduler';
import { projectFilesRoot, readRepoGroup } from '../workspaces/repo-group-workspace';
import { resolveProjectFilePath } from '@plusplusoneplusplus/coc-native';
import { listProjectContext } from '@plusplusoneplusplus/coc-native';
import { RemoteChatAdmissionError, type RemoteServerSource, type WorkspaceDirectory } from '../servers/workspace-directory';
import { buildChatTaskSpec, type SendToConversationEffortTier } from '../llm-tools/send-to-conversation-tool';
import type { ChatProvider } from '../tasks/task-types';
import { SandboxError, type SandboxCopySource, type SandboxService } from './sandbox-service';
import { sandboxParseRepoUrl as parseSandboxRepoUrl, sandboxRepoKeyOf as repoKey } from '@plusplusoneplusplus/coc-native';
import { LOCAL_SANDBOX_SERVER_ID } from '@plusplusoneplusplus/coc-native';
import { projectExtensionsForSandbox } from '../workspaces/project-extensions';
import { findLocalAttachmentPaths, prepareFirstMessageAttachments, attachmentOmissionWarning } from './forward-attachments';
import { resolveChatImages } from '../processes/chat-image-ids';
import { callRemoteMcpTool } from '../servers/remote-mcp-client';
import { Code, ConnectError } from '@connectrpc/connect';
import { createCocClient, createCocTransport, SandboxService as SandboxRpc } from '@plusplusoneplusplus/coc-api';
import { createSandboxRequestMessage, sandboxJson } from './sandbox-messages';
import { threadParentKey, threadRunSummary } from './thread-run-reports';
import { processFromChat } from '../rpc/chat-detail';

const COLLECTION = 'remote-project-chats';
const ADVANCE_JOB_ID = 'remote-project-chats:advance';
const ADVANCE_EVERY_MS = 3_000;
const REPORT_JOB_ID = 'remote-project-chats:report';
const REPORT_EVERY_MS = 10_000;
/** With every watched thread's host pushing its changes, the pull is only a backstop. */
const REPORT_BACKSTOP_MS = 60_000;
/** Transient delivery failures for a run or PR event are retried this many times (about five minutes), then abandoned. */
const MAX_REPORT_ATTEMPTS = 30;
/** Fall back to the listed run after repeated failures to read its exact result. */
const MAX_RESULT_READ_ATTEMPTS = 3;
const TERMINAL_CHAT_STATUSES = new Set(['completed', 'failed', 'cancelled']);
const REQUEST_TIMEOUT_MS = 10_000;
/**
 * How long a thread list waits on a host it has listed before. A slower host
 * answers with its last listing while the read goes on and refreshes it, so
 * one slow remote never holds up the project's thread list.
 */
export const LISTING_WAIT_MS = 1_500;
/** A host's first listing is still running (see `liveSandboxes`). */
const PENDING = Symbol('listing pending');
/** A sandbox still preparing after this long is marked failed. */
const PREPARE_DEADLINE_MS = 60 * 60 * 1000;
/** Why reporting stops once a thread is resolved; a follow-up from its parent chat starts it again. */
const RESOLVED_REASON = 'The thread was resolved.';
const REMOVED_REASON = 'The sandbox was removed.';
/** Allow the sandbox's PR-state poll to catch up with the state that resolved a thread. */
const RESOLVED_PR_GRACE_MS = 5 * 60_000;

interface PendingStart {
    autoCompact?: StartRemoteProjectChatRequest['autoCompact'];
    content: string;
    attachments?: StartRemoteProjectChatRequest['attachments'];
    mode: 'ask' | 'autopilot';
    provider?: string;
    model?: string;
    reasoningEffort?: string;
    effortTier?: string;
    /**
     * This server's upload files the message names by path (`<tmpdir>/coc-attach-*`),
     * sent along as attachments because a remote server can't read them.
     */
    attachmentPaths?: string[];
    /** Images (`img_…` ids) of the link's parent chat, resolved again when the message is sent. */
    imageIds?: string[];
}

/** Stored link: the public shape plus the first message while it waits. */
interface StoredLink extends RemoteProjectChat {
    pending?: PendingStart;
    /** How the thread was started (no uploads), so a lost thread can start again the same way. */
    startRequest?: StartRemoteProjectChatRequest;
    /** The host queues the first message itself (a thread started over its `/mcp`); read it from `sandbox.firstChat`. */
    firstChatOnHost?: boolean;
    /** The last run handed back to the parent chat (or given up on); the same run is never reported twice. */
    reportKey?: string;
    /** End time of the thread's latest run seen while its reported question set was open. */
    reportedAskEnd?: string;
    /** Failed delivery attempts for the run or PR event being reported. */
    reportRetry?: { key: string; attempts: number };
    /** Runs accepted for held delivery, retained until the parent has them. */
    reportPendingRuns?: Array<{ report: ThreadRunReport; attempts: number }>;
    /** Held runs delivered while recovering an incorrectly stopped link. */
    reportRecoveredKeys?: string[];
    /** Failed result reads, scoped to one listed terminal run and durable across restarts. */
    reportReadRetry?: { key: string; attempts: number };
    /** Pull requests (and their states) the parent chat was last told about, by a result or a PR event; used to identify a new PR delta. */
    reportPullRequests?: NonNullable<RemoteProjectChat['pullRequests']>;
    /**
     * Every pull request the thread's sandbox has listed, newest first, with
     * the last state seen. A sandbox keeps only its repo's latest PR and is
     * gone once removed, so the thread row reads its PRs from here instead.
     */
    seenPullRequests?: NonNullable<RemoteProjectChat['pullRequests']>;
    /**
     * When this server first saw the thread's sandbox gone from its host (deleted,
     * not closed). Hosts list only sandboxes that still exist, so the chat's own
     * resolve mark goes with it: the thread counts as resolved from then on,
     * until the sandbox comes back (a new message revives it).
     */
    removedAt?: string;
    /** A project-scoped listing has confirmed that a stopped sandbox is gone. */
    removalVerified?: boolean;
    /**
     * When a follow-up from the parent chat reopened the thread after it was
     * resolved: a resolve mark on its chat from before then no longer stops reporting.
     */
    reopenedAt?: string;
}

/**
 * One finished run of a thread a chat started (or the thread's failed start),
 * to hand back to that chat. Read from the thread's host; never from the thread's own words about where to send it.
 */
export interface ThreadRunReport {
    projectId: string;
    /** The chat that started the thread, in `projectId`. */
    parentProcessId: string;
    link: RemoteProjectChat;
    /** The same run always has the same key. */
    key: string;
    /**
     * `waiting`: asks the user a question, or waits for a usage-limit retry.
     * `running`: a pull request event (opened, merged or closed), not a run result.
     */
    outcome: 'completed' | 'failed' | 'cancelled' | 'waiting' | 'running';
    /** A display-only wait notice, not the run's final result. */
    usageLimitRetry?: { firesAt: string; provider?: string };
    /** `waiting` on a question: the batch id of the question set (hosts that list it). */
    askBatchId?: string;
    /** The run's final reply, else its latest reply preview or start error. */
    summary: string;
    /** True when this is the first result delivered for the thread. */
    initial?: boolean;
    reason?: string;
    /** Durable identity of the server the thread's chat lives on, when known. */
    serverIdentity?: string;
    /** Pull requests the parent chat was already told about, with the state it heard. */
    knownPullRequests?: Array<{ url: string; state?: string }>;
}

/**
 * `reported`: the parent chat has it. `wait`: the parent is busy; try again later.
 * `retry`: delivery failed; try again a bounded number of times. `failed`: give up on this run (`reason` is shown).
 */
export type ThreadRunReportOutcome = { state: 'reported' } | { state: 'wait' | 'retry' | 'failed'; reason: string };

export interface RemoteProjectChatsOptions {
    dataDir: string;
    /**
     * Whether remote `serverId` pushes its sandbox changes over the event
     * channel now (connected, and new enough). Threads on such hosts are
     * reported on each push, and pulled only every minute as a backstop.
     */
    pushesChanges?: (serverId: string) => boolean;
    store: ProcessStore;
    remoteServers: RemoteServerSource;
    directory: Pick<WorkspaceDirectory, 'startRemoteChat'>;
    /** This server's durable identity, sent as the sandbox origin. */
    serverIdentity: string;
    /** Snapshot enabled plugins and Global skills for a remote sandbox. */
    pluginSnapshot?: (projectId: string) => Promise<{ snapshot: SandboxPluginSnapshot; skipped: string[] } | undefined>;
    /** This server's sandboxes, for projects that run on this computer. */
    sandboxes?: Pick<SandboxService, 'create' | 'get' | 'list' | 'applyToFolders' | 'remove'>;
    /** Queue a ChatService.CreateChat (`task`) chat body on this server; resolves to the process id. */
    enqueueLocalChat?: (taskSpec: Record<string, unknown>) => Promise<string>;
    scheduler?: BackgroundScheduler;
    /**
     * Hands a thread's finished run back to the chat that started it. Without
     * it, threads are not watched for results.
     */
    reportRun?: (report: ThreadRunReport) => Promise<ThreadRunReportOutcome>;
    /**
     * Called after each report pass with the parent chats (`threadParentKey`)
     * that still have a thread running or starting, so held results can be posted.
     */
    endReportPass?: (runningParents: ReadonlySet<string>) => Promise<void>;
    /** Each listing of a remote thread's chat (notifications diff them); local sandboxes are left out. */
    onRemoteChat?: (link: Pick<RemoteProjectChat, 'projectId' | 'id' | 'serverId'>, chat: SandboxChat) => void;
    /**
     * A project's thread links changed (a thread was started, moved on, or was
     * forgotten). The server signals dashboards so a new thread shows at once,
     * still preparing, instead of when its chat starts.
     */
    onLinksChanged?: (projectId: string) => void;
    fetchImpl?: typeof fetch;
    /** Calls a tool on a remote's `/mcp` (tests replace it). */
    callMcpTool?: (baseUrl: string, name: string, args: Record<string, unknown>) => Promise<unknown>;
    /**
     * Starts a sandbox thread on a remote over the event channel
     * (`thread.start`). Undefined when the remote did not take it (an older
     * remote without the channel or the handler).
     */
    peerThreads?: {
        start(serverIdentity: string, body: CreateSandboxRequest): Promise<SandboxInfo | undefined>;
    };
    /**
     * Reads a PR's state by URL. A removed sandbox no longer tracks its PRs, so
     * a thread's remembered open PRs are re-read with this (merged or closed ones never are).
     */
    pullRequestState?: (url: string) => Promise<SandboxPullRequestState>;
    now?: () => Date;
}

/** Least time between two state reads of one remembered PR of a removed sandbox. */
const KNOWN_PR_STATE_READ_MS = 60_000;

/** Label for sandboxes on this server. */
export const LOCAL_SANDBOX_LABEL = 'This computer';

/** Where a project's sandboxes live: a remote CoC server, or this one. */
interface SandboxHost {
    label: string;
    /** False while a remote is offline. */
    reachable: boolean;
    /** `copy` (one entry per repo) is honoured only by this server's own sandboxes. */
    create(body: { repos: SandboxRepoRequest[]; available?: SandboxRepoRequest[]; title: string; origin: { server: string; project: string }; environmentId?: string }, copy: Array<SandboxCopySource | undefined>): Promise<SandboxInfo | undefined>;
    get(id: string): Promise<SandboxInfo | undefined>;
    list(origin: string): Promise<SandboxInfo[]>;
    /** Queue a chat body; resolves to the process id. */
    startChat(taskSpec: Record<string, unknown>): Promise<string>;
    /** A chat's latest finished reply and error, for result reports. */
    readResult(workspaceId: string, chat: SandboxChat): Promise<{ reply: string; error?: string } | undefined>;
    /** True when the host answers that the chat does not exist (not a failed or slow read). */
    chatMissing?(workspaceId: string, processId: string): Promise<boolean>;
    /** Durable identity of the server the sandboxes live on, when known. */
    serverIdentity?: string;
    /**
     * Start a sandbox thread in one call: the host makes the sandbox and queues
     * `firstChat` once it is ready. Remotes reached through a tunnel do this over
     * their `/mcp` `send_message`; the others use `create` + `startChat`.
     */
    startThread?(body: CreateSandboxRequest): Promise<SandboxInfo | undefined>;
    /** Delete a removed or failed sandbox's chats and their data (`purge`); refused while it exists. */
    purge(id: string): Promise<void>;
    /** Base URL the dashboard reads chats from; absent for this server. */
    baseUrl?: string;
}

/**
 * The repos a new project sandbox checks out, and the ones it can add later:
 * the project's first writable repo (or its first repo) up front, the rest on demand.
 */
export function splitSandboxRepos(repos: SandboxRepoRequest[], preferred?: SandboxRepoRequest): { checkout: SandboxRepoRequest[]; available: SandboxRepoRequest[] } {
    const main = (preferred && repos.includes(preferred) ? preferred : undefined) ?? repos.find(repo => !repo.readOnly) ?? repos[0];
    return main ? { checkout: [main], available: repos.filter(repo => repo !== main) } : { checkout: [], available: [] };
}

/**
 * The project's own setup for one of its repos, by URL: the ignored files to
 * copy in from the project folder (local sandboxes only). Used when a sandbox
 * adds a repo on demand.
 */
export async function projectCopySource(store: ProcessStore, dataDir: string, projectId: string | undefined, url: string): Promise<SandboxCopySource | undefined> {
    const group = projectId ? readRepoGroup(dataDir, projectId) : undefined;
    if (!group) return undefined;
    const key = (u: string) => { const parsed = parseSandboxRepoUrl(u); return parsed.ok ? repoKey(parsed.value) : u.trim(); };
    const want = key(url);
    for (const ws of await store.getWorkspaces()) {
        if (!group.members.includes(ws.id) || !ws.remoteUrl || key(ws.remoteUrl) !== want) continue;
        const setup = group.sandboxSetup?.[ws.id];
        return setup?.copy && ws.rootPath ? { from: ws.rootPath, patterns: setup.copy } : undefined;
    }
    return undefined;
}

export class RemoteProjectChats {
    private readonly links: DocumentCollection<StoredLink>;
    private readonly fetchImpl: typeof fetch;
    private readonly now: () => Date;
    private advancing?: Promise<void>;
    private reporting?: Promise<void>;
    private lastReportAt = 0;
    private reportAgain = false;
    /** Per host and origin: the read in flight and the last good listing (see liveSandboxes). */
    /** Links whose chat the host confirmed missing; in memory, so a restart asks again. */
    private readonly lostChats = new Set<string>();
    /** When each remembered PR's state was last read (by URL), and the reads in flight. */
    private readonly knownPrReads = new Map<string, { at: number; read?: Promise<void> }>();
    private readonly listings = new Map<string, { read?: Promise<Map<string, SandboxInfo> | undefined>; last?: Map<string, SandboxInfo> }>();

    constructor(private readonly options: RemoteProjectChatsOptions) {
        this.links = new DocumentCollection<StoredLink>(options.store.getDatabase(), COLLECTION);
        this.fetchImpl = options.fetchImpl ?? fetch;
        this.now = options.now ?? (() => new Date());
        options.scheduler?.register({
            id: ADVANCE_JOB_ID,
            when: { every: ADVANCE_EVERY_MS },
            enabled: () => this.hasPending(),
            run: () => this.advance(),
        });
        options.scheduler?.register({
            id: REPORT_JOB_ID,
            when: { every: REPORT_EVERY_MS },
            enabled: () => this.hasWatched(),
            run: () => this.reportDue() ? this.report() : undefined,
        });
    }

    /** Store a link and tell dashboards the project's threads changed. */
    private putLink(projectId: string, id: string, link: StoredLink): void {
        this.links.put(projectId, id, link);
        this.linksChanged(projectId);
    }

    private linksChanged(projectId: string): void {
        try {
            this.options.onLinksChanged?.(projectId);
        } catch {
            // A signal is best effort: dashboards still re-read on their safety poll.
        }
    }

    /**
     * A new project thread (orchestrator or outside MCP client) in a sandbox, or
     * `undefined` when it runs in place instead: the project runs its chats in
     * its folders and names no repos or server (unless a sandbox is required),
     * or `mainWorkspaceId` is not one of the project's repos with a remote URL.
     */
    async startThread(projectId: string, request: StartRemoteProjectChatRequest, requireSandbox = false): Promise<RemoteProjectChat | undefined> {
        const group = readRepoGroup(this.options.dataDir, projectId);
        if (!group || !(group.runOn || request.repos || request.serverId || requireSandbox)) return undefined;
        const { mainWorkspaceId, ...rest } = request;
        if (requireSandbox && !group.runOn && !rest.serverId) rest.serverId = LOCAL_SANDBOX_SERVER_ID;
        const main = mainWorkspaceId && mainWorkspaceId !== projectId ? mainWorkspaceId : undefined;
        if (!main) return this.start(projectId, rest);
        if (rest.repos || !group.members.includes(main)) return undefined;
        const workspaces = await this.options.store.getWorkspaces();
        if (!workspaces.some(ws => ws.id === main && ws.remoteUrl?.trim())) return undefined;
        return this.start(projectId, { ...rest, mainWorkspaceId: main });
    }

    /** Create the remote sandbox and record the chat; the first message is queued once it is ready. */
    async start(projectId: string, request: StartRemoteProjectChatRequest): Promise<RemoteProjectChat> {
        const requestedAt = Date.now();
        const content = typeof request?.content === 'string' ? request.content.trim() : '';
        if (!content) throw new SandboxError(400, 'content is required');
        const mode = request.mode === 'ask' ? 'ask' : 'autopilot';

        const group = readRepoGroup(this.options.dataDir, projectId);
        if (!group) throw new SandboxError(404, 'Project not found');
        const serverId = request.serverId?.trim() || group.runOn?.serverId;
        if (!serverId) throw new SandboxError(400, 'This project runs its chats in the project folder, not in sandboxes');
        const host = this.host(serverId);
        if (!host) throw new SandboxError(409, request.serverId ? `Server '${serverId}' is not registered` : 'The remote server this project runs on is not registered any more');
        if (!host.reachable) throw new SandboxError(409, `${host.label} is offline`);

        const workspaces = new Map((await this.options.store.getWorkspaces()).map(ws => [ws.id, ws]));
        // Environments are this server's own: a remote host gets none (its setup comes from sandboxSetup).
        const environmentId = serverId === LOCAL_SANDBOX_SERVER_ID ? group.environmentId : undefined;
        const environment = environmentId ? await new EnvironmentStore(this.options.dataDir).get(environmentId) : undefined;
        const repos: SandboxRepoRequest[] = [];
        const copy: Array<SandboxCopySource | undefined> = [];
        // Folders with no remote stay on this computer: the thread is told they are not in its sandbox.
        const folders: string[] = [];
        // The member repo the caller named, checked out first.
        let mainIndex: number | undefined;
        // Explicit repos are URLs only; the manager validates them. Otherwise the project's members.
        for (const repo of request.repos ?? []) {
            repos.push({ url: repo.url, ...(repo.baseRef ? { baseRef: repo.baseRef } : {}), ...(repo.readOnly ? { readOnly: true } : {}) });
            copy.push(undefined);
        }
        for (const memberId of request.repos?.length ? [] : group.members) {
            const ws = workspaces.get(memberId);
            const url = ws?.remoteUrl?.trim();
            if (!url) {
                folders.push(ws?.name ?? memberId);
                continue;
            }
            const setup = group.sandboxSetup?.[memberId];
            const branch = group.remoteRepos?.find(e => e.workspaceId === memberId)?.branch;
            if (memberId === request.mainWorkspaceId) mainIndex = repos.length;
            repos.push({
                url,
                ...(branch ? { baseRef: branch } : {}),
                ...(group.readOnlyMembers?.includes(memberId) ? { readOnly: true } : {}),
                ...(setup?.command ? { setupCommand: setup.command } : {}),
            });
            const copyPatterns = setup?.copy ?? environment?.repos[environmentRepoKey(url)]?.copy;
            copy.push(copyPatterns?.length && ws?.rootPath ? { from: ws.rootPath, patterns: copyPatterns } : undefined);
        }
        // Repos the project names by URL with no checkout on this computer: the sandbox clones them itself.
        for (const entry of request.repos?.length ? [] : group.remoteRepos ?? []) {
            if (entry.workspaceId) continue;
            repos.push({ url: entry.url, ...(entry.branch ? { baseRef: entry.branch } : {}), ...(entry.readOnly ? { readOnly: true } : {}) });
            copy.push(undefined);
        }
        if (repos.length === 0) {
            throw new SandboxError(400, folders.length > 0
                ? `Folders stay on this computer, so a sandbox needs a repo with a remote URL. This project has only: ${folders.join(', ')}`
                : 'Add a repo to the project first');
        }
        // Only the main repo is checked out up front; the chat adds the others when it needs them.
        const { checkout, available } = splitSandboxRepos(repos, mainIndex === undefined ? undefined : repos[mainIndex]);
        const checkoutCopy = checkout.map(repo => copy[repos.indexOf(repo)]);

        // A thread that names no model gets the project's default thread model.
        // Auto routing leaves the provider open but keeps the tier, as in-place
        // threads do: without it the chat runs the provider's unnamed default
        // model, and Copilot then refuses image attachments.
        const preset = !request.provider && !request.model && !request.effortTier ? group.models?.threads : undefined;
        if (preset) {
            request = {
                ...request,
                ...(preset.provider && !preset.autoProviderRouting ? { provider: preset.provider } : {}),
                ...(preset.effortTier ? { effortTier: preset.effortTier }
                    : preset.model && !preset.autoProviderRouting ? { model: preset.model, reasoningEffort: preset.reasoningEffort } : {}),
            };
        }
        const title = (request.title?.trim() || content.split('\n')[0]).slice(0, 80);
        const linkId = `rc${randomBytes(6).toString('hex')}`;
        // Uploads the message names, and the project's pinned files, go to another server's thread with its first message.
        const images = await resolveChatImages(this.options.store, request.parentProcessId, request.imageIds ?? []);
        if ('error' in images) throw new SandboxError(400, images.error);
        const imageIds = images.attachments.length > 0 ? [...new Set(request.imageIds!)] : undefined;
        const forwardPaths = serverId === LOCAL_SANDBOX_SERVER_ID ? []
            : [...findLocalAttachmentPaths(content), ...pinnedProjectFilePaths(this.options.dataDir, projectId, group.pinnedFiles)];
        // Files pinned from the project's repos, named by repo: the sandbox checks the repos out at its own paths.
        const repoPins = group.repoPins
            ? (await listProjectContext(this.options.dataDir, this.options.store, projectId) ?? [])
                .filter(item => item.url)
                .flatMap(item => (item.pinnedFiles ?? []).map(pin => `- ${item.name}: ${pin}`))
            : [];
        const instructions = [
            folders.length > 0 ? `These project folders stay on the project's computer and are not in this sandbox: ${folders.join(', ')}.` : '',
            repoPins.length > 0 ? `Pinned repo files (read them before you start):\n${repoPins.join('\n')}` : '',
            group.instructions ?? '',
        ].filter(Boolean).join('\n\n');
        const origin = { server: this.options.serverIdentity, project: projectId, ...(instructions ? { instructions } : {}) };
        let attachmentWarning: string | undefined;
        const firstChat = (): CreateSandboxRequest['firstChat'] => {
            const prepared = prepareFirstMessageAttachments(content, { paths: forwardPaths, images: images.attachments, attachments: request.attachments });
            attachmentWarning = attachmentOmissionWarning(prepared.omissions);
            return {
                content: prepared.content, mode,
                ...(request.autoCompact ? { autoCompact: request.autoCompact } : {}),
                ...(request.provider ? { provider: request.provider } : {}),
                ...(request.model ? { model: request.model } : {}),
                ...(typeof request.reasoningEffort === 'string' && request.reasoningEffort ? { reasoningEffort: request.reasoningEffort } : {}),
                ...(typeof request.effortTier === 'string' && request.effortTier ? { effortTier: request.effortTier } : {}),
                ...(prepared.attachments.length > 0 ? { attachments: prepared.attachments } : {}),
            };
        };
        const pluginSnapshot = serverId === LOCAL_SANDBOX_SERVER_ID ? undefined : await this.options.pluginSnapshot?.(projectId);
        let sandbox: SandboxInfo | undefined;
        try {
            // Another server gets a copy of the project's own MCP servers and skills; a local sandbox reads them live.
            const projectExtensions = serverId === LOCAL_SANDBOX_SERVER_ID ? undefined
                : await projectExtensionsForSandbox(this.options.store, this.options.dataDir, projectId).catch(() => undefined);
            const createBody = {
                repos: checkout, ...(available.length > 0 ? { available } : {}), title, origin,
                ...(environment ? { environmentId: environment.id } : {}), ...(projectExtensions ? { projectExtensions } : {}),
                ...(pluginSnapshot ? { pluginSnapshot: pluginSnapshot.snapshot } : {}),
            };
            sandbox = host.startThread
                ? await host.startThread({ ...createBody, requestId: linkId, firstChat: firstChat() })
                : await host.create(createBody, checkoutCopy);
        } catch (error) {
            // This server's own limit and validation errors keep their status.
            if (error instanceof SandboxError) throw error;
            throw new SandboxError(502, `${host.label} did not create a sandbox: ${error instanceof Error ? error.message : String(error)}`);
        }
        if (!sandbox?.id || !sandbox.workspaceId) throw new SandboxError(502, `${host.label} returned no sandbox`);

        const stamp = this.now().toISOString();
        const link: StoredLink = {
            id: linkId,
            projectId,
            serverId,
            sandboxId: sandbox.id,
            workspaceId: sandbox.workspaceId,
            title,
            state: 'preparing',
            branch: sandbox.branch,
            sandboxStatus: sandbox.status,
            createdAt: stamp,
            updatedAt: stamp,
            ...(attachmentWarning ? { attachmentWarning } : {}),
            ...(pluginSnapshot?.skipped.length ? { skillSnapshotWarning: `Skipped unavailable auto-detected skills: ${pluginSnapshot.skipped.join('; ')}.` } : {}),
            // From the request to here: mostly the host making its sandbox record.
            recordMs: Math.max(0, Date.now() - requestedAt),
            ...(request.parentProcessId ? { parentProcessId: request.parentProcessId } : {}),
            // Only new threads a chat starts report back; older links are never backfilled.
            ...(request.parentProcessId && this.options.reportRun ? { report: { state: 'watching' as const } } : {}),
            startRequest: {
                content, mode,
                ...(request.autoCompact ? { autoCompact: request.autoCompact } : {}),
                ...(request.provider ? { provider: request.provider } : {}),
                ...(request.model ? { model: request.model } : {}),
                ...(request.reasoningEffort ? { reasoningEffort: request.reasoningEffort } : {}),
                ...(request.effortTier ? { effortTier: request.effortTier } : {}),
                ...(request.title ? { title: request.title } : {}),
                ...(request.parentProcessId ? { parentProcessId: request.parentProcessId } : {}),
                ...(request.repos ? { repos: request.repos } : {}),
                ...(request.mainWorkspaceId ? { mainWorkspaceId: request.mainWorkspaceId } : {}),
                serverId,
            },
            ...(host.startThread ? { firstChatOnHost: true } : { pending: {
                content, mode,
                ...(request.attachments?.length ? { attachments: request.attachments } : {}),
                ...(request.autoCompact ? { autoCompact: request.autoCompact } : {}),
                ...(request.provider ? { provider: request.provider } : {}),
                ...(request.model ? { model: request.model } : {}),
                ...(typeof request.reasoningEffort === 'string' && request.reasoningEffort ? { reasoningEffort: request.reasoningEffort } : {}),
                ...(typeof request.effortTier === 'string' && request.effortTier ? { effortTier: request.effortTier } : {}),
                ...(forwardPaths.length > 0 ? { attachmentPaths: forwardPaths } : {}),
                ...(imageIds ? { imageIds } : {}),
            } }),
        };
        this.putLink(projectId, link.id, link);
        void this.advance();
        return publicLink(link, host.label);
    }

    /** The project's remote chats, newest first, refreshed from each reachable remote. */
    async list(projectId: string): Promise<RemoteProjectChat[]> {
        const links = this.links.list(projectId);
        const byServer = new Map<string, StoredLink[]>();
        for (const link of links) byServer.set(link.serverId, [...(byServer.get(link.serverId) ?? []), link]);

        const out: RemoteProjectChat[] = [];
        // Every host at once: a slow remote no longer delays the others.
        const listed = await Promise.all([...byServer].map(async ([serverId, serverLinks]) => {
            const host = this.host(serverId);
            const listing = host?.reachable ? await this.liveSandboxes(serverId, host, `${this.options.serverIdentity}:${projectId}`, projectId) : undefined;
            // Still listing a reachable host for the first time: its rows keep their last known state
            // and stay online; dashboards are signalled when the listing lands.
            const pending = listing === PENDING;
            return { serverLinks, host, live: pending ? undefined : listing, pending };
        }));
        for (const { serverLinks, host, live, pending } of listed) {
            for (const stored of serverLinks) {
                const sandbox = live?.get(stored.sandboxId);
                let tracked = live ? this.trackRemoval(stored, sandbox) : stored;
                if (sandbox && sandbox.status !== 'removed' && tracked.removalVerified
                    && tracked.report?.state === 'stopped' && tracked.report.reason === REMOVED_REASON) {
                    const { removalVerified: _verified, ...rest } = tracked;
                    tracked = rest;
                    this.putLink(projectId, tracked.id, tracked);
                }
                const chat = sandbox?.chats?.find(c => c.processId === tracked.processId);
                const lost = !chat && sandbox && host ? await this.isChatLost(tracked, sandbox, host) : false;
                // Offline, the row keeps the chat's last listed state instead of looking busy.
                const known = !live ? tracked : chat ? this.rememberChat(tracked, chat) : withoutKnownChat(tracked);
                const link = sandbox ? this.rememberPullRequests(known, sandbox) : known;
                if (live) this.refreshKnownPullRequests(link, sandbox);
                const pullRequests = knownPullRequestsOf(link);
                out.push({
                    ...publicLink(link, host?.label),
                    ...(lost ? { chatStatus: 'failed', chatLost: true, error: chatLostReason(tracked, host?.label), ...(tracked.startRequest ? { brief: tracked.startRequest.content } : {}) } : {}),
                    online: live !== undefined || pending,
                    ...(live && host?.baseUrl ? { baseUrl: host.baseUrl } : {}),
                    ...(pullRequests.length > 0 ? { pullRequests } : {}),
                    ...(sandbox ? { sandboxStatus: sandbox.status, branch: sandbox.branch, ...keptBranchesOf(sandbox), ...(sandbox.unpushedCommits ? { unpushedCommits: sandbox.unpushedCommits } : {}), ...setupFailuresOf(sandbox), ...(sandbox.available?.length ? { availableRepos: sandbox.available.map(r => r.name) } : {}) } : live ? { sandboxStatus: 'removed' as const } : {}),
                    ...(chat ? {
                        chatStatus: chat.status,
                        ...(chat.title ? { title: chat.title } : {}),
                        ...(chat.activityAt ? { activityAt: chat.activityAt } : {}),
                        ...(chat.pendingAskUserCount ? { pendingAskUserCount: chat.pendingAskUserCount } : {}),
                        ...(chat.openDecisionCount ? { openDecisionCount: chat.openDecisionCount } : {}),
                        ...(chat.needsYouNote ? { needsYouNote: chat.needsYouNote } : {}),
                        ...(chat.lastReplyPreview ? { lastReplyPreview: chat.lastReplyPreview } : {}),
                        ...(chat.liveStatus ? { liveStatus: chat.liveStatus } : {}),
                        ...(chat.lastOutputAt ? { lastOutputAt: chat.lastOutputAt } : {}),
                        ...(chat.resolvedAt ? { resolvedAt: chat.resolvedAt } : {}),
                        ...(chat.usageLimitRetryAt ? { usageLimitRetryAt: chat.usageLimitRetryAt } : {}),
                        ...(chat.artifacts?.length ? { artifacts: chat.artifacts } : {}),
                        ...(chat.startedAt ? { chatStartedAt: chat.startedAt } : {}),
                    } : {}),
                    ...(sandbox?.startup ? { startup: sandbox.startup } : {}),
                    ...otherChatsOf(sandbox, link.processId),
                });
            }
        }
        return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    }

    /**
     * A host's sandboxes for one origin, by id; undefined when the host can't
     * be listed. Concurrent callers share one read. Once a host has answered,
     * a read slower than {@link LISTING_WAIT_MS} returns the last answer and
     * keeps going in the background to refresh it. A host never listed yet
     * (e.g. after a restart) that takes longer answers {@link PENDING} and
     * signals `projectId`'s dashboards when its listing lands, instead of
     * holding the thread list for up to {@link REQUEST_TIMEOUT_MS}.
     */
    private liveSandboxes(serverId: string, host: SandboxHost, origin: string, projectId: string): Promise<Map<string, SandboxInfo> | undefined | typeof PENDING> {
        const key = `${serverId}\u0000${origin}`;
        let entry = this.listings.get(key);
        if (!entry) {
            entry = {};
            this.listings.set(key, entry);
        }
        const current = entry;
        current.read ??= host.list(origin)
            .then(sandboxes => {
                const live = new Map(sandboxes.map(sb => [sb.id, sb] as const));
                current.last = live;
                return live;
            }, () => {
                current.last = undefined;
                return undefined;
            })
            .finally(() => { current.read = undefined; });
        const read = current.read;
        const last = current.last;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let late = false;
        const stale = new Promise<Map<string, SandboxInfo> | typeof PENDING>(resolve => {
            timer = setTimeout(() => {
                late = true;
                resolve(last ?? PENDING);
            }, LISTING_WAIT_MS);
            timer.unref?.();
        });
        if (!last) {
            // First listing ran late: re-read the thread list once it lands.
            void read.then(() => { if (late) this.linksChanged(projectId); });
        }
        return Promise.race([read, stale]).finally(() => clearTimeout(timer));
    }

    /**
     * The project thread whose finished runs go back to `parentProcessId`, when
     * the chat `processId` in `workspaceId` on `serverId` is one. Called as
     * that chat sends the thread a follow-up: a thread that stopped reporting
     * because it was resolved is reopened by it, so it is watched again. Reads
     * stored links only, so it never waits on a host.
     */
    reportingThread(projectId: string, target: { serverId: string; workspaceId: string; processId: string; parentProcessId: string }): string | undefined {
        const link = this.links.list(projectId).find(l => l.serverId === target.serverId && l.workspaceId === target.workspaceId
            && l.processId === target.processId && l.parentProcessId === target.parentProcessId);
        if (!link) return undefined;
        if (link.report?.state === 'stopped' && link.report.reason === RESOLVED_REASON && !link.removedAt) {
            const { reportRetry: _retry, reportReadRetry: _readRetry, ...rest } = link;
            this.links.put(projectId, link.id, { ...rest, report: { state: 'watching' }, reopenedAt: this.now().toISOString() });
            this.linksChanged(projectId);
            return link.id;
        }
        return isWatched(link) ? link.id : undefined;
    }

    /**
     * The thread of `projectId` running in sandbox `sandboxId` on the remote
     * whose server identity is `serverIdentity`, with that host's identity
     * checked against the registered remote. Reads stored links only. The
     * event channel uses it to accept a message only from a thread's own host.
     */
    threadOnPeer(projectId: string, sandboxId: string, serverIdentity: string): { id: string; serverId: string; workspaceId: string; processId?: string; title: string } | undefined {
        const link = this.links.list(projectId).find(l => l.sandboxId === sandboxId && l.serverId !== LOCAL_SANDBOX_SERVER_ID);
        if (!link || this.peerIdentity(link.serverId) !== serverIdentity) return undefined;
        return { id: link.id, serverId: link.serverId, workspaceId: link.workspaceId, ...(link.processId ? { processId: link.processId } : {}), title: link.title };
    }

    /** The server identity of registered remote `serverId` (as its last health check saw it). */
    peerIdentity(serverId: string): string | undefined {
        return this.options.remoteServers.list().find(s => s.id === serverId)?.serverIdentity;
    }

    /** A thread of `projectId` on another server, by its chat id there. Reads stored links only. */
    remoteThread(projectId: string, target: { processId: string; serverId?: string; workspaceId?: string }): { serverId: string; workspaceId: string; processId: string } | undefined {
        const link = this.links.list(projectId).find(l => l.processId === target.processId && l.serverId !== LOCAL_SANDBOX_SERVER_ID
            && (target.serverId === undefined || l.serverId === target.serverId)
            && (target.workspaceId === undefined || l.workspaceId === target.workspaceId));
        return link?.processId && link.workspaceId ? { serverId: link.serverId, workspaceId: link.workspaceId, processId: link.processId } : undefined;
    }

    /**
     * Where a sandbox thread on a remote server lives, by its chat id on that
     * host (or the link's id): the host's URL and the chat id there.
     * Undefined for unknown chats, sandboxes on this server, and remotes that
     * are not registered or have no URL right now. Reads links only.
     */
    remoteChatHost(chatId: string): { baseUrl: string; chatId: string } | undefined {
        for (const projectId of this.links.listWorkspaceIds()) {
            const link = this.links.list(projectId).find(l => l.processId === chatId || l.id === chatId);
            if (!link?.processId || link.serverId === LOCAL_SANDBOX_SERVER_ID) continue;
            const baseUrl = this.options.remoteServers.list().find(s => s.id === link.serverId)?.effectiveUrl;
            if (baseUrl) return { baseUrl, chatId: link.processId };
        }
        return undefined;
    }

    /**
     * Bring a local sandbox chat's work into the project's own folders: each
     * sandbox repo goes to the member folder with the same repo URL.
     */
    async apply(projectId: string, chatId: string, request: ApplySandboxRequest = {}): Promise<SandboxApplyResult[]> {
        const link = this.links.get(projectId, chatId);
        if (!link) throw new SandboxError(404, 'Chat not found');
        if (link.serverId !== LOCAL_SANDBOX_SERVER_ID || !this.options.sandboxes) {
            throw new SandboxError(400, 'Only chats in sandboxes on this computer can be applied to its folders');
        }
        const sandbox = await this.options.sandboxes.get(link.sandboxId);
        if (!sandbox) throw new SandboxError(404, 'The sandbox was removed');
        const group = readRepoGroup(this.options.dataDir, projectId);
        const workspaces = new Map((await this.options.store.getWorkspaces()).map(ws => [ws.id, ws]));
        const byKey = new Map<string, { name: string; path: string }>();
        for (const memberId of group?.members ?? []) {
            const ws = workspaces.get(memberId);
            const parsed = parseSandboxRepoUrl(ws?.remoteUrl);
            if (ws?.rootPath && parsed.ok && !byKey.has(repoKey(parsed.value))) byKey.set(repoKey(parsed.value), { name: ws.name, path: ws.rootPath });
        }
        const folders = new Map<string, { name: string; path: string }>();
        for (const repo of sandbox.repos) {
            const parsed = parseSandboxRepoUrl(repo.url);
            const folder = parsed.ok ? byKey.get(repoKey(parsed.value)) : undefined;
            if (folder) folders.set(repo.name, folder);
        }
        return this.options.sandboxes.applyToFolders(link.sandboxId, folders, { mode: request.mode === 'merge' ? 'merge' : 'squash' });
    }

    /**
     * Forget a link. When its sandbox is gone (deleted, or never made) and no
     * other link points at it, the host also deletes the sandbox's chats and
     * their data, which nothing can reach any more. A live or closed sandbox,
     * or an offline host, is left alone.
     */
    async remove(projectId: string, id: string): Promise<boolean> {
        const link = this.links.get(projectId, id);
        if (!link) return false;
        this.links.delete(projectId, id);
        this.linksChanged(projectId);
        await this.purgeOrphan(link).catch(() => undefined);
        return true;
    }

    /**
     * Start a lost thread again with the options it first started with (provider,
     * model, effort, mode, parent chat), then forget the lost link.
     */
    async restart(projectId: string, id: string): Promise<RemoteProjectChat> {
        const link = this.links.get(projectId, id);
        if (!link) throw new SandboxError(404, 'Remote chat not found');
        if (!link.startRequest) throw new SandboxError(409, 'This thread has no saved brief to start again');
        const started = await this.start(projectId, { ...link.startRequest });
        await this.remove(projectId, id);
        return started;
    }

    private async purgeOrphan(link: StoredLink): Promise<void> {
        const host = this.host(link.serverId);
        if (!host?.reachable) return;
        const shared = this.links.listWorkspaceIds().some(projectId =>
            this.links.list(projectId).some(other => other.serverId === link.serverId && other.sandboxId === link.sandboxId));
        // The host refuses (409) while the sandbox still exists, so a live or closed one is never touched.
        if (!shared) await host.purge(link.sandboxId);
    }

    /** Move every preparing link forward once. Safe to call concurrently. */
    advance(): Promise<void> {
        this.advancing ??= this.advanceOnce().finally(() => { this.advancing = undefined; });
        return this.advancing;
    }

    /** Whether any link is still preparing. False when the store can't be read (e.g. the database closed on shutdown). */
    hasPending(): boolean {
        try {
            return this.links.listWorkspaceIds().some(projectId => this.links.list(projectId).some(link => link.state === 'preparing'));
        } catch {
            return false;
        }
    }

    /**
     * Hand each watched thread's newly finished run back to the chat that
     * started it, once. Pulls each host's sandbox listing (the host never calls
     * back), so it survives restarts and works the same for local and remote
     * sandboxes. Safe to call concurrently.
     */
    report(): Promise<void> {
        if (this.reporting) {
            // A change pushed mid-pass may come after its host was read: read again after.
            this.reportAgain = true;
            return this.reporting;
        }
        this.reporting = this.reportOnce().finally(() => {
            this.reporting = undefined;
            if (this.reportAgain) {
                this.reportAgain = false;
                void this.report();
            }
        });
        return this.reporting;
    }

    /**
     * Whether the timed pull should run now: always while some watched thread's
     * host does not push its changes (local sandboxes, older or disconnected
     * remotes), else once a minute.
     */
    reportDue(): boolean {
        if (this.now().getTime() - this.lastReportAt >= REPORT_BACKSTOP_MS) return true;
        const pushes = this.options.pushesChanges;
        if (!pushes) return true;
        try {
            return this.links.listWorkspaceIds().some(projectId => this.links.list(projectId).some(link =>
                needsRemovalCheck(link) || ((isWatched(link) || !!link.reportPendingRuns?.length)
                    && (link.serverId === LOCAL_SANDBOX_SERVER_ID || !pushes(link.serverId)))));
        } catch {
            return true;
        }
    }

    /** Whether any thread's results still go back to a chat. False when the store can't be read. */
    hasWatched(): boolean {
        if (!this.options.reportRun) return false;
        try {
            return this.links.listWorkspaceIds().some(projectId =>
                this.links.list(projectId).some(link => isWatched(link) || needsRemovalCheck(link) || !!link.reportPendingRuns?.length));
        } catch {
            return false;
        }
    }

    private async reportOnce(): Promise<void> {
        if (!this.options.reportRun) return;
        this.lastReportAt = this.now().getTime();
        // One listing per host and project per pass, shared by its threads.
        const listings = new Map<string, Promise<Map<string, SandboxInfo> | undefined>>();
        // Parent chats with a thread still starting or running (or not readable this pass).
        const running = new Set<string>();
        for (const projectId of this.links.listWorkspaceIds()) {
            for (let link of this.links.list(projectId)) {
                if (!isWatched(link) && link.reportPendingRuns?.length) {
                    for (const pending of link.reportPendingRuns) await this.deliverStoppedRun(link, pending);
                    link = this.links.get(projectId, link.id) ?? link;
                }
                if (!isWatched(link) && !needsRemovalCheck(link)) continue;
                try {
                    if (await this.reportLink(link, listings) === 'running' && link.parentProcessId) {
                        running.add(threadParentKey(link.projectId, link.parentProcessId));
                    }
                } catch (error) {
                    console.error(`[remote-project-chats] Could not report thread ${link.id}:`, error);
                }
            }
        }
        try {
            await this.options.endReportPass?.(running);
        } catch (error) {
            console.error('[remote-project-chats] Could not post held thread results:', error);
        }
    }

    /** Reports the link's finished run; `'running'` when its thread is still starting, running or unreadable. */
    private async reportLink(link: StoredLink, listings: Map<string, Promise<Map<string, SandboxInfo> | undefined>>): Promise<'running' | void> {
        const host = this.host(link.serverId);
        if (link.state === 'failed' || link.state === 'uncertain') {
            return this.deliverRun(link, {
                key: `start:${link.state}`,
                outcome: 'failed',
                summary: link.error ?? 'The thread did not start.',
                ...(link.state === 'uncertain' ? { reason: 'Its first message may or may not have been queued. Check the thread before starting it again.' } : {}),
                serverIdentity: host?.serverIdentity,
            });
        }
        if (!host) return this.stopWatching(link, 'The server this thread runs on is not registered any more.');
        if (!host.reachable || !link.processId) return 'running';
        const listingKey = `${link.serverId}\u0000${link.projectId}`;
        let listing = listings.get(listingKey);
        if (!listing) {
            listing = host.list(`${this.options.serverIdentity}:${link.projectId}`)
                .then(sandboxes => new Map(sandboxes.map(sb => [sb.id, sb])), () => undefined);
            listings.set(listingKey, listing);
        }
        const live = await listing;
        if (!live) return 'running'; // Offline or failing: try again next pass.
        const sandbox = live.get(link.sandboxId);
        const recovering = needsRemovalCheck(link);
        if (!sandbox || sandbox.status === 'removed') {
            if (recovering) {
                const current = this.links.get(link.projectId, link.id);
                if (current && needsRemovalCheck(current)) this.links.put(link.projectId, link.id, { ...current, removalVerified: true });
                return;
            }
            this.trackRemoval(link, sandbox);
            return this.stopWatching(link, REMOVED_REASON);
        }
        const chat = sandbox.chats?.find(c => c.processId === link.processId);
        if (recovering) {
            const current = this.links.get(link.projectId, link.id);
            if (!current || !needsRemovalCheck(current)) return;
            const tracked = this.trackRemoval(current, sandbox);
            const { removalVerified: _verified, ...rest } = tracked;
            if (chat?.resolvedAt && !(tracked.reopenedAt && Date.parse(chat.resolvedAt) <= Date.parse(tracked.reopenedAt))) {
                this.putLink(link.projectId, link.id, { ...rest, report: { ...tracked.report!, state: 'stopped', reason: RESOLVED_REASON } });
                return;
            }
            link = { ...rest, report: tracked.report?.reportedAt && tracked.reportKey
                ? { state: 'reported', reportedAt: tracked.report.reportedAt }
                : { state: 'watching' } };
            this.putLink(link.projectId, link.id, link);
        }
        if (!chat) {
            if (!await this.isChatLost(link, sandbox, host)) return 'running';
            return this.deliverRun(link, {
                key: `lost:${link.processId}`,
                outcome: 'failed',
                summary: chatLostReason(link, host.label),
                serverIdentity: host.serverIdentity,
            }, sandbox);
        }
        this.noteRemoteChat(link, chat);
        // A resolve mark from before a follow-up reopened the thread lasts only until that follow-up runs.
        if (chat.resolvedAt && !(link.reopenedAt && Date.parse(chat.resolvedAt) <= Date.parse(link.reopenedAt))) {
            // Deliver visible terminal changes even after the grace window, including while the parent is busy.
            if (await this.reportPullRequestEvent(link, sandbox, host.serverIdentity, true) === 'pending') return;
            const current = this.links.get(link.projectId, link.id);
            const listed = pullRequestsOf(sandbox).pullRequests ?? [];
            if (this.now().getTime() < Date.parse(chat.resolvedAt) + RESOLVED_PR_GRACE_MS
                && current?.reportPullRequests?.some(known =>
                    (known.state === undefined || known.state === 'open' || known.state === 'draft')
                    && listed.some(pr => pr.url === known.url
                        && (pr.state === undefined || pr.state === 'open' || pr.state === 'draft')))) return;
            return this.stopWatching(link, RESOLVED_REASON);
        }
        // A thread waiting on the user's answer is reported once per question set, and
        // does not hold back other threads' results. ask_user posts its card and the
        // run usually ends right after, so a finished run with open questions waits too.
        const asked = chat.status === 'cancelled' ? 0 : chat.pendingAskUserCount ?? 0;
        if (asked) {
            // One report per question set: hosts before the batch id fall back to the run and count.
            const key = chat.pendingAskUserBatchId ? `ask:${chat.pendingAskUserBatchId}` : `ask:${chat.endTime ?? ''}:${asked}`;
            // Kept on the link (deliverRun keeps it), so the run that asked is not reported again once answered.
            if (link.reportedAskEnd !== (chat.endTime ?? '')) {
                link = { ...link, reportedAskEnd: chat.endTime ?? '' };
                this.links.put(link.projectId, link.id, link);
            }
            return this.deliverRun(link, {
                key,
                outcome: 'waiting',
                ...(chat.pendingAskUserBatchId ? { askBatchId: chat.pendingAskUserBatchId } : {}),
                summary: chat.lastReplyPreview ?? '',
                reason: `Waiting for the user's answer to ${asked === 1 ? 'a question' : `${asked} questions`} in the thread.`,
                serverIdentity: host.serverIdentity,
            }, sandbox);
        }
        if (!TERMINAL_CHAT_STATUSES.has(chat.status)) {
            // A PR opened mid-run reaches the parent now, not when the run ends.
            await this.reportPullRequestEvent(link, sandbox, host.serverIdentity);
            return 'running';
        }
        // The run that asked was reported as waiting: its answer starts the next run, and a
        // set the user skipped adds nothing to tell. Older hosts' keys can't tell, so they report it.
        if (chat.status === 'completed' && link.reportKey?.startsWith('ask:') && link.reportedAskEnd === (chat.endTime ?? '')) {
            await this.reportPullRequestEvent(link, sandbox, host.serverIdentity);
            return;
        }
        if (chat.status === 'failed' && chat.usageLimitRetryAt) {
            await this.deliverRun(link, {
                key: `limit:${chat.endTime ?? chat.activityAt ?? chat.usageLimitRetryAt}`,
                outcome: 'waiting',
                summary: '',
                usageLimitRetry: { firesAt: chat.usageLimitRetryAt, provider: chat.usageLimitProvider },
                serverIdentity: host.serverIdentity,
            }, sandbox);
            return 'running';
        }
        // A restart cut this run off and its host retries it: not the run's outcome yet.
        if (chat.status === 'failed' && chat.restartResumeAt) return 'running';
        // endTime is set once per finished run; older hosts only report activity.
        const key = `run:${chat.status}:${chat.endTime ?? chat.activityAt ?? ''}`;
        if (key === link.reportKey || link.reportRecoveredKeys?.includes(key)) {
            // The run was reported: a PR that merges or closes later is news of its own.
            await this.reportPullRequestEvent(link, sandbox, host.serverIdentity);
            return;
        }
        const result = await host.readResult(sandbox.workspaceId, chat).catch(() => undefined);
        const current = this.links.get(link.projectId, link.id);
        if (!current || !isWatched(current)) return;
        if (!result) {
            const attempts = Math.min(MAX_RESULT_READ_ATTEMPTS,
                (current.reportReadRetry?.key === key ? current.reportReadRetry.attempts : 0) + 1);
            this.links.put(link.projectId, link.id, { ...current, reportReadRetry: { key, attempts } });
            if (attempts < MAX_RESULT_READ_ATTEMPTS) return;
        } else if (current.reportReadRetry) {
            const { reportReadRetry: _readRetry, ...rest } = current;
            this.links.put(link.projectId, link.id, rest);
        }
        const pullRequests = pullRequestsOf(sandbox).pullRequests ?? [];
        const isInitial = !hasHandledThreadResult(current);
        const hasSetupFailures = setupFailuresOf(sandbox).setupFailures?.length;
        if (chat.status === 'completed' && !isInitial && result && result.reply.trim() === '' && !result.error
            && !hasSetupFailures && !pullRequestsChanged(pullRequests, current.reportPullRequests)) {
            this.suppressRun(current, key, pullRequests);
            return;
        }
        return this.deliverRun(link, {
            key,
            initial: isInitial,
            outcome: chat.status as ThreadRunReport['outcome'],
            summary: result ? result.reply : chat.lastReplyPreview ?? '',
            ...(!result ? { reason: 'Could not verify the final reply after three reads; summary uses the listed run preview.' }
                : chat.status === 'failed' && result.error ? { reason: result.error } : {}),
            serverIdentity: host.serverIdentity,
        }, sandbox);
    }

    private async deliverRun(
        link: StoredLink,
        run: Pick<ThreadRunReport, 'key' | 'outcome' | 'summary' | 'reason' | 'serverIdentity' | 'usageLimitRetry' | 'initial' | 'askBatchId'>,
        sandbox?: SandboxInfo,
    ): Promise<void> {
        if (run.key === link.reportKey || link.reportRecoveredKeys?.includes(run.key)) return;
        const hostLabel = this.host(link.serverId)?.label;
        const report: ThreadRunReport = {
            projectId: link.projectId,
            parentProcessId: link.parentProcessId!,
            link: {
                ...publicLink(link, hostLabel),
                ...(sandbox ? { branch: sandbox.branch, ...keptBranchesOf(sandbox), sandboxStatus: sandbox.status, ...pullRequestsOf(sandbox) } : {}),
            },
            ...run,
            ...(link.reportPullRequests?.length ? { knownPullRequests: link.reportPullRequests.map(({ url, state }) => ({ url, ...(state ? { state } : {}) })) } : {}),
            ...(link.attachmentWarning ? { reason: [link.attachmentWarning, run.reason].filter(Boolean).join('\n') } : {}),
        };
        let outcome: ThreadRunReportOutcome;
        try {
            outcome = await this.options.reportRun!(report);
        } catch (error) {
            outcome = { state: 'retry', reason: error instanceof Error ? error.message : String(error) };
        }
        // Re-read: the link may have been removed or advanced while delivering.
        const current = this.links.get(link.projectId, link.id);
        if (!current || !isWatched(current)) return;
        if (outcome.state === 'wait') {
            const pending = current.reportPendingRuns ?? [];
            const previous = pending.find(item => item.report.key === report.key);
            this.links.put(link.projectId, link.id, { ...current, reportPendingRuns: [
                ...pending.filter(item => item.report.key !== report.key), { report, attempts: previous?.attempts ?? 0 },
            ] });
            return; // Waiting on a busy chat costs no attempt.
        }
        const attempts = (current.reportRetry?.key === run.key ? current.reportRetry.attempts : 0) + 1;
        const { reportRetry: _retry, reportReadRetry: _readRetry, reportPendingRuns, ...rest } = current;
        if (outcome.state === 'retry' && attempts < MAX_REPORT_ATTEMPTS) {
            this.links.put(link.projectId, link.id, { ...current, reportRetry: { key: run.key, attempts } });
            return;
        }
        const remaining = reportPendingRuns?.filter(item => item.report.key !== run.key);
        const base = { ...rest, ...(remaining?.length ? { reportPendingRuns: remaining } : {}) };
        this.links.put(link.projectId, link.id, outcome.state === 'reported'
            ? {
                ...base,
                reportKey: run.key,
                ...(sandbox ? { reportPullRequests: pullRequestsOf(sandbox).pullRequests ?? [] } : {}),
                report: { state: 'reported', reportedAt: this.now().toISOString() },
            }
            : { ...base, reportKey: run.key, report: { ...current.report!, state: 'failed', reason: outcome.reason.slice(0, 500) } });
    }

    /** Re-offer a held run after its thread stopped, including after a server restart. */
    private async deliverStoppedRun(link: StoredLink, pending: NonNullable<StoredLink['reportPendingRuns']>[number]): Promise<void> {
        const { report } = pending;
        let outcome: ThreadRunReportOutcome;
        try {
            outcome = await this.options.reportRun!(report);
        } catch (error) {
            outcome = { state: 'retry', reason: error instanceof Error ? error.message : String(error) };
        }
        const current = this.links.get(link.projectId, link.id);
        if (!current || !current.reportPendingRuns?.some(item => item.report.key === report.key)) return;
        if (outcome.state === 'wait') return;
        const attempts = (current.reportPendingRuns.find(item => item.report.key === report.key)?.attempts ?? 0) + 1;
        if (outcome.state === 'retry' && attempts < MAX_REPORT_ATTEMPTS) {
            this.links.put(link.projectId, link.id, { ...current, reportPendingRuns: current.reportPendingRuns.map(item =>
                item.report.key === report.key ? { ...item, attempts } : item) });
            return;
        }
        const { reportPendingRuns, ...rest } = current;
        const remaining = reportPendingRuns.filter(item => item.report.key !== report.key);
        this.links.put(link.projectId, link.id, {
            ...rest,
            ...(remaining.length ? { reportPendingRuns: remaining } : {}),
            ...(outcome.state === 'reported' && needsRemovalCheck(current)
                ? { reportRecoveredKeys: [...new Set([...(current.reportRecoveredKeys ?? []), report.key])] }
                : {}),
        });
        if (outcome.state !== 'reported') {
            console.error(`[remote-project-chats] Could not report a held run of thread ${link.id}: ${outcome.reason}`);
        }
    }

    /**
     * Tells the parent chat about a thread's PR that opened, merged or closed
     * since it last heard (a `running` event, never a run result). Called only
     * when no run result of the thread is waiting to be reported, since that
     * result lists the PRs itself. `pending` while the event waits to post.
     */
    private async reportPullRequestEvent(
        link: StoredLink,
        sandbox: SandboxInfo,
        serverIdentity: string | undefined,
        terminalOnly = false,
    ): Promise<'pending' | void> {
        const pullRequests = pullRequestsOf(sandbox).pullRequests ?? [];
        if (!link.reportPullRequests && hasHandledThreadResult(link)) {
            // Reported before PRs were tracked: start from what is there now rather than announce it all again.
            const current = this.links.get(link.projectId, link.id);
            if (current && pullRequests.length) this.links.put(link.projectId, link.id, { ...current, reportPullRequests: pullRequests });
            return;
        }
        const changes = pullRequestEvents(pullRequests, link.reportPullRequests ?? [])
            .filter(change => !terminalOnly || change.kind === 'merged' || change.kind === 'closed');
        if (changes.length === 0) return;
        const changed = new Set(changes.map(change => change.pr.url));
        const key = `pr:${changes.map(change => `${change.pr.url}@${change.pr.state ?? 'open'}`).sort().join(',')}`;
        let outcome: ThreadRunReportOutcome;
        try {
            outcome = await this.options.reportRun!({
                projectId: link.projectId,
                parentProcessId: link.parentProcessId!,
                link: {
                    ...publicLink(link, this.host(link.serverId)?.label),
                    branch: sandbox.branch, sandboxStatus: sandbox.status,
                    // The PRs this event is about come first (the dashboard row shows the first).
                    pullRequests: [...pullRequests.filter(pr => changed.has(pr.url)), ...pullRequests.filter(pr => !changed.has(pr.url))],
                },
                key,
                initial: false,
                outcome: 'running',
                summary: changes.map(change => pullRequestEventLine(change)).join('\n'),
                serverIdentity,
                ...(link.reportPullRequests?.length ? { knownPullRequests: link.reportPullRequests.map(({ url, state }) => ({ url, ...(state ? { state } : {}) })) } : {}),
            });
        } catch (error) {
            outcome = { state: 'retry', reason: error instanceof Error ? error.message : String(error) };
        }
        if (outcome.state === 'wait') return 'pending';
        if (outcome.state === 'retry') {
            const current = this.links.get(link.projectId, link.id);
            if (!current || !isWatched(current)) return;
            const attempts = (current.reportRetry?.key === key ? current.reportRetry?.attempts ?? 0 : 0) + 1;
            if (attempts < MAX_REPORT_ATTEMPTS) {
                this.links.put(link.projectId, link.id, { ...current, reportRetry: { key, attempts } });
            } else {
                const { reportRetry: _retry, ...rest } = current;
                this.links.put(link.projectId, link.id, { ...rest, reportPullRequests: pullRequests });
            }
            if (attempts === 1 || attempts % 10 === 0) {
                const terminal = attempts >= MAX_REPORT_ATTEMPTS ? ` after ${MAX_REPORT_ATTEMPTS} attempts` : ` (attempt ${attempts})`;
                console.error(`[remote-project-chats] Could not report a pull request event of thread ${link.id}${terminal}: ${outcome.reason}`);
            }
            return attempts < MAX_REPORT_ATTEMPTS ? 'pending' : undefined;
        }
        // Reported, or given up on (the next run result still lists the PRs): not offered again.
        const current = this.links.get(link.projectId, link.id);
        if (!current || !isWatched(current)) return;
        const { reportRetry: _retry, ...rest } = current;
        this.links.put(link.projectId, link.id, { ...rest, reportPullRequests: pullRequests });
        if (outcome.state !== 'reported') {
            console.error(`[remote-project-chats] Could not report a pull request event of thread ${link.id}: ${outcome.reason}`);
        }
    }

    private suppressRun(link: StoredLink, key: string, pullRequests: NonNullable<RemoteProjectChat['pullRequests']>): void {
        const current = this.links.get(link.projectId, link.id);
        if (!current || !isWatched(current) || current.reportKey === key) return;
        const { reportRetry: _retry, reportReadRetry: _readRetry, ...rest } = current;
        this.links.put(link.projectId, link.id, {
            ...rest,
            reportKey: key,
            reportPullRequests: pullRequests,
            report: { state: 'suppressed', reportedAt: this.now().toISOString() },
        });
    }

    private async stopWatching(link: StoredLink, reason: string): Promise<void> {
        const current = this.links.get(link.projectId, link.id);
        if (!current || !isWatched(current)) return;
        this.links.put(link.projectId, link.id, {
            ...current,
            ...(reason === REMOVED_REASON ? { removalVerified: true } : {}),
            report: { ...current.report!, state: 'stopped', reason },
        });
    }

    private async advanceOnce(): Promise<void> {
        for (const projectId of this.links.listWorkspaceIds()) {
            for (const link of this.links.list(projectId)) {
                if (link.state !== 'preparing') continue;
                await this.advanceLink(link).catch(() => undefined);
            }
        }
    }

    private async advanceLink(link: StoredLink): Promise<void> {
        const host = this.host(link.serverId);
        const expired = this.now().getTime() - Date.parse(link.createdAt) > PREPARE_DEADLINE_MS;
        if (!host) return this.finish(link, { state: 'failed', error: 'The remote server is not registered any more' });
        if (!host.reachable) {
            if (expired) await this.finish(link, { state: 'failed', error: `${host.label} stayed offline while the sandbox was prepared` });
            return;
        }
        let sandbox: SandboxInfo | undefined;
        try {
            sandbox = await host.get(link.sandboxId);
        } catch {
            if (expired) await this.finish(link, { state: 'failed', error: `${host.label} did not report the sandbox` });
            return;
        }
        if (!sandbox || sandbox.status === 'failed' || sandbox.status === 'removed') {
            return this.finish(link, { state: 'failed', sandboxStatus: sandbox?.status, error: sandbox?.error ?? 'The sandbox could not be prepared' });
        }
        if (sandbox.status !== 'ready') {
            if (expired) await this.finish(link, { state: 'failed', error: 'The sandbox took too long to prepare' });
            return;
        }
        if (link.firstChatOnHost) {
            const first = sandbox.firstChat;
            if (first?.state === 'started' && first.processId) {
                return this.finish(link, {
                    state: 'started', processId: first.processId, sandboxStatus: 'ready', branch: sandbox.branch,
                    ...(first.queuedAt ? { chatQueuedAt: first.queuedAt } : {}),
                });
            }
            if (first?.state === 'failed' || !first) {
                return this.finish(link, { state: 'failed', sandboxStatus: 'ready', error: first?.error ?? `${host.label} did not queue the first message` });
            }
            if (expired) await this.finish(link, { state: 'failed', error: `${host.label} did not queue the first message in time` });
            return;
        }
        const pending = link.pending;
        if (!pending) return this.finish(link, { state: 'failed', error: 'The first message was lost' });
        // Uploads this server holds go along as attachments; the remote decodes them into its own temp dir.
        const images = await resolveChatImages(this.options.store, link.parentProcessId, pending.imageIds ?? []);
        if ('error' in images) return this.finish(link, { state: 'failed', sandboxStatus: 'ready', error: images.error });
        const prepared = prepareFirstMessageAttachments(pending.content, {
            paths: pending.attachmentPaths, images: images.attachments, attachments: pending.attachments,
        });
        const warning = attachmentOmissionWarning(prepared.omissions);
        const diagnostics = warning ? { attachmentWarning: warning } : {};
        // A thread in a sandbox on this server shows its first message as "From orchestrator".
        const relayFrom = link.parentProcessId && link.serverId === LOCAL_SANDBOX_SERVER_ID
            ? await resolveRelaySender(this.options.store, link.parentProcessId)
            : undefined;
        try {
            const taskSpec = buildChatTaskSpec({
                workspaceId: sandbox.workspaceId,
                mode: pending.mode,
                autoCompact: pending.autoCompact,
                content: prepared.content,
                priority: 'normal',
                title: link.title,
                ...(pending.provider ? { provider: pending.provider as ChatProvider } : {}),
                ...(pending.model ? { model: pending.model } : {}),
                ...(pending.reasoningEffort ? { reasoningEffort: pending.reasoningEffort } : {}),
                ...(!pending.model && pending.effortTier ? { effortTier: pending.effortTier as SendToConversationEffortTier } : {}),
            });
            if (prepared.attachments.length > 0) (taskSpec.payload as Record<string, unknown>).attachments = prepared.attachments;
            if (relayFrom) {
                const payload = taskSpec.payload as Record<string, unknown>;
                payload.context = { ...(payload.context as Record<string, unknown> | undefined), relayFrom };
            }
            const processId = await host.startChat(taskSpec);
            await this.finish(link, { state: 'started', processId, sandboxStatus: 'ready', branch: sandbox.branch, chatQueuedAt: this.now().toISOString(), ...diagnostics });
        } catch (error) {
            const uncertain = error instanceof RemoteChatAdmissionError && error.dispatchState === 'uncertain';
            await this.finish(link, {
                state: uncertain ? 'uncertain' : 'failed',
                sandboxStatus: 'ready',
                error: error instanceof Error ? error.message : String(error),
                ...diagnostics,
            });
        }
    }

    /**
     * Keep a started thread's removal on its link, from a host listing that
     * answered: a sandbox missing from it (or listed as removed) was deleted.
     * Stamps `removedAt` once, so repeat listings keep the first time and links
     * made before this existed get one on their next listing; clears it when the
     * sandbox is back. Closed (parked) sandboxes are still listed and untouched.
     */
    private trackRemoval(link: StoredLink, sandbox: SandboxInfo | undefined): StoredLink {
        const gone = !sandbox || sandbox.status === 'removed';
        if (gone ? link.state !== 'started' || link.removedAt : !link.removedAt) return link;
        // Re-read: the link may have been forgotten or changed meanwhile.
        const current = this.links.get(link.projectId, link.id);
        if (!current) return link;
        let next: StoredLink;
        if (gone) {
            if (current.state !== 'started' || current.removedAt) return current;
            next = { ...current, sandboxStatus: 'removed', removedAt: this.now().toISOString() };
        } else {
            if (!current.removedAt) return current;
            const { removedAt: _removedAt, ...rest } = current;
            next = { ...rest, sandboxStatus: sandbox!.status };
        }
        this.links.put(link.projectId, link.id, next);
        return next;
    }

    /**
     * Store the chat's listed state on its link (only when it changed), so a
     * restart or an unreachable host still lists the thread as it last was.
     * The live status line is left out: it is stale the moment the host goes.
     */
    private rememberChat(link: StoredLink, chat: SandboxChat): StoredLink {
        this.noteRemoteChat(link, chat);
        const known: Partial<RemoteProjectChat> = {
            chatStatus: chat.status,
            title: chat.title || link.title,
            ...(chat.activityAt ? { activityAt: chat.activityAt } : {}),
            ...(chat.pendingAskUserCount ? { pendingAskUserCount: chat.pendingAskUserCount } : {}),
            ...(chat.openDecisionCount ? { openDecisionCount: chat.openDecisionCount } : {}),
            ...(chat.needsYouNote ? { needsYouNote: chat.needsYouNote } : {}),
            ...(chat.lastReplyPreview ? { lastReplyPreview: chat.lastReplyPreview } : {}),
            ...(chat.resolvedAt ? { resolvedAt: chat.resolvedAt } : {}),
            ...(chat.usageLimitRetryAt ? { usageLimitRetryAt: chat.usageLimitRetryAt } : {}),
        };
        const keys = [...KNOWN_CHAT_KEYS, 'title'] as const;
        if (keys.every(k => link[k] === known[k])) return link;
        const current = this.links.get(link.projectId, link.id);
        if (!current) return link;
        const next: StoredLink = { ...current };
        for (const k of keys) delete next[k];
        Object.assign(next, known);
        this.links.put(link.projectId, link.id, next);
        return next;
    }

    /**
     * Remember the PRs a live sandbox lists: its current ones (with their state)
     * first, then any earlier one it no longer lists. Saved only on a change.
     */
    private rememberPullRequests(link: StoredLink, sandbox: SandboxInfo): StoredLink {
        const live = pullRequestsOf(sandbox).pullRequests ?? [];
        if (live.length === 0) return link;
        const urls = new Set(live.map(pr => pr.url));
        const next = [...live, ...knownPullRequestsOf(link).filter(pr => !urls.has(pr.url))];
        if (link.seenPullRequests && !pullRequestsChanged(next, link.seenPullRequests)
            && next.every((pr, i) => pr.url === link.seenPullRequests![i]?.url)) return link;
        const current = this.links.get(link.projectId, link.id);
        if (!current) return link;
        const saved: StoredLink = { ...current, seenPullRequests: next };
        this.links.put(link.projectId, link.id, saved);
        return { ...link, seenPullRequests: next };
    }

    /**
     * Re-read, in the background, the open PRs a thread remembers that its
     * sandbox no longer tracks (it was removed, or a newer PR replaced it on
     * the repo): a PR merged after the last listing would show open forever.
     * Dashboards are signalled on a change.
     */
    private refreshKnownPullRequests(link: StoredLink, sandbox: SandboxInfo | undefined): void {
        const read = this.options.pullRequestState;
        if (!read) return;
        const tracked = new Set((sandbox ? pullRequestsOf(sandbox).pullRequests ?? [] : []).map(pr => pr.url));
        const open = knownPullRequestsOf(link).filter(pr => !tracked.has(pr.url) && pr.state !== 'merged' && pr.state !== 'closed');
        const now = this.now().getTime();
        for (const pr of open) {
            const last = this.knownPrReads.get(pr.url);
            if (last && (last.read || now - last.at < KNOWN_PR_STATE_READ_MS)) continue;
            const entry: { at: number; read?: Promise<void> } = { at: now };
            entry.read = (async () => {
                try {
                    const state = await read(pr.url);
                    if (state === (pr.state ?? 'open')) return;
                    const current = this.links.get(link.projectId, link.id);
                    if (!current) return;
                    const known = knownPullRequestsOf(current);
                    if (!known.some(p => p.url === pr.url)) return;
                    this.links.put(link.projectId, link.id, {
                        ...current, seenPullRequests: known.map(p => p.url === pr.url ? { ...p, state } : p),
                    });
                    this.options.onLinksChanged?.(link.projectId);
                } catch {
                    // Not signed in or offline: try again on a later listing.
                } finally {
                    entry.at = this.now().getTime();
                    entry.read = undefined;
                }
            })();
            this.knownPrReads.set(pr.url, entry);
        }
    }

    /**
     * Whether a started thread's chat is gone from its reachable host: the sandbox lists
     * without it and the host answers "not found" for it too (a chat still waiting in
     * the host's queue is found). Once confirmed, the answer holds until the chat lists again.
     */
    private async isChatLost(link: StoredLink, sandbox: SandboxInfo, host: SandboxHost): Promise<boolean> {
        const processId = link.processId;
        if (link.state !== 'started' || !processId || !host.chatMissing || !sandbox.chats || sandbox.status === 'removed') return false;
        if (sandbox.chats.some(c => c.processId === processId)) {
            this.lostChats.delete(link.id);
            return false;
        }
        if (this.lostChats.has(link.id)) return true;
        if (this.now().getTime() - new Date(link.updatedAt).getTime() < CHAT_LOST_GRACE_MS) return false;
        const missing = await host.chatMissing(sandbox.workspaceId, processId).catch(() => false);
        if (missing) this.lostChats.add(link.id);
        return missing;
    }

    private noteRemoteChat(link: StoredLink, chat: SandboxChat): void {
        if (link.serverId === LOCAL_SANDBOX_SERVER_ID || !this.options.onRemoteChat) return;
        try {
            this.options.onRemoteChat({ projectId: link.projectId, id: link.id, serverId: link.serverId }, chat);
        } catch { /* notifications never break listings */ }
    }

    private async finish(link: StoredLink, update: Partial<RemoteProjectChat>): Promise<void> {
        const { pending: _pending, ...rest } = link;
        this.putLink(link.projectId, link.id, { ...rest, ...update, updatedAt: this.now().toISOString() });
    }

    /** The host a project's `runOn.serverId` names; undefined for an unknown remote. */
    private host(serverId: string): SandboxHost | undefined {
        if (serverId === LOCAL_SANDBOX_SERVER_ID) return this.localHost();
        const server = this.options.remoteServers.list().find(s => s.id === serverId);
        if (!server) return undefined;
        const baseUrl = server.effectiveUrl;
        return {
            label: server.label,
            reachable: !!baseUrl,
            baseUrl,
            create: async body => sandboxJson((await this.sandboxClient(baseUrl!).createSandbox(
                createSandboxRequestMessage(body), { timeoutMs: REQUEST_TIMEOUT_MS }).catch(rpcError)).sandbox!),
            get: async id => {
                try {
                    const { sandbox } = await this.sandboxClient(baseUrl!).getSandbox({ id }, { timeoutMs: REQUEST_TIMEOUT_MS });
                    return sandbox ? sandboxJson(sandbox) : undefined;
                } catch (error) { return rpcError(error); }
            },
            list: async origin => (await this.sandboxClient(baseUrl!).listSandboxes({ origin }, { timeoutMs: REQUEST_TIMEOUT_MS }).catch(rpcError))
                .sandboxes.map(sandboxJson),
            purge: async id => { await this.sandboxClient(baseUrl!).deleteSandbox({ id, purge: true }, { timeoutMs: REQUEST_TIMEOUT_MS }).catch(rpcError); },
            startChat: async body => (await this.options.directory.startRemoteChat({ serverId: server.id, kind: 'queue', body })).processId,
            readResult: async (workspaceId, chat) => {
                const { processId } = chat;
                const chats = createCocClient(ChatService, createCocTransport({ baseUrl: baseUrl!, fetch: this.fetchImpl }));
                const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
                const { chat: read } = await chats.getChat({ id: processId, view: ChatView.FULL, turnsLimit: 4, workspaceId }, { signal });
                if (!read) return undefined;
                const record = processFromChat(read);
                const page = await chats.listMessages({ chatId: read.id, pageSize: 4, view: MessageView.FULL }, { signal });
                record.conversationTurns = page.messages.filter(m => m.turn).map(m => turnFromProto(m.turn!));
                const { chat: verified } = await chats.getChat({ id: processId, view: ChatView.FULL, turnsLimit: 4, workspaceId }, { signal });
                const proc = record as unknown as AIProcess;
                const verifiedProcess = verified ? processFromChat(verified) as unknown as AIProcess : undefined;
                if (!proc || proc.id !== processId || !sameFinishedRun(proc, chat)
                    || !verifiedProcess || verifiedProcess.id !== processId || !sameFinishedRun(verifiedProcess, chat)) return undefined;
                return finishedRunResult(proc);
            },
            chatMissing: async (workspaceId, processId) => {
                const chats = createCocClient(ChatService, createCocTransport({ baseUrl: baseUrl!, fetch: this.fetchImpl }));
                try {
                    await chats.getChat({ id: processId, view: ChatView.FULL, turnsLimit: 1, workspaceId }, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
                    return false;
                } catch (error) {
                    return error instanceof ConnectError && error.code === Code.NotFound;
                }
            },
            ...(server.serverIdentity ? { serverIdentity: server.serverIdentity } : {}),
            // Remotes reached through a tunnel arrive on loopback, so their `/mcp` takes the thread.
            ...(server.kind !== 'url' ? { startThread: (body: CreateSandboxRequest) => this.startRemoteThread(baseUrl!, server.serverIdentity, body) } : {}),
        };
    }

    /**
     * `thread.start` over the event channel, else `send_message` on the
     * remote's `/mcp` (remotes from before the channel). Retries are safe:
     * every try carries the same requestId, which the sandbox manager dedupes.
     */
    private async startRemoteThread(baseUrl: string, serverIdentity: string | undefined, body: CreateSandboxRequest): Promise<SandboxInfo | undefined> {
        const peers = this.options.peerThreads;
        if (peers && serverIdentity) {
            // Any failure falls back to `/mcp`: the same requestId makes a second start the first one.
            const sandbox = await peers.start(serverIdentity, body).catch(() => undefined);
            if (sandbox) return sandbox;
        }
        const call = this.options.callMcpTool ?? callRemoteMcpTool;
        const { firstChat, ...sandbox } = body;
        const args: Record<string, unknown> = { ...sandbox, ...firstChat };
        let result: unknown;
        try {
            result = await call(baseUrl, 'send_message', args);
        } catch {
            result = await call(baseUrl, 'send_message', args);
        }
        return (result as { sandbox?: SandboxInfo } | undefined)?.sandbox;
    }

    private localHost(): SandboxHost | undefined {
        const { sandboxes, enqueueLocalChat } = this.options;
        if (!sandboxes || !enqueueLocalChat) return undefined;
        return {
            label: LOCAL_SANDBOX_LABEL,
            reachable: true,
            create: (body, copy) => sandboxes.create(body, { local: true, copy }),
            get: id => sandboxes.get(id),
            list: origin => sandboxes.list(origin),
            purge: async id => { await sandboxes.remove(id, { purge: true }); },
            startChat: enqueueLocalChat,
            readResult: async (workspaceId, chat) => {
                const proc = await this.options.store.getProcess(chat.processId, workspaceId);
                if (!proc || proc.metadata?.workspaceId !== workspaceId || !sameFinishedRun(proc, chat)) return undefined;
                return finishedRunResult(proc);
            },
            serverIdentity: this.options.serverIdentity,
        };
    }

    /** The remote's SandboxService over Connect. */
    private sandboxClient(baseUrl: string) {
        return createCocClient(SandboxRpc, createCocTransport({ baseUrl, fetch: this.fetchImpl }));
    }

    private async request(baseUrl: string, path: string, init?: { method: 'POST'; body: unknown } | { method: 'DELETE' }): Promise<any> {
        const res = await this.fetchImpl(`${baseUrl}${path}`, {
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            ...(init?.method === 'POST' ? { method: init.method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(init.body) }
                : init ? { method: init.method } : {}),
        });
        const text = await res.text();
        let body: any;
        try { body = text ? JSON.parse(text) : undefined; } catch { body = undefined; }
        if (!res.ok) throw new Error(typeof body?.error === 'string' ? body.error : `HTTP ${res.status}`);
        return body;
    }
}

/** A remote's refusal keeps its own message, like the REST error body did. */
function rpcError(error: unknown): never {
    throw error instanceof ConnectError ? new Error(error.rawMessage) : error;
}

/**
 * A finished run's final reply and error. A run that failed before any reply
 * (an unsupported model, a sandbox that could not be prepared) still has its
 * error, so the chat that started the thread hears why at once.
 */
function finishedRunResult(proc: Pick<AIProcess, 'conversationTurns' | 'status' | 'error'>): { reply: string; error?: string } | undefined {
    const error = typeof proc.error === 'string' && proc.error ? proc.error : undefined;
    const reply = threadRunSummary(proc);
    if (reply === undefined) return proc.status === 'failed' && error ? { reply: '', error } : undefined;
    return { reply, ...(error ? { error } : {}) };
}

function sameFinishedRun(process: Pick<AIProcess, 'status' | 'endTime' | 'lastEventAt'>, chat: SandboxChat): boolean {
    if (process.status !== chat.status) return false;
    const expected = chat.endTime ?? chat.activityAt;
    if (!expected) return true;
    const actual = process.endTime ?? process.lastEventAt;
    return !!actual && new Date(actual).getTime() === new Date(expected).getTime();
}

function hasHandledThreadResult(link: StoredLink): boolean {
    return link.report?.state === 'reported' || link.report?.state === 'suppressed' || !!link.reportRecoveredKeys?.length;
}

function pullRequestsChanged(
    current: NonNullable<RemoteProjectChat['pullRequests']>,
    previous: StoredLink['reportPullRequests'],
): boolean {
    if (!previous) return true;
    const stable = (items: NonNullable<RemoteProjectChat['pullRequests']>) =>
        items.map(({ name, url, state }) => `${name}\u0000${url}\u0000${state ?? ''}`).sort().join('\n');
    return stable(current) !== stable(previous);
}

type PullRequestItem = NonNullable<RemoteProjectChat['pullRequests']>[number];
type PullRequestEvent = { kind: 'opened' | 'merged' | 'closed'; pr: PullRequestItem };

/** PRs that opened (a new URL), merged or closed since `known`; a draft turning ready is not news. */
function pullRequestEvents(current: readonly PullRequestItem[], known: readonly PullRequestItem[]): PullRequestEvent[] {
    const knownByUrl = new Map(known.map(pr => [pr.url, pr]));
    const events: PullRequestEvent[] = [];
    for (const pr of current) {
        const before = knownByUrl.get(pr.url);
        if ((pr.state === 'merged' || pr.state === 'closed') && before?.state !== pr.state) {
            events.push({ kind: pr.state, pr });
        } else if (!before && pr.state !== 'merged' && pr.state !== 'closed') {
            events.push({ kind: 'opened', pr });
        }
    }
    return events;
}

function pullRequestEventLine({ kind, pr }: PullRequestEvent): string {
    const number = /(\d+)\/?$/.exec(pr.url)?.[1];
    const label = `${pr.name}${number ? `#${number}` : ''}`;
    switch (kind) {
        case 'opened': return `Opened pull request ${label}${pr.state === 'draft' ? ' (draft)' : ''}: ${pr.url}`;
        case 'merged': return `Pull request ${label} merged: ${pr.url}`;
        case 'closed': return `Pull request ${label} was closed without merging: ${pr.url}`;
    }
}

/** The chat state a link remembers from its last listing (besides the title). */
const KNOWN_CHAT_KEYS = ['chatStatus', 'activityAt', 'pendingAskUserCount', 'openDecisionCount', 'needsYouNote', 'lastReplyPreview', 'resolvedAt', 'usageLimitRetryAt'] as const;

/** A live listing without the chat: what the link remembered no longer holds. */
function withoutKnownChat(link: StoredLink): StoredLink {
    if (KNOWN_CHAT_KEYS.every(k => link[k] === undefined)) return link;
    const next = { ...link };
    for (const k of KNOWN_CHAT_KEYS) delete next[k];
    return next;
}

/** How long after a thread's last change its chat may be missing from the host's listing before it counts as lost. */
const CHAT_LOST_GRACE_MS = 60_000;

function chatLostReason(link: StoredLink, serverLabel?: string): string {
    return `Its chat ${link.processId ?? ''} is not on ${serverLabel ?? 'its server'} any more (lost, for example in a server restart). ${link.startRequest ? 'Start it again to re-send the brief.' : "Its brief was not saved, so it can't be started again from here. Use Remove from project."}`;
}

function publicLink(link: StoredLink, serverLabel?: string): RemoteProjectChat {
    const { pending: _pending, firstChatOnHost: _firstChatOnHost, reportKey: _reportKey, reportRetry: _reportRetry, reportPendingRuns: _pendingRuns, reportRecoveredKeys: _recoveredKeys,
        reportReadRetry: _readRetry, reportPullRequests: _reportPullRequests, seenPullRequests: _seenPullRequests, startRequest: _startRequest, reopenedAt: _reopenedAt, removalVerified: _removalVerified, removedAt, ...rest } = link;
    // A deleted sandbox's thread is resolved from its removal (its chat's own mark is gone with the sandbox).
    return { ...rest, ...(removedAt ? { sandboxStatus: 'removed' as const, resolvedAt: removedAt } : {}), ...(serverLabel ? { serverLabel } : {}) };
}

/** A thread whose results still go back to the chat that started it. */
function isWatched(link: StoredLink): boolean {
    if (!link.parentProcessId || !link.report || link.report.state === 'stopped' || link.state === 'preparing') return false;
    // A failed start is reported once.
    return link.state === 'started' || !link.reportKey;
}

function needsRemovalCheck(link: StoredLink): boolean {
    return !!link.parentProcessId && !!link.processId && link.state === 'started'
        && link.report?.state === 'stopped' && link.report.reason === REMOVED_REASON && !link.removalVerified;
}

function setupFailuresOf(sandbox: SandboxInfo): { setupFailures?: Array<{ name: string; output?: string }> } {
    const failed = (sandbox.repos ?? []).flatMap(repo => repo.setup && !repo.setup.ok
        ? [{ name: repo.name, ...(repo.setup.output ? { output: repo.setup.output.slice(-1000) } : {}) }]
        : []);
    return failed.length > 0 ? { setupFailures: failed } : {};
}

/** Chats in the sandbox besides the linked one (threads it started, follow-ups), oldest first. */
function otherChatsOf(sandbox: SandboxInfo | undefined, processId: string | undefined): { sandboxChats?: SandboxChat[] } {
    const others = (sandbox?.chats ?? []).filter(c => c.processId !== processId);
    return others.length > 0 ? { sandboxChats: others } : {};
}

/** Branches holding a parked sandbox's work; cleared once it is back. */
function keptBranchesOf(sandbox: SandboxInfo): Pick<RemoteProjectChat, 'keptBranches'> {
    return sandbox.status === 'parked' && sandbox.keptBranches?.length ? { keptBranches: sandbox.keptBranches } : {};
}

/**
 * The PRs a thread row shows: the ones its sandbox has listed, or, for a link
 * saved before those were remembered, the ones last reported to its parent chat.
 */
function knownPullRequestsOf(link: StoredLink): NonNullable<RemoteProjectChat['pullRequests']> {
    return link.seenPullRequests ?? link.reportPullRequests ?? [];
}

function pullRequestsOf(sandbox: SandboxInfo): Pick<RemoteProjectChat, 'pullRequests'> {
    const prs = sandbox.repos.flatMap(repo => repo.pullRequest
        ? [{ name: repo.name, url: repo.pullRequest.url, ...(repo.pullRequest.state ? { state: repo.pullRequest.state } : {}) }]
        : []);
    return prs.length > 0 ? { pullRequests: prs } : {};
}

/** Absolute paths of a project's pinned files that are inside its files folder. */
function pinnedProjectFilePaths(dataDir: string, projectId: string, pinned: readonly string[] | undefined): string[] {
    if (!pinned?.length) return [];
    const root = projectFilesRoot(dataDir, projectId);
    return pinned.flatMap(relative => {
        try {
            return [resolveProjectFilePath(root, relative).absolute];
        } catch {
            return [];
        }
    });
}
