/**
 * Project sandbox chats: a project (repo group) with a `runOn` starts each new
 * chat in a fresh sandbox, on a remote CoC server (`runOn.serverId` = its
 * registry id) or on this server (`runOn.serverId` = `local`).
 *
 * Starting a chat:
 *   1. collect the members' repo URLs (`WorkspaceInfo.remoteUrl`) and read-only flags,
 *   2. record a link here (`documents` collection `remote-project-chats`, keyed by project),
 *      with the request in it,
 *   3. create the sandbox with `origin = {server: <this server's identity>, project}` and the
 *      link's id as its `requestId`, in this server's `SandboxService` in-process (`local: true`,
 *      so the hosting switch doesn't apply),
 *   4. once the sandbox is `ready`, queue the first message in its workspace through the
 *      normal queue.
 *
 * A remote does 3 and 4 itself: one `thread.start` request over the event channel makes
 * the sandbox with the first message, which the remote queues once it is ready; the link
 * reads the outcome from `sandbox.firstChat`. A server that does not answer is asked
 * again with the same id, which makes one sandbox however often it is asked. Every other
 * call to a remote (listings, results, removal) also goes over the channel, addressed by
 * the remote's identity (`rpc.call`). A remote without the channel is refused, never
 * reached another way.
 *
 * Every sandbox has its own workspace and so its own queue: a project's chats
 * run side by side, each in its own worktrees.
 *
 * Asking again and step 4 run from one background job (`remote-project-chats:advance`)
 * that polls every preparing link, so they survive restarts. With `starts`,
 * coc-server does all of 3 and 4 (see `front-thread-starts.ts`). The first message stays
 * in the link only until it is queued. Listing merges the links with the
 * remote's live `SandboxService.ListSandboxes(origin)` answer; an unreachable remote
 * leaves the links as last known, flagged offline.
 *
 * The rules (what a sandbox gets, when a link moves on, what a row shows, what
 * is reported back) are native: coc-native's
 * `rust/core/src/sandboxes/project_threads/`. This module keeps the links and
 * talks to the servers.
 */

import { EnvironmentStore } from '@plusplusoneplusplus/coc-native';
import { resolveRelaySender } from '../processes/relay-sender';
import { randomBytes } from 'crypto';
import type { AIProcess, ProcessStore } from '@plusplusoneplusplus/forge';
import { ChatService, ChatView, MessageView, turnFromProto } from '@plusplusoneplusplus/coc-api';
import type { ApplySandboxRequest, CreateSandboxRequest, SandboxApplyResult, RemoteProjectChat, SandboxChat, SandboxInfo, SandboxPluginSnapshot, SandboxPullRequestState, SandboxRepoRequest, StartRemoteProjectChatRequest } from '@plusplusoneplusplus/coc-shared/coc';
import { DocumentCollection } from '@plusplusoneplusplus/coc-native';
import type { BackgroundScheduler } from '../schedule/background-scheduler';
import { projectFilesRoot, readRepoGroup } from '../workspaces/repo-group-workspace';
import { resolveProjectFilePath } from '@plusplusoneplusplus/coc-native';
import { listProjectContext } from '@plusplusoneplusplus/coc-native';
import { RemoteChatAdmissionError, type RemoteServerSource } from '../servers/workspace-directory';
import { buildChatTaskSpec, type SendToConversationEffortTier } from '../llm-tools/send-to-conversation-tool';
import type { ChatProvider } from '../tasks/task-types';
import type { FrontThreadStarts } from './front-thread-starts';
import { SandboxError, type SandboxCopySource, type SandboxService } from './sandbox-service';
import { LOCAL_SANDBOX_SERVER_ID, runSandboxOpSync } from '@plusplusoneplusplus/coc-native';
import { projectExtensionsForSandbox } from '../workspaces/project-extensions';
import { findLocalAttachmentPaths, prepareFirstMessageAttachments, attachmentOmissionWarning } from './forward-attachments';
import { resolveChatImages } from '../processes/chat-image-ids';
import { Code, ConnectError } from '@connectrpc/connect';
import { createCocClient, SandboxService as SandboxRpc } from '@plusplusoneplusplus/coc-api';
import type { PeerChannel } from '../peers/peer-channel';
import { peerTransport } from '../peers/peer-rpc';
import { sandboxJson } from './sandbox-messages';
import { threadParentKey, threadRunSummary } from './thread-run-reports';
import { processFromChat } from '../rpc/chat-detail';
import { serverMachineName } from './machine-name';

const COLLECTION = 'remote-project-chats';
const ADVANCE_JOB_ID = 'remote-project-chats:advance';
const ADVANCE_EVERY_MS = 3_000;
const REPORT_JOB_ID = 'remote-project-chats:report';
const REPORT_EVERY_MS = 10_000;
/**
 * How long a completed run a remote lists waits for that server's own
 * `thread.run` event, which comes after the events of earlier runs.
 */
export const RUN_EVENT_WAIT_MS = 30_000;
const REQUEST_TIMEOUT_MS = 10_000;
/**
 * How long a thread list waits on a host it has listed before. A slower host
 * answers with its last listing while the read goes on and refreshes it, so
 * one slow remote never holds up the project's thread list.
 */
export const LISTING_WAIT_MS = 1_500;
/** A host's first listing is still running (see `liveSandboxes`). */
const PENDING = Symbol('listing pending');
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
    /** The request for the thread's sandbox, until its server answers; `copy` has one entry per repo. */
    ask?: {
        body: CreateSandboxRequest; copy: Array<SandboxCopySource | null>;
        /** The remote's identity when the thread was started: every ask goes to that server, never another. */
        identity?: string;
    };
    pending?: PendingStart;
    /** How the thread was started (no uploads), so a lost thread can start again the same way. */
    startRequest?: StartRemoteProjectChatRequest;
    /** The host queues the first message itself (a thread started with `thread.start`); read it from `sandbox.firstChat`. */
    firstChatOnHost?: boolean;
    /** The last run handed back to the parent chat (or given up on); the same run is never reported twice. */
    reportKey?: string;
    /** End time of the run that asked the last reported question set; empty while it runs. */
    reportedAskEnd?: string;
    /** The last question set the parent chat was told about; it may still be open after later runs. */
    reportedAskKey?: string;
    /** Failed delivery attempts for the PR event being reported. */
    reportRetry?: { key: string; attempts: number };
    /** Runs the parent chat still has to hear, oldest first: stored before they are offered, kept until it has them. */
    reportPendingRuns?: Array<{ report: ThreadRunReport; attempts: number }>;
    /** Keys of the runs handled in the last two days: a run can come from its host and from a listing, in either order. */
    reportedRuns?: string[];
    /** When the chat was resolved, once that stopped the reports: runs that ended before are still handed back. */
    reportResolvedAt?: string;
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

/** A run that ended, as the server that ran it tells it: its sandbox with the one chat, and its final text and error when known. */
export interface EndedRun {
    sandbox: SandboxInfo;
    result?: { reply: string; error?: string };
}

export interface RemoteProjectChatsOptions {
    dataDir: string;
    /**
     * Whether remote `serverId` pushes its sandbox changes over the event
     * channel now (connected, and new enough). Threads on such hosts are read
     * when they push, and when marked to be read again (see
     * {@link RemoteProjectChats.hostChanged}); there is no timed pull for them.
     */
    pushesChanges?: (serverId: string) => boolean;
    store: ProcessStore;
    remoteServers: RemoteServerSource;
    /** This server's durable identity, sent as the sandbox origin. */
    serverIdentity: string;
    /** Snapshot enabled plugins and Global skills for a remote sandbox. */
    pluginSnapshot?: (projectId: string) => Promise<{ snapshot: SandboxPluginSnapshot; skipped: string[] } | undefined>;
    /** This server's sandboxes, for projects that run on this computer. */
    sandboxes?: Pick<SandboxService, 'create' | 'get' | 'list' | 'applyToFolders' | 'remove'>;
    /** Queue a ChatService.CreateChat (`task`) chat body on this server, once per task id; resolves to the process id. */
    enqueueLocalChat?: (taskSpec: Record<string, unknown>, taskId: string) => Promise<string>;
    scheduler?: BackgroundScheduler;
    /**
     * Set when coc-server asks for the sandboxes and queues the first messages.
     * It then also runs the report pass: this process runs none.
     */
    starts?: Pick<FrontThreadStarts, 'ask'> & Partial<Pick<FrontThreadStarts, 'hostChanged' | 'report'>>;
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
    /** The event channel, which carries every call to a remote. */
    peers?: Pick<PeerChannel, 'request'>;
    /**
     * Starts a sandbox thread on a remote over the event channel
     * (`thread.start`), the only way one server starts a thread on another.
     * Undefined when the remote took the event but has no handler for it (an
     * older CoC); throws when it can't be reached or has no channel at all.
     */
    peerThreads?: {
        start(serverIdentity: string, body: CreateSandboxRequest): Promise<SandboxInfo | undefined>;
    };
    /**
     * Whether a remote thread's finished run is first awaited as its host's
     * `thread.run` event before a listing reports it (default: with `peerThreads`).
     */
    awaitRunEvents?: boolean;
    /**
     * Reads a PR's state by URL. A removed sandbox no longer tracks its PRs, so
     * a thread's remembered open PRs are re-read with this (merged or closed ones never are).
     */
    pullRequestState?: (url: string) => Promise<SandboxPullRequestState>;
    now?: () => Date;
}

/** What only this process knows of a project's threads, for coc-server's ListSandboxThreads (see {@link RemoteProjectChats.frontListing}). */
export interface FrontThreadListing {
    /** The sandboxes on this server that are the project's (`ListSandboxes` origin). */
    origin: string;
    /** The links as stored when this was answered. */
    links: RemoteProjectChat[];
    /** Per link id, the oldest listing that may still be used for it. */
    floors: Record<string, number>;
    /** Link ids whose chat its server says is gone. */
    lost: string[];
    /** Per server id that is known. This server's sandboxes are read by coc-server itself. */
    servers: Record<string, { label: string; baseUrl?: string; pending: boolean; read?: number; sandboxes?: SandboxInfo[] }>;
}

/** What coc-server did with one thread of such a listing. */
export interface FrontThreadListed {
    id: string;
    /** The listing used for its row. */
    read?: number;
    /** Its chat in that listing. */
    chat?: SandboxChat;
    /** Dashboards must hear of it. */
    changed?: boolean;
    /** Open pull requests its sandbox no longer tracks. */
    unread: Array<NonNullable<RemoteProjectChat['pullRequests']>[number]>;
}

/** One step of a report pass (see the native `report.rs`). */
interface ReportStep {
    link: StoredLink;
    put?: StoredLink;
    changed?: boolean;
    heard?: boolean;
    next: { do: 'done' | 'running' | 'askLost' }
        | { do: 'deliver'; run: ReportedRun; then: 'done' | 'running' }
        | { do: 'event'; terminalOnly: boolean; then: 'done' | 'running' | 'resolved' }
        | { do: 'read'; key: string }
        | { do: 'askGone' };
}

type ReportedRun = Pick<ThreadRunReport, 'key' | 'outcome' | 'summary' | 'reason' | 'serverIdentity' | 'usageLimitRetry' | 'initial' | 'askBatchId'>;

/** A new thread's repos and options, worked out from the request and the project. */
interface StartRepos {
    checkout: SandboxRepoRequest[];
    /** Per checked-out repo, null for none. */
    checkoutCopy: Array<SandboxCopySource | null>;
    available: SandboxRepoRequest[];
    folders: string[];
    title: string;
    /** The request with the project's default model filled in. */
    request: StartRemoteProjectChatRequest;
}

/** Run one native rule; `now` is the clock it reads. */
function rule<T>(op: string, args: object, now?: Date): T {
    return runSandboxOpSync<T>(`threads.${op}`, args, now ? { nowMs: now.getTime() } : {});
}

/** {@link rule} for one that can turn the request down. */
function ruleOrRefusal<T extends object>(op: string, args: object): T {
    const answer = rule<T & { refusal?: { status: number; message: string } }>(op, args);
    if (answer.refusal) throw new SandboxError(answer.refusal.status, answer.refusal.message);
    return answer;
}

/** The workspace fields the native rules read. */
async function repoWorkspaces(store: ProcessStore) {
    return (await store.getWorkspaces()).map(({ id, name, rootPath, remoteUrl }) => ({ id, name, rootPath, remoteUrl }));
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
    /**
     * Make the sandbox, one per `requestId`. A {@link SandboxError} is the host's
     * refusal; any other error means it may or may not have made it.
     * `copy` (one entry per repo) is honoured only by this server's own sandboxes.
     */
    create(body: CreateSandboxRequest, copy: Array<SandboxCopySource | undefined>, identity?: string): Promise<SandboxInfo | undefined>;
    /** The identity a remote host is known by (kept while it is offline). */
    identity?: string;
    /**
     * `create` also takes the thread's first chat, which the host queues once the
     * sandbox is ready. Every remote does; this server's own get it by `startChat`.
     */
    firstChatOnHost?: boolean;
    get(id: string): Promise<SandboxInfo | undefined>;
    list(origin: string): Promise<SandboxInfo[]>;
    /** Queue the first chat of the thread `linkId`; resolves to the process id (hosts without `firstChatOnHost`). */
    startChat?(taskSpec: Record<string, unknown>, linkId: string): Promise<string>;
    /** A chat's latest finished reply and error, for result reports. */
    readResult(workspaceId: string, chat: SandboxChat): Promise<{ reply: string; error?: string } | undefined>;
    /** A deleted sandbox's chat, which its host keeps until the thread is forgotten; null when it is gone too. */
    lastChat(workspaceId: string, processId: string): Promise<SandboxChat | null>;
    /** True when the host answers that the chat does not exist (not a failed or slow read). */
    chatMissing?(workspaceId: string, processId: string): Promise<boolean>;
    /** Durable identity of the server the sandboxes live on, when known. */
    serverIdentity?: string;
    /** Delete a removed or failed sandbox's chats and their data (`purge`); refused while it exists. */
    purge(id: string): Promise<void>;
    /** Base URL the dashboard reads chats from; absent for this server. */
    baseUrl?: string;
}

/**
 * The project's own setup for one of its repos, by URL: the ignored files to
 * copy in from the project folder (local sandboxes only). Used when a sandbox
 * adds a repo on demand.
 */
export async function projectCopySource(store: ProcessStore, dataDir: string, projectId: string | undefined, url: string): Promise<SandboxCopySource | undefined> {
    const group = projectId ? readRepoGroup(dataDir, projectId) : undefined;
    if (!group) return undefined;
    return rule('copySource', { url, group, workspaces: await repoWorkspaces(store) });
}

/** One read of a host's sandboxes, by id, numbered by when it began. */
interface Listing {
    read: number;
    sandboxes: Map<string, SandboxInfo>;
}

export class RemoteProjectChats {
    private readonly links: DocumentCollection<StoredLink>;
    private readonly now: () => Date;
    private advancing?: Promise<void>;
    /** Links whose server is being asked for their sandbox now. */
    private readonly asking = new Set<string>();
    private reporting?: Promise<void>;
    private reportAgain = false;
    /**
     * Hosts (server ids) to read again, each with the mark's generation: set
     * at start, when a host connects again and on each of its signals, and
     * cleared only by a pass that read the host and left nothing there to
     * ask again. A signal during a pass makes a newer generation, which that
     * pass does not clear.
     */
    private readonly toRead = new Map<string, number>();
    private markGeneration = 0;
    /** Whether each host pushed its changes when last asked: a host that starts pushing again is marked. */
    private readonly pushedBefore = new Map<string, boolean>();
    /** Threads seen started: one that starts marks its host, since signals before that couldn't be read. */
    private readonly seenStarted = new Set<string>();
    /** Hosts whose current pass left something to ask again (a failed read, a PR event or run that waits). */
    private readonly askAgain = new Set<string>();
    /** Links whose chat the host confirmed missing; in memory, so a restart asks again. */
    private readonly lostChats = new Set<string>();
    /** When each remembered PR's state was last read (by URL), and the reads in flight. */
    private readonly knownPrReads = new Map<string, { at: number; read?: Promise<void> }>();
    /** Per host and origin: the read in flight and the last good listing (see liveSandboxes). */
    private readonly listings = new Map<string, { read?: Promise<Listing | undefined>; last?: Listing }>();
    /** Counts listing reads and link changes, so an answer can be told from a newer one. */
    private events = 0;
    /** Per link, the oldest listing that may still be used for it: later than its last change here and than any listing already used. */
    private readonly floors = new Map<string, number>();
    /** Per link, the run a listing named before its server told it, and since when (see awaitsRunEvent). */
    private readonly listedRuns = new Map<string, { key: string; at: number }>();

    constructor(private readonly options: RemoteProjectChatsOptions) {
        this.links = new DocumentCollection<StoredLink>(options.store.getDatabase(), COLLECTION);
        this.now = options.now ?? (() => new Date());
        if (!options.starts) {
            options.scheduler?.register({
                id: ADVANCE_JOB_ID,
                when: { every: ADVANCE_EVERY_MS },
                enabled: () => this.hasPending(),
                run: () => this.advance(),
            });
        }
        if (options.starts) return;
        options.scheduler?.register({
            id: REPORT_JOB_ID,
            when: { every: REPORT_EVERY_MS },
            enabled: () => this.hasWatched(),
            run: () => this.reportDue() ? this.report() : undefined,
        });
    }

    /**
     * Read and change links as one step. coc-server writes them too
     * (`ListSandboxThreads` and `DeleteSandboxThread` in its
     * `services/sandbox_threads.rs`), so a link read here may be old by the time it is stored.
     */
    private atomically<T>(change: () => T): T {
        return this.links.transaction(change);
    }

    /** {@link putLink}, unless the thread was forgotten since `link` was read. */
    private putKnownLink(link: StoredLink, next: StoredLink): void {
        this.atomically(() => {
            if (this.links.get(link.projectId, link.id)) this.putLink(link.projectId, link.id, next);
        });
    }

    /** Store a link and tell dashboards the project's threads changed. */
    private putLink(projectId: string, id: string, link: StoredLink): void {
        this.links.put(projectId, id, link);
        // A listing read before now does not know this change.
        this.floors.set(id, ++this.events);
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

    /**
     * Record the thread, then ask its server for a sandbox; the first message is queued
     * once that is ready. A server that refuses leaves nothing behind. One that does not
     * answer leaves the thread `preparing`, and is asked again.
     */
    async start(projectId: string, request: StartRemoteProjectChatRequest): Promise<RemoteProjectChat> {
        const group = readRepoGroup(this.options.dataDir, projectId);
        const { content, mode, serverId, environmentId } = ruleOrRefusal<{ content: string; mode: 'ask' | 'autopilot'; serverId: string; environmentId?: string }>(
            'startPlace', { request, group });
        const host = this.host(serverId);
        if (!host) throw new SandboxError(409, request.serverId ? `Server '${serverId}' is not registered` : 'The remote server this project runs on is not registered any more');
        if (!host.reachable) throw new SandboxError(409, `${host.label} is offline`);

        const environment = environmentId ? await new EnvironmentStore(this.options.dataDir).get(environmentId) : undefined;
        const plan = ruleOrRefusal<StartRepos>('startRepos', { request, group, workspaces: await repoWorkspaces(this.options.store), environment, content });
        const { checkout, checkoutCopy, available, folders, title } = plan;
        request = plan.request;
        const linkId = `rc${randomBytes(6).toString('hex')}`;
        // Uploads the message names, and the project's pinned files, go to another server's thread with its first message.
        const images = await resolveChatImages(this.options.store, request.parentProcessId, request.imageIds ?? []);
        if ('error' in images) throw new SandboxError(400, images.error);
        const imageIds = images.attachments.length > 0 ? [...new Set(request.imageIds!)] : undefined;
        const forwardPaths = serverId === LOCAL_SANDBOX_SERVER_ID ? []
            : [...findLocalAttachmentPaths(content), ...pinnedProjectFilePaths(this.options.dataDir, projectId, group!.pinnedFiles)];
        const pins = group!.repoPins
            ? (await listProjectContext(this.options.dataDir, this.options.store, projectId) ?? [])
                .filter(item => item.url)
                .map(item => ({ name: item.name, files: item.pinnedFiles ?? [] }))
            : [];
        const instructions = rule<string>('instructions', { folders, pins, instructions: group!.instructions });
        const origin = { server: this.options.serverIdentity, project: projectId, label: serverMachineName(), ...(instructions ? { instructions } : {}) };
        let attachmentWarning: string | undefined;
        const firstChat = (): CreateSandboxRequest['firstChat'] => {
            const prepared = prepareFirstMessageAttachments(content, { paths: forwardPaths, images: images.attachments, attachments: request.attachments });
            attachmentWarning = attachmentOmissionWarning(prepared.omissions);
            return rule('firstChat', { request, content: prepared.content, mode, attachments: prepared.attachments });
        };
        // A local sandbox reads these live.
        const { plugins: pluginSnapshot, projectExtensions } = serverId === LOCAL_SANDBOX_SERVER_ID ? {} : await this.remoteExtras(projectId);
        const body: CreateSandboxRequest = {
            requestId: linkId,
            repos: checkout, ...(available.length > 0 ? { available } : {}), title, origin,
            ...(environment ? { environmentId: environment.id } : {}), ...(projectExtensions ? { projectExtensions } : {}),
            ...(pluginSnapshot ? { pluginSnapshot: pluginSnapshot.snapshot } : {}),
            ...(host.firstChatOnHost ? { firstChat: firstChat() } : {}),
        };

        const link = rule<StoredLink>('newLink', {
            id: linkId, projectId, serverId, title, content, mode, request, attachmentWarning, imageIds,
            skippedSkills: pluginSnapshot?.skipped,
            reports: !!this.options.reportRun,
            firstChatOnHost: host.firstChatOnHost,
            attachmentPaths: forwardPaths,
            ask: { body, copy: checkoutCopy, ...(host.identity ? { identity: host.identity } : {}) },
        }, this.now());
        // On disk before the server hears of it: a stop at any point after this leaves a thread to ask about again.
        this.links.put(projectId, linkId, link);
        const refusal = this.options.starts ? await this.askFront(link, this.options.starts) : await this.askFirst(link, host);
        if (refusal) throw refusal;
        return rule('publicLink', { link: this.links.get(projectId, linkId) ?? link, label: host.label });
    }

    /** What another server gets along with a thread: the enabled plugins and Global skills, and a copy of the project's own MCP servers and skills. */
    async remoteExtras(projectId: string) {
        return {
            plugins: await this.options.pluginSnapshot?.(projectId),
            projectExtensions: await projectExtensionsForSandbox(this.options.store, this.options.dataDir, projectId).catch(() => undefined),
        };
    }

    /** Ask for a new thread's sandbox; a thread its server refuses is forgotten. */
    private async askFirst(link: StoredLink, host: SandboxHost): Promise<SandboxError | undefined> {
        const refusal = await this.ask(link, host);
        if (refusal) {
            this.links.delete(link.projectId, link.id);
            this.linksChanged(link.projectId);
        }
        return refusal;
    }

    /** {@link askFirst}, done by coc-server. */
    private async askFront({ projectId, id }: StoredLink, starts: Pick<FrontThreadStarts, 'ask'>): Promise<SandboxError | undefined> {
        try {
            const refusal = await starts.ask(projectId, id);
            return refusal && new SandboxError(refusal.status, refusal.message);
        } catch (error) {
            // The thread is stored, so coc-server asks for it: an error here would have it started twice.
            console.error(`[remote-project-chats] coc-server did not say how asking for thread ${id} went:`, error);
            return undefined;
        }
    }

    /** coc-server changed the link of a thread, or forgot it. */
    frontChanged(projectId: string, id: string): void {
        if (!this.links.get(projectId, id)) return this.forgotten(projectId, id);
        this.floors.set(id, ++this.events);
        this.linksChanged(projectId);
    }

    /** What coc-server needs to start a thread on `serverId` (its `services/sandbox_thread_starts.rs`); undefined for an unknown server. */
    frontHost(serverId: string): object | undefined {
        const host = this.host(serverId);
        return host && {
            label: host.label, reachable: host.reachable, firstChatOnHost: host.firstChatOnHost, identity: host.identity,
            origin: this.options.serverIdentity, reports: !!this.options.reportRun,
        };
    }

    /** {@link askFirst} for a thread coc-server just stored. */
    async frontAsk(projectId: string, id: string): Promise<SandboxError | undefined> {
        const link = this.links.get(projectId, id);
        // Forgotten, or asked for by the background job, since it was stored.
        if (!link?.ask || this.asking.has(id)) return undefined;
        const host = this.host(link.serverId);
        return host && this.askFirst(link, host);
    }

    /**
     * Ask a link's server for its sandbox and store the answer; resolves to the
     * server's refusal, which the caller handles. Every ask carries the link's id, so
     * asking again returns the sandbox an earlier, unanswered ask made.
     */
    private async ask(link: StoredLink, host: SandboxHost): Promise<SandboxError | undefined> {
        const { projectId, id } = link;
        this.asking.add(id);
        try {
            let answer: { answer: 'created'; sandbox: SandboxInfo } | { answer: 'silent'; error: string };
            try {
                const sandbox = await host.create(link.ask!.body, link.ask!.copy.map(source => source ?? undefined), link.ask!.identity);
                if (!sandbox?.id || !sandbox.workspaceId) throw new Error('it returned no sandbox');
                answer = { answer: 'created', sandbox };
            } catch (error) {
                if (error instanceof SandboxError) return error;
                answer = { answer: 'silent', error: error instanceof Error ? error.message : String(error) };
            }
            this.answered(projectId, id, host, answer);
            // An unanswered ask waits for the next pass, so a server that fails quickly is not asked in a loop.
            if (answer.answer === 'silent') return undefined;
        } finally {
            this.asking.delete(id);
        }
        void this.advance();
        return undefined;
    }

    private answered(projectId: string, id: string, host: SandboxHost, answer: { answer: 'created' | 'refused' | 'silent'; sandbox?: SandboxInfo; error?: string }): void {
        this.atomically(() => {
            const link = this.links.get(projectId, id);
            if (link) this.putLink(projectId, id, rule('asked', { link, label: host.label, ...answer }, this.now()));
        });
    }

    /** The project's remote chats, newest first, refreshed from each reachable remote. */
    async list(projectId: string): Promise<RemoteProjectChat[]> {
        const out: RemoteProjectChat[] = [];
        const listed = await this.listHosts(projectId, this.links.list(projectId));
        for (const { serverLinks, host, live, read, pending, lost } of listed) {
            // Re-read: a link may have moved on or been forgotten while its host answered.
            const { threads, rows } = this.atomically(() => {
                const threads = serverLinks.map((before, i) => {
                    const current = this.links.get(projectId, before.id);
                    return { link: current ?? before, stored: !!current, sandbox: live?.get(before.sandboxId), lost: lost[i], floor: this.floors.get(before.id) ?? 0 };
                });
                const rows = rule<Array<{ row: RemoteProjectChat; put?: StoredLink; changed?: boolean; used?: boolean; unread: PullRequestItem[] }>>('rows', {
                    threads, live: !!live, read, pending, host: host && { label: host.label, baseUrl: host.baseUrl },
                }, this.now());
                rows.forEach(({ put }, i) => { if (put) this.links.put(projectId, threads[i].link.id, put); });
                return { threads, rows };
            });
            rows.forEach(({ row, changed, used, unread }, i) => {
                const { link, sandbox } = threads[i];
                const chat = used ? sandbox?.chats?.find(c => c.processId === link.processId) : undefined;
                this.rowListed(link, { id: link.id, ...(used ? { read } : {}), chat, changed, unread });
                out.push(row);
            });
        }
        return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    }

    /** What each server of `links` lists. Every host at once: a slow remote does not delay the others. */
    private async listHosts(projectId: string, links: StoredLink[]) {
        const byServer = new Map<string, StoredLink[]>();
        for (const link of links) byServer.set(link.serverId, [...(byServer.get(link.serverId) ?? []), link]);
        return Promise.all([...byServer].map(async ([serverId, serverLinks]) => {
            const host = this.host(serverId);
            const listing = host?.reachable ? await this.liveSandboxes(serverId, host, this.origin(projectId), projectId) : undefined;
            // Still listing a reachable host for the first time: its rows keep their last known state
            // and stay online; dashboards are signalled when the listing lands.
            const pending = listing === PENDING;
            const live = pending ? undefined : listing?.sandboxes;
            const read = pending ? undefined : listing?.read;
            const lost = await Promise.all(serverLinks.map(link => {
                const sandbox = live?.get(link.sandboxId);
                return !!sandbox && !!host && this.isChatLost(link, sandbox, host);
            }));
            return { serverId, serverLinks, host, live, read, pending, lost };
        }));
    }

    private origin(projectId: string): string {
        return `${this.options.serverIdentity}:${projectId}`;
    }

    /** What follows from one listed row, besides storing its link. */
    private rowListed(link: StoredLink, { id, read, chat, changed, unread }: FrontThreadListed): void {
        if (read !== undefined) this.floors.set(id, Math.max(read, this.floors.get(id) ?? 0));
        if (chat) this.noteRemoteChat(link, chat);
        if (changed) this.linksChanged(link.projectId);
        this.refreshKnownPullRequests(link, unread);
    }

    /**
     * What coc-server needs of this process to list a project's threads: what
     * the other servers answer over the event channel, and which listings are
     * too old for a thread. It reads this server's own sandboxes after this,
     * so their listing is the newest one.
     */
    async frontListing(projectId: string): Promise<FrontThreadListing> {
        const remote = this.links.list(projectId).filter(link => link.serverId !== LOCAL_SANDBOX_SERVER_ID);
        const listed = await this.listHosts(projectId, remote);
        const servers: FrontThreadListing['servers'] = {};
        for (const { serverId, host, live, read, pending } of listed) {
            if (host) servers[serverId] = { label: host.label, baseUrl: host.baseUrl, pending, ...(live ? { read, sandboxes: [...live.values()] } : {}) };
        }
        const local = this.localHost();
        if (local) servers[LOCAL_SANDBOX_SERVER_ID] = { label: local.label, pending: false, read: ++this.events };
        const links = this.links.list(projectId);
        return {
            origin: this.origin(projectId), links, servers,
            floors: Object.fromEntries(links.map(({ id }) => [id, this.floors.get(id) ?? 0])),
            lost: listed.flatMap(({ serverLinks, lost }) => serverLinks.filter((_, i) => lost[i]).map(({ id }) => id)),
        };
    }

    /** coc-server answered a thread list made from {@link frontListing}, and stored the links it changed. */
    frontListed(projectId: string, rows: FrontThreadListed[]): void {
        for (const row of rows) {
            const link = this.links.get(projectId, row.id);
            if (link) this.rowListed(link, row);
        }
    }

    /**
     * coc-server removed a thread's link. With `purge`, its sandbox is on
     * another server and no other thread uses it: that server deletes the
     * sandbox's chats, unless the sandbox still exists there.
     */
    async frontRemoved(projectId: string, { id, serverId, sandboxId }: { id: string; serverId: string; sandboxId: string }, purge: boolean): Promise<void> {
        this.forgotten(projectId, id);
        const host = purge ? this.host(serverId) : undefined;
        if (host?.reachable) await host.purge(sandboxId).catch(() => undefined);
    }

    /** Drop what is kept in memory of a removed link. */
    private forgotten(projectId: string, id: string): void {
        this.floors.delete(id);
        this.listedRuns.delete(id);
        this.lostChats.delete(id);
        this.linksChanged(projectId);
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
    private liveSandboxes(serverId: string, host: SandboxHost, origin: string, projectId: string): Promise<Listing | undefined | typeof PENDING> {
        const key = `${serverId}\u0000${origin}`;
        let entry = this.listings.get(key);
        if (!entry) {
            entry = {};
            this.listings.set(key, entry);
        }
        const current = entry;
        const number = current.read ? 0 : ++this.events;
        current.read ??= host.list(origin)
            .then(sandboxes => {
                const live = { read: number, sandboxes: new Map(sandboxes.map(sb => [sb.id, sb] as const)) };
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
        const stale = new Promise<Listing | typeof PENDING>(resolve => {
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
        return this.atomically(() => {
            const link = this.links.list(projectId).find(l => l.serverId === target.serverId && l.workspaceId === target.workspaceId
                && l.processId === target.processId && l.parentProcessId === target.parentProcessId);
            if (!link) return undefined;
            const { reporting, put } = rule<{ reporting: boolean; put?: StoredLink }>('reopen', { link }, this.now());
            if (put) this.putLink(projectId, link.id, put);
            return reporting ? link.id : undefined;
        });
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

    /**
     * A run of one of `projectId`'s threads ended, told by the server that ran
     * it: `from`, or this one. It is in the thread's ledger once this returns,
     * and the next report pass hands it back; one that is there already, or was
     * handed back, or has no thread here, changes nothing. False when it can't
     * be placed yet: the thread is still starting, or its server has not
     * identified itself since this one started.
     */
    runEnded(projectId: string, run: EndedRun, from?: string): boolean {
        const placed = !this.options.reportRun || this.atomically(() => this.placeRun(projectId, run, from));
        // coc-server runs the report pass: it hands the run back now.
        if (placed && this.options.reportRun) void this.options.starts?.report?.().catch(() => undefined);
        return placed;
    }

    /** coc-server's report pass found a run or event for a chat (`sandbox_thread_reports.rs`). */
    frontReport(report: ThreadRunReport): Promise<ThreadRunReportOutcome> {
        return this.offer(report);
    }

    /** coc-server's report pass ended; `running` are the parent chats (`threadParentKey`) with a thread still at work. */
    async frontEndPass(running: string[]): Promise<void> {
        await this.options.endReportPass?.(new Set(running));
    }

    /** coc-server's report pass listed a remote thread's chat. */
    frontChat(link: Pick<RemoteProjectChat, 'projectId' | 'id' | 'serverId'>, chat: SandboxChat): void {
        this.noteRemoteChat(link as StoredLink, chat);
    }

    private placeRun(projectId: string, { sandbox, result }: EndedRun, from?: string): boolean {
        const threads = this.links.list(projectId).filter(l => (l.serverId === LOCAL_SANDBOX_SERVER_ID) === !from
            && (l.sandboxId === sandbox.id || l.id === sandbox.requestId));
        const link = threads.find(l => l.state === 'started' && l.processId === sandbox.chats?.[0]?.processId);
        if (!link) return !threads.some(l => l.state === 'preparing');
        const identity = from ? this.peerIdentity(link.serverId) : this.options.serverIdentity;
        if (!identity) return !this.host(link.serverId);
        if (from && identity !== from) return true;
        this.store({ link, put: rule('runEnded', { link, sandbox, result, serverIdentity: identity, label: this.host(link.serverId)?.label }, this.now()) });
        return true;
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
     * host (or the link's id): the host's server identity (calls go there over
     * the event channel), its name, and the chat id there. Undefined for
     * unknown chats, sandboxes on this server, and remotes that are not
     * registered or have not identified themselves. Reads links only.
     */
    remoteChatHost(chatId: string): { peer: string; label: string; chatId: string } | undefined {
        for (const projectId of this.links.listWorkspaceIds()) {
            const link = this.links.list(projectId).find(l => l.processId === chatId || l.id === chatId);
            if (!link?.processId || link.serverId === LOCAL_SANDBOX_SERVER_ID) continue;
            const server = this.options.remoteServers.list().find(s => s.id === link.serverId);
            if (server?.serverIdentity) return { peer: server.serverIdentity, label: server.label || server.id, chatId: link.processId };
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
        const folders = new Map(rule<Array<[string, { name: string; path: string }]>>('applyFolders', {
            members: group?.members, workspaces: await repoWorkspaces(this.options.store), repos: sandbox.repos,
        }));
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
        this.forgotten(projectId, id);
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
        if (!host?.reachable || !link.sandboxId) return;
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
     * started it, once: the ones told with {@link runEnded}, and what each
     * host's sandbox listing shows besides (questions, failures, pull requests,
     * a last run that was never told). Safe to call concurrently.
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
     * A host signalled that its sandboxes changed (`from` is its server
     * identity): mark it to be read and read now.
     */
    hostChanged(from: string): Promise<void> {
        const front = this.options.starts;
        if (front) return front.hostChanged?.(from) ?? Promise.resolve();
        for (const server of this.options.remoteServers.list()) {
            if (server.serverIdentity === from) this.markToRead(server.id);
        }
        return this.report();
    }

    private markToRead(serverId: string): void {
        this.toRead.set(serverId, ++this.markGeneration);
    }

    /**
     * Whether the timed pass should run now: while some watched thread's host
     * does not push its changes (local sandboxes, older or disconnected
     * remotes), or a pushing host is marked to be read again (see
     * {@link toRead}). Otherwise its pushes alone start a pass.
     */
    reportDue(): boolean {
        const pushes = this.options.pushesChanges;
        if (!pushes) return true;
        try {
            const links = this.allLinks();
            for (const link of links) {
                if (link.state === 'started' && !this.seenStarted.has(link.id)) {
                    this.seenStarted.add(link.id);
                    this.markToRead(link.serverId);
                }
            }
            const pushing = [...new Set(links.map(link => link.serverId))].filter(serverId => {
                const now = pushes(serverId);
                // At start and on each reconnect: signals sent while away may have expired.
                if (now && !this.pushedBefore.get(serverId)) this.markToRead(serverId);
                this.pushedBefore.set(serverId, now);
                return now && !this.toRead.has(serverId);
            });
            return rule('due', { links, pushing });
        } catch {
            return true;
        }
    }

    /** Whether any thread's results still go back to a chat. False when the store can't be read. */
    hasWatched(): boolean {
        if (!this.options.reportRun) return false;
        try {
            return rule('watched', { links: this.allLinks() });
        } catch {
            return false;
        }
    }

    private allLinks(): StoredLink[] {
        return this.links.listWorkspaceIds().flatMap(projectId => this.links.list(projectId));
    }

    private async reportOnce(): Promise<void> {
        if (!this.options.reportRun) return;
        // Marks this pass may clear: a signal during it makes a newer one.
        const marks = new Map(this.toRead);
        this.askAgain.clear();
        // One listing per host and project per pass, shared by its threads.
        const listings = new Map<string, Promise<Listing | undefined>>();
        // Parent chats with a thread still starting or running (or not readable this pass).
        const running = new Set<string>();
        for (const projectId of this.links.listWorkspaceIds()) {
            for (const { link, active } of rule<Array<{ link: StoredLink; active: boolean }>>('toReport', { links: this.links.list(projectId) })) {
                try {
                    if (active && await this.reportLink(link, listings) === 'running' && link.parentProcessId) {
                        running.add(threadParentKey(link.projectId, link.parentProcessId));
                    }
                    await this.offerRuns(projectId, link.id);
                } catch (error) {
                    this.askAgain.add(link.serverId);
                    console.error(`[remote-project-chats] Could not report thread ${link.id}:`, error);
                }
            }
        }
        try {
            await this.options.endReportPass?.(running);
        } catch (error) {
            console.error('[remote-project-chats] Could not post held thread results:', error);
        }
        for (const [serverId, generation] of marks) {
            if (!this.askAgain.has(serverId) && this.toRead.get(serverId) === generation) this.toRead.delete(serverId);
        }
    }

    /** Finds the link's finished run for {@link offerRuns}; `'running'` when its thread is still starting, running or unreadable. */
    private async reportLink(link: StoredLink, listings: Map<string, Promise<Listing | undefined>>): Promise<'running' | void> {
        const host = this.host(link.serverId);
        const { projectId, id } = link;
        // As stored now: a run its host tells meanwhile goes into the ledger.
        const stored = () => this.links.get(projectId, id) ?? link;
        let live: Listing | undefined;
        const readable = link.state === 'started' && !!link.processId && !!host?.reachable;
        // Not read this pass (still preparing here, or the host unreachable): read its host again.
        if (!readable) this.askAgain.add(link.serverId);
        if (readable) {
            const listingKey = `${link.serverId}\u0000${projectId}`;
            let listing = listings.get(listingKey);
            if (!listing) {
                const read = ++this.events;
                listing = host.list(this.origin(projectId))
                    .then(sandboxes => ({ read, sandboxes: new Map(sandboxes.map(sb => [sb.id, sb])) }), () => undefined);
                listings.set(listingKey, listing);
            }
            live = await listing;
            if (live && !rule<boolean>('listingCurrent', { read: live.read, floor: this.floors.get(id) ?? 0 })) live = undefined;
            // Failed, or older than one already used: this host is read again.
            if (!live) this.askAgain.add(link.serverId);
            if (live) this.floors.set(id, live.read);
        }
        let sandbox = live?.sandboxes.get(link.sandboxId);
        const step = (answers: { lost?: boolean; last?: SandboxChat | null } = {}): ReportStep => this.atomically(() => {
            const answer = rule<ReportStep>('reportStep', {
                link: stored(), current: this.links.get(projectId, id), listed: !!live, sandbox, ...answers,
                host: host && { label: host.label, reachable: host.reachable, serverIdentity: host.serverIdentity },
            }, this.now());
            this.store(answer);
            return answer;
        });
        let { link: at, heard, next } = step();
        if (next.do === 'askLost') {
            const lost = await this.isChatLost(at, sandbox!, host!);
            // Not missing long enough yet, or the host couldn't say: ask again.
            if (!lost) this.askAgain.add(link.serverId);
            ({ link: at, heard, next } = step({ lost }));
        }
        if (next.do === 'askGone') {
            let last: SandboxChat | null;
            try {
                last = await host!.lastChat(at.workspaceId, at.processId!);
            } catch {
                this.askAgain.add(link.serverId);
                return 'running'; // Not answered: ask again next pass.
            }
            ({ link: at, heard, next } = step({ last }));
            if (last && next.do === 'read') sandbox = { ...DELETED_SANDBOX, repos: [], id: at.sandboxId, workspaceId: at.workspaceId, branch: at.branch ?? '', chats: [last] };
        }
        const chat = heard ? sandbox!.chats!.find(c => c.processId === at.processId)! : undefined;
        if (chat) this.noteRemoteChat(at, chat);
        switch (next.do) {
            case 'deliver':
                this.runFound(at, next.run, sandbox);
                return next.then === 'running' ? 'running' : undefined;
            case 'event': {
                const pending = await this.reportPullRequestEvent(at, sandbox!, host!.serverIdentity, next.terminalOnly);
                // The parent chat could not take it yet: read the host again.
                if (pending) this.askAgain.add(link.serverId);
                if (next.then === 'resolved') {
                    this.atomically(() => {
                        const current = this.links.get(projectId, id);
                        if (!pending && current) this.store({ link: current, put: rule('resolved', { link: current, sandbox }, this.now()) });
                    });
                    return;
                }
                return next.then === 'running' ? 'running' : undefined;
            }
            case 'read': {
                if (chat!.status === 'completed' && this.awaitsRunEvent(at, next.key)) {
                    this.askAgain.add(link.serverId);
                    return 'running';
                }
                const result = await host!.readResult(sandbox!.workspaceId, chat!).catch(() => undefined);
                if (!result) this.askAgain.add(link.serverId);
                const { key } = next;
                this.atomically(() => {
                    const current = this.links.get(projectId, id);
                    if (!current) return;
                    const { put, run } = rule<{ put?: StoredLink; run?: ReportedRun }>('resultRead', {
                        link: current, key, result, sandbox, serverIdentity: host!.serverIdentity,
                    }, this.now());
                    this.store({ link: current, put });
                    if (run) this.runFound(at, run, sandbox);
                });
                return;
            }
            default:
                return next.do === 'running' ? 'running' : undefined;
        }
    }

    /**
     * Whether the listed run `key` is still to come from its own server, which
     * tells runs in the order they ended. After {@link RUN_EVENT_WAIT_MS} it is read instead.
     */
    private awaitsRunEvent({ id, serverId }: StoredLink, key: string): boolean {
        if (serverId === LOCAL_SANDBOX_SERVER_ID || !(this.options.awaitRunEvents ?? !!this.options.peerThreads)) return false;
        const now = this.now().getTime();
        const listed = this.listedRuns.get(id);
        if (listed?.key !== key) this.listedRuns.set(id, { key, at: now });
        else if (now - listed.at >= RUN_EVENT_WAIT_MS) {
            this.listedRuns.delete(id);
            return false;
        }
        return true;
    }

    /** Store what a native rule made of a link. */
    private store({ link, put, changed }: { link: StoredLink; put?: StoredLink; changed?: boolean }): void {
        if (put) this.links.put(link.projectId, link.id, put);
        if (changed) this.linksChanged(link.projectId);
    }

    /** Offer a report to the chat that started the thread. */
    private async offer(report: ThreadRunReport): Promise<ThreadRunReportOutcome> {
        try {
            return await this.options.reportRun!(report);
        } catch (error) {
            return { state: 'retry', reason: error instanceof Error ? error.message : String(error) };
        }
    }

    /** Add a run to the thread's ledger, on disk before the parent chat is offered it. */
    private runFound({ projectId, id, serverId }: StoredLink, run: ReportedRun, sandbox?: SandboxInfo): void {
        this.atomically(() => {
            const link = this.links.get(projectId, id);
            if (link) this.store({ link, put: rule('found', { link, run, sandbox, label: this.host(serverId)?.label }) });
        });
    }

    /**
     * Offer the runs in the thread's ledger to its parent chat, oldest first,
     * until one has to wait. A run leaves the ledger only once the chat has it
     * or it is given up on, so a restart or a stopped thread loses none.
     */
    private async offerRuns(projectId: string, id: string): Promise<void> {
        for (;;) {
            const link = this.links.get(projectId, id);
            const report = link && rule<ThreadRunReport | undefined>('nextReport', { link });
            if (!report) return;
            const outcome = await this.offer(report);
            // Re-read: the link may have been removed or advanced while delivering.
            const { settled, error } = this.atomically(() => {
                const current = this.links.get(projectId, id);
                if (!current) return {};
                const offered = rule<{ put?: StoredLink; settled?: boolean; error?: string }>(
                    'offered', { link: current, key: report.key, outcome }, this.now());
                this.store({ link: current, put: offered.put });
                return offered;
            });
            if (error) console.error(`[remote-project-chats] ${error}`);
            if (!settled) return;
        }
    }

    /**
     * Tells the parent chat about a thread's PR that opened, merged or closed
     * since it last heard. True while the event waits to post.
     */
    private async reportPullRequestEvent(link: StoredLink, sandbox: SandboxInfo, serverIdentity: string | undefined, terminalOnly: boolean): Promise<boolean> {
        const { report, pullRequests, pending } = this.atomically(() => {
            const event = rule<{ put?: StoredLink; report?: ThreadRunReport; pullRequests?: PullRequestItem[]; pending?: boolean }>('pullRequestEvent', {
                link, current: this.links.get(link.projectId, link.id), sandbox, terminalOnly, serverIdentity, label: this.host(link.serverId)?.label,
            });
            this.store({ link, put: event.put });
            return event;
        });
        if (!report) return !!pending;
        const outcome = await this.offer(report);
        const delivered = this.atomically(() => {
            const answer = rule<{ put?: StoredLink; pending?: boolean; error?: string }>('pullRequestEventDelivered', {
                link: this.links.get(link.projectId, link.id), key: report.key, pullRequests, outcome,
            });
            this.store({ link, put: answer.put });
            return answer;
        });
        if (delivered.error) console.error(`[remote-project-chats] ${delivered.error}`);
        return !!delivered.pending;
    }

    private async advanceOnce(): Promise<void> {
        for (const projectId of this.links.listWorkspaceIds()) {
            for (const link of this.links.list(projectId)) {
                if (link.state !== 'preparing' || this.asking.has(link.id)) continue;
                await this.advanceLink(link).catch(() => undefined);
            }
        }
    }

    private async advanceLink(link: StoredLink): Promise<void> {
        const host = this.host(link.serverId);
        const next = (read?: 'ok' | 'failed', sandbox?: SandboxInfo) => {
            const step = rule<{ do: 'ask' | 'fetch' | 'wait' | 'send' } | { do: 'finish'; link: StoredLink }>('advance', {
                link, host: host && { label: host.label, reachable: host.reachable }, read, sandbox,
            }, this.now());
            if (step.do === 'finish') this.putKnownLink(link, step.link);
            return step.do;
        };
        const first = next();
        if (first === 'ask' && host) {
            // Not awaited: a server slow to answer does not hold up the other threads.
            void this.ask(link, host)
                .then(refusal => refusal && this.answered(link.projectId, link.id, host, { answer: 'refused', error: refusal.message }))
                .catch(error => console.error(`[remote-project-chats] Could not ask again for thread ${link.id}:`, error));
        }
        if (first !== 'fetch' || !host) return;
        let sandbox: SandboxInfo | undefined;
        try {
            sandbox = await host.get(link.sandboxId);
        } catch {
            next('failed');
            return;
        }
        if (next('ok', sandbox) !== 'send' || !sandbox) return;
        const pending = link.pending!;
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
            if (!host.startChat) throw new SandboxError(500, `${host.label} queues the first chat itself`);
            const processId = await host.startChat(taskSpec, link.id);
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
     * Re-read, in the background, the open PRs a thread remembers that its
     * sandbox no longer tracks (it was removed, or a newer PR replaced it on
     * the repo): a PR merged after the last listing would show open forever.
     * Dashboards are signalled on a change.
     */
    private refreshKnownPullRequests(link: StoredLink, open: PullRequestItem[]): void {
        const read = this.options.pullRequestState;
        if (!read) return;
        const now = this.now().getTime();
        for (const pr of open) {
            const last = this.knownPrReads.get(pr.url);
            if (last && (last.read || now - last.at < KNOWN_PR_STATE_READ_MS)) continue;
            const entry: { at: number; read?: Promise<void> } = { at: now };
            entry.read = (async () => {
                try {
                    const state = await read(pr.url);
                    if (state === (pr.state ?? 'open')) return;
                    this.atomically(() => {
                        const current = this.links.get(link.projectId, link.id);
                        const put = current && rule<StoredLink | undefined>('pullRequestRead', { link: current, url: pr.url, state });
                        if (put) this.store({ link: current, put, changed: true });
                    });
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
        if (!processId || !host.chatMissing) return false;
        const check = rule<'no' | 'found' | 'lost' | 'ask'>('lostCheck', { link, sandbox, lost: this.lostChats.has(link.id) }, this.now());
        if (check === 'found') this.lostChats.delete(link.id);
        if (check !== 'ask') return check === 'lost';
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
        this.putKnownLink(link, rule('finish', { link, update }, this.now()));
    }

    /** The host a project's `runOn.serverId` names; undefined for an unknown remote. */
    private host(serverId: string): SandboxHost | undefined {
        if (serverId === LOCAL_SANDBOX_SERVER_ID) return this.localHost();
        const server = this.options.remoteServers.list().find(s => s.id === serverId);
        if (!server) return undefined;
        const baseUrl = server.effectiveUrl;
        // Every call goes to the server's identity over the event channel.
        const sandboxes = () => createCocClient(SandboxRpc, this.peerTransport(server.label, server.serverIdentity));
        const chats = () => createCocClient(ChatService, this.peerTransport(server.label, server.serverIdentity));
        return {
            label: server.label,
            reachable: !!baseUrl,
            baseUrl,
            // The host takes the whole thread, first chat included, in one `thread.start`.
            firstChatOnHost: true,
            identity: server.serverIdentity,
            create: (body: CreateSandboxRequest, _copy, startedFor) => this.startRemoteThread(server.label, server.serverIdentity, body, startedFor),
            get: async id => {
                try {
                    const { sandbox } = await sandboxes().getSandbox({ id }, { timeoutMs: REQUEST_TIMEOUT_MS });
                    return sandbox ? sandboxJson(sandbox) : undefined;
                } catch (error) {
                    // The host's answer: deleted, not unreachable.
                    if (error instanceof ConnectError && error.code === Code.NotFound) return undefined;
                    return rpcError(error);
                }
            },
            list: async origin => (await sandboxes().listSandboxes({ origin }, { timeoutMs: REQUEST_TIMEOUT_MS }).catch(rpcError))
                .sandboxes.map(sandboxJson),
            purge: async id => { await sandboxes().deleteSandbox({ id, purge: true }, { timeoutMs: REQUEST_TIMEOUT_MS }).catch(rpcError); },
            readResult: async (workspaceId, chat) => {
                const { processId } = chat;
                const service = chats();
                const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
                const { chat: read } = await service.getChat({ id: processId, view: ChatView.FULL, turnsLimit: 4, workspaceId }, { signal });
                if (!read) return undefined;
                const record = processFromChat(read);
                const page = await service.listMessages({ chatId: read.id, pageSize: 4, view: MessageView.FULL }, { signal });
                record.conversationTurns = page.messages.filter(m => m.turn).map(m => turnFromProto(m.turn!));
                const { chat: verified } = await service.getChat({ id: processId, view: ChatView.FULL, turnsLimit: 4, workspaceId }, { signal });
                const proc = record as unknown as AIProcess;
                const verifiedProcess = verified ? processFromChat(verified) as unknown as AIProcess : undefined;
                // Read twice: a run that started meanwhile would mix two runs' messages.
                if (proc?.id !== processId || verifiedProcess?.id !== processId || !finishedRun(verifiedProcess, chat, '')) return undefined;
                return finishedRun(proc, chat, threadRunSummary(proc));
            },
            chatMissing: async (workspaceId, processId) => {
                const service = chats();
                try {
                    await service.getChat({ id: processId, view: ChatView.FULL, turnsLimit: 1, workspaceId }, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
                    return false;
                } catch (error) {
                    return error instanceof ConnectError && error.code === Code.NotFound;
                }
            },
            lastChat: async (workspaceId, processId) => {
                const service = chats();
                try {
                    const { chat } = await service.getChat({ id: processId, view: ChatView.RECORD, workspaceId }, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
                    return chat ? listedChat(processFromChat(chat) as unknown as AIProcess) : null;
                } catch (error) {
                    if (error instanceof ConnectError && error.code === Code.NotFound) return null;
                    throw error;
                }
            },
            ...(server.serverIdentity ? { serverIdentity: server.serverIdentity } : {}),
        };
    }

    /**
     * `thread.start` over the event channel. There is no other way: a remote
     * without the channel is refused with a message naming it, never reached
     * some other way. A retry is safe: it carries the same requestId, which
     * the sandbox manager dedupes.
     */
    private async startRemoteThread(label: string, serverIdentity: string | undefined, body: CreateSandboxRequest, startedFor?: string): Promise<SandboxInfo> {
        const peers = this.options.peerThreads;
        if (!peers) throw new SandboxError(503, 'This server cannot reach other CoC servers (its event channel is off).');
        // It had one when the thread was kept: a new address makes it identify
        // itself again, and only then is it known who answers. Not a refusal, so it is asked again.
        if (!serverIdentity && startedFor) throw new Error('it has not identified itself again yet');
        if (!serverIdentity) throw new SandboxError(409, `${label} has not identified itself to this server yet. Wait until it shows online, then start the thread again.`);
        // A thread asked of one server never starts on another that took its place.
        if (startedFor && startedFor !== serverIdentity) {
            throw new SandboxError(409, `${label} is now a different CoC server than the one this thread was started for, so it was not started there. Start the thread again to run it on the new server.`);
        }
        let sandbox: SandboxInfo | undefined;
        try {
            sandbox = await peers.start(serverIdentity, body);
        } catch (error) {
            if (/no event channel/i.test(error instanceof Error ? error.message : String(error))) throw olderServer(label);
            throw error;
        }
        if (!sandbox) throw olderServer(label);
        return sandbox;
    }

    private localHost(): SandboxHost | undefined {
        const { sandboxes, enqueueLocalChat } = this.options;
        if (!sandboxes || !enqueueLocalChat) return undefined;
        return {
            label: LOCAL_SANDBOX_LABEL,
            reachable: true,
            create: (body, copy) => sandboxes.create(body, { local: true, copy }).catch(error => {
                // In this process, so an error is always the answer.
                throw error instanceof SandboxError ? error
                    : new SandboxError(502, `${LOCAL_SANDBOX_LABEL} did not create a sandbox: ${error instanceof Error ? error.message : String(error)}`);
            }),
            get: id => sandboxes.get(id),
            list: origin => sandboxes.list(origin),
            purge: async id => { await sandboxes.remove(id, { purge: true }); },
            startChat: (body, linkId) => enqueueLocalChat(body, `first-${linkId}`),
            readResult: async (workspaceId, chat) => {
                const proc = await this.options.store.getProcess(chat.processId, workspaceId);
                if (!proc || proc.metadata?.workspaceId !== workspaceId) return undefined;
                return finishedRun(proc, chat, threadRunSummary(proc));
            },
            lastChat: async (workspaceId, processId) => {
                const proc = await this.options.store.getProcess(processId, workspaceId);
                return proc && proc.metadata?.workspaceId === workspaceId ? listedChat(proc) : null;
            },
            serverIdentity: this.options.serverIdentity,
        };
    }

    /**
     * Calls to a remote go to its identity over the event channel; without the
     * channel, or before the remote identified itself, it can't be reached.
     */
    private peerTransport(label: string, serverIdentity: string | undefined) {
        const peers = this.options.peers;
        if (!peers) throw new SandboxError(503, 'This server cannot reach other CoC servers (its event channel is off).');
        if (!serverIdentity) throw new SandboxError(409, `${label} has not identified itself to this server yet. Wait until it shows online.`);
        return peerTransport(peers, serverIdentity, REQUEST_TIMEOUT_MS, label);
    }
}

/** A remote's refusal keeps its own message, like the REST error body did. */
function rpcError(error: unknown): never {
    throw error instanceof ConnectError ? new Error(error.rawMessage) : error;
}

/** What a report reads of a sandbox its host has deleted, besides its ids and chat. */
const DELETED_SANDBOX = { title: '', status: 'removed', rootPath: '', createdAt: '', updatedAt: '' } as const;

/** A stored chat as a sandbox listing would name its last run. */
function listedChat({ id, status, endTime, lastEventAt }: AIProcess): SandboxChat {
    const iso = (at: Date | string | undefined) => at === undefined ? undefined : new Date(at).toISOString();
    return { processId: id, status, ...(endTime ? { endTime: iso(endTime) } : {}), ...(lastEventAt ? { activityAt: iso(lastEventAt) } : {}) } as SandboxChat;
}

/** The finished run's reply and error; undefined when `process` is not the run `chat` lists, or it has neither. */
function finishedRun(process: Pick<AIProcess, 'status' | 'endTime' | 'lastEventAt' | 'error'>, chat: SandboxChat, reply: string | undefined): { reply: string; error?: string } | undefined {
    const { status, endTime, lastEventAt, error } = process;
    return rule('finishedRun', { process: { status, endTime, lastEventAt, error }, chat, reply });
}

type PullRequestItem = NonNullable<RemoteProjectChat['pullRequests']>[number];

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

/** The refusal for a remote whose CoC predates threads over the event channel. */
function olderServer(label: string): SandboxError {
    return new SandboxError(409, `${label} runs an older CoC that cannot take threads from other servers. Update CoC on ${label}, then start the thread again.`);
}
