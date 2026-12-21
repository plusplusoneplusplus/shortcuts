/**
 * projectsModel — pure building blocks for the Projects shell (`features.projectsShell`).
 *
 * A project is any workspace the dashboard already knows about:
 *   - a registered repo or folder is a single-repo project,
 *   - a repo-group virtual workspace (`group-*`) is a multi-repo project, which
 *     may have no members yet (an empty project),
 *   - remote servers' repos and groups are projects listed under their server.
 * Chats are the workspace's top-level processes; a chat's threads are the
 * processes it spawned (`parentProcessId`), at any depth.
 */

import { chatDisplayTitle } from '@plusplusoneplusplus/coc-shared/chat/visible-prompt-text';
import { formatUsageLimitRetryTime, isSandboxClosedFailure, plainChatFailure, isPullRequestSettled, isResidualTasksStatus, parseDashboardChatReference, type RemoteServerRuntimeStatus, type SandboxPullRequestState } from '@plusplusoneplusplus/coc-shared/coc';
import { getRemoteCloneKey, getWorkspaceSelectionId } from '../../repos/cloneIdentity';
import { isRepoGroupWorkspaceId, isVirtualWorkspaceId } from '../../repos/virtualWorkspaceIds';
import { decodeSegment, encodeSegment, hashSegments } from '../../layout/routePath';
import { parseProcessLink } from '../../shared/dashboard-discovery/process-link';

export type ProjectKind = 'repo' | 'group';

export interface ShellProject {
    /** Dashboard selection id: the raw id locally, `remote:<server>:<id>` remotely. */
    selectionId: string;
    /** Raw workspace id on the owning server. */
    workspaceId: string;
    name: string;
    kind: ProjectKind;
    rootPath?: string;
    /** Owning server's base URL; absent for local projects. */
    baseUrl?: string;
    /** Owning server's display label; absent for local projects. */
    serverLabel?: string;
    /** Owning server's registry id; absent for local projects. */
    serverId?: string;
    /** Owning server's connection state when the list was built; absent for local projects. */
    connection?: RemoteServerRuntimeStatus;
    offline?: boolean;
    /** Picked icon and color keys (see projectAppearance); projects only. */
    icon?: string;
    color?: string;
    /** Archived projects are listed apart, under a collapsed Archived section. */
    archived?: boolean;
    /** Pinned on its server (shared with every client); unset when the server doesn't say (older servers). */
    pinned?: boolean;
    /** Place in the user's order on its server (ProjectService.ReorderProjects); unset on older servers. */
    sortOrder?: number;
}

export interface ProjectSection {
    /** Section heading: `Local` or the remote server's label. */
    label: string;
    remote: boolean;
    /** Remote server's registry id, base URL and last-known connection (remote sections only). */
    serverId?: string;
    baseUrl?: string;
    connection?: RemoteServerRuntimeStatus;
    projects: ShellProject[];
    /** The server is online but its project list failed to load (remote sections only). */
    error?: ProjectSectionError;
}

export interface ProjectSectionError {
    message: string;
    /** The server lacks the RPC or route we call: it runs older CoC. */
    outdated: boolean;
    /** The server did not answer at all (tunnel down or restarting). */
    unreachable?: boolean;
}

/** An online remote server whose project list failed to load. */
export interface RemoteSectionFailure extends ProjectSectionError {
    serverId: string;
    serverLabel: string;
    baseUrl?: string;
}

function compareProjects(a: ShellProject, b: ShellProject): number {
    if (a.kind !== b.kind) {return a.kind === 'group' ? -1 : 1;}
    if (a.sortOrder !== undefined && b.sortOrder !== undefined && a.sortOrder !== b.sortOrder) {return a.sortOrder - b.sortOrder;}
    return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
}

function toProject(ws: any): ShellProject | null {
    if (!ws || typeof ws.id !== 'string') {return null;}
    const group = isRepoGroupWorkspaceId(ws.id);
    if (!group && (ws.virtual || isVirtualWorkspaceId(ws.id))) {return null;}
    const remote = getRemoteCloneKey(ws) !== null;
    const remoteInfo = ws.remote as { serverLabel?: string; serverId?: string; connection?: string } | undefined;
    return {
        selectionId: getWorkspaceSelectionId(ws),
        workspaceId: ws.id,
        name: String(ws.name || ws.id),
        kind: group ? 'group' : 'repo',
        ...(typeof ws.rootPath === 'string' && !group ? { rootPath: ws.rootPath } : {}),
        ...(group && typeof ws.projectIcon === 'string' ? { icon: ws.projectIcon } : {}),
        ...(group && typeof ws.projectColor === 'string' ? { color: ws.projectColor } : {}),
        ...(group && typeof ws.archivedAt === 'string' ? { archived: true } : {}),
        ...(group && typeof ws.projectPinned === 'boolean' ? { pinned: ws.projectPinned } : {}),
        ...(group && typeof ws.projectSortOrder === 'number' ? { sortOrder: ws.projectSortOrder } : {}),
        ...(remote ? {
            baseUrl: typeof ws.baseUrl === 'string' ? ws.baseUrl : undefined,
            serverLabel: String(remoteInfo?.serverLabel ?? remoteInfo?.serverId ?? 'Remote'),
            ...(remoteInfo?.serverId ? { serverId: remoteInfo.serverId } : {}),
            ...(remoteInfo?.connection ? { connection: remoteInfo.connection as RemoteServerRuntimeStatus } : {}),
            offline: remoteInfo?.connection === 'offline' || remoteInfo?.connection === 'failed',
        } : {}),
    };
}

/**
 * Build the sidebar's project sections from the local workspace list plus the
 * remote repos and groups that ReposContext aggregates. Local comes first;
 * remote servers follow in label order. Duplicate selection ids are dropped.
 * An online server whose list failed to load (`failures`) keeps its section,
 * with no projects or its cached ones, carrying the error.
 */
export function buildProjectSections(
    localWorkspaces: readonly any[],
    remoteWorkspaces: readonly any[] = [],
    failures: readonly RemoteSectionFailure[] = [],
): ProjectSection[] {
    const seen = new Set<string>();
    const local: ShellProject[] = [];
    const remote = new Map<string, ShellProject[]>();
    for (const ws of [...localWorkspaces, ...remoteWorkspaces]) {
        const project = toProject(ws);
        if (!project || seen.has(project.selectionId)) {continue;}
        seen.add(project.selectionId);
        if (!project.serverLabel) {
            local.push(project);
            continue;
        }
        const list = remote.get(project.serverLabel) ?? [];
        list.push(project);
        remote.set(project.serverLabel, list);
    }
    const failureByLabel = new Map<string, RemoteSectionFailure>();
    for (const failure of failures) {
        failureByLabel.set(failure.serverLabel, failure);
        if (!remote.has(failure.serverLabel)) {remote.set(failure.serverLabel, []);}
    }
    const sections: ProjectSection[] = [{ label: 'Local', remote: false, projects: local.sort(compareProjects) }];
    for (const label of [...remote.keys()].sort((a, b) => a.localeCompare(b))) {
        const projects = remote.get(label)!.sort(compareProjects);
        const first = projects[0];
        const failure = failureByLabel.get(label);
        const serverId = first?.serverId ?? failure?.serverId;
        const baseUrl = first?.baseUrl ?? failure?.baseUrl;
        sections.push({
            label,
            remote: true,
            ...(serverId ? { serverId } : {}),
            ...(baseUrl ? { baseUrl } : {}),
            // A read that failed with an answer means the server is online; no answer means it is not.
            ...(failure ? { connection: failure.unreachable ? 'offline' as const : 'online' as const } : first?.connection ? { connection: first.connection } : {}),
            projects,
            ...(failure ? { error: { message: failure.message, outdated: failure.outdated, ...(failure.unreachable ? { unreachable: true } : {}) } } : {}),
        });
    }
    return sections;
}

/** CoC's built-in workspace for work tied to no repo: where global chats live. */
export const GLOBAL_WORKSPACE_ID = 'global-workspace-00';

export function isGlobalSelection(selectionId: string | null | undefined): boolean {
    return selectionId === GLOBAL_WORKSPACE_ID;
}

/**
 * Split sections into what the sidebar shows: projects (repo groups, which may
 * be empty) per server, every single repo in one flat list for the
 * collapsed Repos section, and archived projects for the Archived section.
 */
export function splitProjects(sections: readonly ProjectSection[]): { projectSections: ProjectSection[]; repos: ShellProject[]; archived: ShellProject[] } {
    const repos: ShellProject[] = [];
    const archived: ShellProject[] = [];
    const projectSections = sections.map(section => {
        repos.push(...section.projects.filter(p => p.kind === 'repo'));
        archived.push(...section.projects.filter(p => p.kind === 'group' && p.archived));
        return { ...section, projects: section.projects.filter(p => p.kind === 'group' && !p.archived) };
    });
    return { projectSections, repos, archived };
}

export function findProject(sections: readonly ProjectSection[], selectionId: string | null | undefined): ShellProject | null {
    if (!selectionId) {return null;}
    for (const section of sections) {
        const match = section.projects.find(p => p.selectionId === selectionId);
        if (match) {return match;}
    }
    return null;
}

// ── Chats and threads ────────────────────────────────────────────────────────

/**
 * `residual`: the reply is finished but background work the agent started (a
 * dev server, a long test run) still runs, so the turn is still open. Kept
 * apart from `working`, which means the agent itself is busy.
 */
export type ThreadState = 'needs-you' | 'working' | 'residual' | 'queued' | 'done' | 'failed' | 'cancelled' | 'limited';

export const THREAD_STATE_LABELS: Record<ThreadState, string> = {
    'needs-you': 'Needs you',
    working: 'Working',
    queued: 'Queued',
    residual: 'Still running',
    done: 'Done',
    failed: 'Failed',
    cancelled: 'Stopped',
    limited: 'Waiting',
};

/** Minimal fields read from a `processes.summaries` entry. */
export interface ProcessSummaryLike {
    id: string;
    workspaceId?: string;
    status?: string;
    parentProcessId?: string;
    title?: string;
    customTitle?: string;
    promptPreview?: string;
    startTime?: string;
    /** When the last turn finished (completed/failed chats). */
    endTime?: string;
    activityAt?: string;
    archived?: boolean;
    pendingAskUserCount?: number;
    /** Open decision cards waiting on the user (whether or not a turn runs). */
    openDecisionCount?: number;
    /** The chat's last Resolve / Reopen (Projects look). */
    resolution?: ThreadResolution;
    /** Cleaned start of the latest assistant reply (summaries only). */
    lastReplyPreview?: string;
    /** What a running chat is doing now: its intent or current todo step (summaries only). */
    liveStatus?: string;
    /** Running chats: ISO time of the last stream output (now while a tool call is open). */
    lastOutputAt?: string;
    /** When CoC retries a chat that hit a provider usage limit (set only while the retry is pending). */
    usageLimitRetryAt?: string;
    /** When the user pinned the chat (ISO time); absent = not pinned. */
    pinnedAt?: string;
}

/** A Resolve or Reopen mark: `at` is when it was set; later activity reopens a resolved chat. */
export interface ThreadResolution {
    resolved: boolean;
    at: string;
}

/** Where a chat stands, as the Projects look lists it. */
export type ThreadStage = 'review' | 'waiting' | 'failed' | 'working' | 'residual' | 'idle' | 'stopped' | 'resolved' | 'limited';

export const THREAD_STAGE_LABELS: Record<ThreadStage, string> = {
    review: 'Ready for review',
    waiting: 'Waiting on you',
    failed: 'Failed',
    working: 'Working',
    residual: 'Finished · still running',
    idle: 'Idle',
    stopped: 'Stopped',
    resolved: 'Resolved',
    limited: 'Waiting',
};

export interface StageInput {
    state: ThreadState;
    activityAt?: string;
    resolution?: ThreadResolution;
    pullRequests?: ReadonlyArray<{ state?: SandboxPullRequestState }>;
}

/**
 * True when a finished chat still has a PR to review: at least one that is
 * not merged or closed. A chat whose PRs all merged (on GitHub or in CoC) is Idle.
 */
export function hasPullRequestsToReview(pullRequests: StageInput['pullRequests']): boolean {
    return !!pullRequests?.some(pr => !isPullRequestSettled(pr));
}

/**
 * Whether a chat counts as resolved: finished (done, failed or stopped) with
 * no activity since its cutoff. The cutoff is its own Resolve mark, none
 * after a Reopen, else `adoptedAt` (a project's switch to the Projects look).
 * Stopping a chat does not resolve it: Stop interrupts work, it does not
 * finish it. A view rule only: continuing a resolved chat reopens it by itself.
 */
export function isThreadResolved(item: StageInput, adoptedAt?: string): boolean {
    if (item.state !== 'done' && item.state !== 'failed' && item.state !== 'cancelled') {return false;}
    const mark = item.resolution;
    const cutoff = mark ? (mark.resolved ? mark.at : undefined) : adoptedAt;
    if (!cutoff) {return false;}
    const activity = Date.parse(item.activityAt ?? '');
    return !Number.isFinite(activity) || activity <= Date.parse(cutoff);
}

/** A chat's stage: live from its run state, question and PRs, except Resolved. */
export function threadStage(item: StageInput, adoptedAt?: string): ThreadStage {
    if (isThreadResolved(item, adoptedAt)) {return 'resolved';}
    switch (item.state) {
        case 'working': case 'queued': return 'working';
        case 'residual': return 'residual';
        case 'needs-you': return 'waiting';
        case 'failed': return 'failed';
        case 'limited': return 'limited';
        case 'cancelled': return 'stopped';
        default: return hasPullRequestsToReview(item.pullRequests) ? 'review' : 'idle';
    }
}

/** A listed thread's stage, the same one that picks its group in the Threads tab. */
export function itemStage(item: StageInput & { resolved?: boolean }): ThreadStage {
    return item.resolved ? 'resolved' : threadStage(item);
}

/** True when someone marked the chat resolved and it has had no activity since: it leaves Recents. */
export function isMarkedResolved(summary: ProcessSummaryLike): boolean {
    return summary.resolution?.resolved === true && isThreadResolved(summaryStageInput(summary));
}

/** A summary's stage input. */
export function summaryStageInput(summary: ProcessSummaryLike): StageInput {
    return { state: threadState(summary), activityAt: summary.activityAt ?? summary.startTime, ...(summary.resolution ? { resolution: summary.resolution } : {}) };
}

export function threadState(summary: ProcessSummaryLike): ThreadState {
    if ((summary.openDecisionCount ?? 0) > 0 && summary.status !== 'cancelled') {return 'needs-you';}
    // A posted ask_user question outlives its turn, so it needs the user whatever the status.
    if ((summary.pendingAskUserCount ?? 0) > 0 && summary.status !== 'cancelled') {return 'needs-you';}
    // Also after the turn ended, while a command it started still runs.
    if (summary.status !== 'cancelled' && isResidualTasksStatus(summary.liveStatus)) {return 'residual';}
    switch (summary.status) {
        case 'running': case 'cancelling': return 'working';
        case 'queued': return 'queued';
        case 'failed':
            if (usageLimitWaiting(summary.usageLimitRetryAt)) {return 'limited';}
            // A closed sandbox ended the run, not a fault in the work.
            return isSandboxClosedFailure(summary.lastReplyPreview) ? 'done' : 'failed';
        case 'cancelled': return 'cancelled';
        default: return 'done';
    }
}

/** True for a valid retry time: the chat waits out a provider usage limit and needs nobody. */
export function usageLimitWaiting(retryAt: string | undefined): boolean {
    return !!retryAt && Number.isFinite(Date.parse(retryAt));
}

/** Retry time, with the day for limits that do not end today. */
export function usageLimitRetryLine(retryAt: string, now = Date.now()): string {
    return `Retries at ${formatUsageLimitRetryTime(Date.parse(retryAt), now)}`;
}

export function chatTitle(summary: ProcessSummaryLike): string {
    return chatDisplayTitle(summary) || 'Untitled chat';
}

export interface ShellThread {
    summary: ProcessSummaryLike;
    title: string;
    state: ThreadState;
    /** 0 for a thread the chat started itself, 1+ for threads of threads. */
    depth: number;
}

export interface ShellChat {
    summary: ProcessSummaryLike;
    title: string;
    state: ThreadState;
    threads: ShellThread[];
    /** Threads that need an answer or failed. */
    attention: number;
}

function activityTime(summary: ProcessSummaryLike): number {
    const t = Date.parse(summary.activityAt ?? summary.startTime ?? '');
    return Number.isFinite(t) ? t : 0;
}

function startTime(summary: ProcessSummaryLike): number {
    const t = Date.parse(summary.startTime ?? '');
    return Number.isFinite(t) ? t : 0;
}

/**
 * Group a flat summary list into chats and their threads. A summary whose
 * parent is not in the list is a chat. Threads keep spawn order (oldest first),
 * descendants directly after their parent; chats sort by latest activity in
 * the whole tree. Archived chats are left out.
 */
export function buildChats(summaries: readonly ProcessSummaryLike[]): ShellChat[] {
    const byId = new Map(summaries.map(s => [s.id, s]));
    const children = new Map<string, ProcessSummaryLike[]>();
    const roots: ProcessSummaryLike[] = [];
    for (const summary of summaries) {
        const parent = summary.parentProcessId;
        if (parent && parent !== summary.id && byId.has(parent)) {
            const list = children.get(parent) ?? [];
            list.push(summary);
            children.set(parent, list);
        } else {
            roots.push(summary);
        }
    }
    const chats: Array<ShellChat & { latest: number }> = [];
    for (const root of roots) {
        if (root.archived) {continue;}
        const threads: ShellThread[] = [];
        const visited = new Set<string>([root.id]);
        let latest = activityTime(root);
        const walk = (parentId: string, depth: number) => {
            const list = [...(children.get(parentId) ?? [])].sort((a, b) => startTime(a) - startTime(b));
            for (const child of list) {
                if (visited.has(child.id)) {continue;}
                visited.add(child.id);
                latest = Math.max(latest, activityTime(child));
                threads.push({ summary: child, title: chatTitle(child), state: threadState(child), depth });
                walk(child.id, depth + 1);
            }
        };
        walk(root.id, 0);
        chats.push({
            summary: root,
            title: chatTitle(root),
            state: threadState(root),
            threads,
            attention: threads.filter(t => t.state === 'needs-you' || t.state === 'failed').length,
            latest,
        });
    }
    chats.sort((a, b) => b.latest - a.latest);
    return chats.map(({ latest: _latest, ...chat }) => chat);
}

/** Locate the chat that owns a task id, whether it is the chat itself or one of its threads. */
export function findChatForTask(chats: readonly ShellChat[], taskId: string | null | undefined): { chat: ShellChat; thread: ShellThread | null } | null {
    if (!taskId) {return null;}
    for (const chat of chats) {
        if (chat.summary.id === taskId) {return { chat, thread: null };}
        const thread = chat.threads.find(t => t.summary.id === taskId);
        if (thread) {return { chat, thread };}
    }
    return null;
}

/**
 * The workspace a chat or thread lives in. A project lists its members' chats
 * too, and those must open against their own workspace, not the project's.
 */
export function taskWorkspaceId(chats: readonly ShellChat[], taskId: string | null | undefined, fallback: string): string {
    const found = findChatForTask(chats, taskId);
    const summary = found?.thread?.summary ?? found?.chat.summary;
    return summary?.workspaceId || fallback;
}

// ── Routes ───────────────────────────────────────────────────────────────────

/** An artifact open on the Artifacts page: its source's selection id (`remote:<server>:<id>` for a connected server) and its id. */
export interface ArtifactRef { selectionId: string; artifactId: string }

/**
 * The shell reuses the classic `#repos/<selectionId>/chats/<taskId>` hashes, so
 * links, pop-outs and the new-chat composer's post-send navigation all land in
 * the right place whichever shell is on.
 */
export type ShellRoute =
    | { kind: 'home' }
    | { kind: 'inbox' }
    | { kind: 'plugins' }
    | { kind: 'projects' }
    /** `open`: the artifact shown beside the list (`#artifacts/<workspaceId>/<artifactId>`). */
    | { kind: 'artifacts'; open?: ArtifactRef }
    | { kind: 'scheduled' }
    | { kind: 'search' }
    | { kind: 'messages'; chatId: string | null }
    | { kind: 'project'; selectionId: string }
    | { kind: 'new-chat'; selectionId: string }
    | { kind: 'chat'; selectionId: string; taskId: string }
    /** A chat this local project runs in a remote sandbox (by link id). */
    | { kind: 'remote-chat'; selectionId: string; linkId: string; processId?: string }
    /** A `#chat-references/…` link, held until its chat is found (see `DashboardChatReferenceRoute`). */
    | { kind: 'chat-reference'; hash: string }
    /** A `#process/<id>` link, held until the chat is found by id (see `ProcessLinkRoute`). */
    | { kind: 'process-link'; hash: string };

export function parseShellRoute(hash: string): ShellRoute {
    if (hash === '#chat-references' || hash.startsWith('#chat-references/')) {return { kind: 'chat-reference', hash };}
    if (parseProcessLink(hash)) {return { kind: 'process-link', hash };}
    const segments = hashSegments(hash.split('?')[0]);
    if (segments[0] === 'inbox') {return { kind: 'inbox' };}
    if (segments[0] === 'plugins') {return { kind: 'plugins' };}
    if (segments[0] === 'projects') {return { kind: 'projects' };}
    if (segments[0] === 'artifacts') {
        return segments[1] && segments[2]
            ? { kind: 'artifacts', open: { selectionId: decodeSegment(segments[1]), artifactId: decodeSegment(segments[2]) } }
            : { kind: 'artifacts' };
    }
    if (segments[0] === 'scheduled') {return { kind: 'scheduled' };}
    if (segments[0] === 'search') {return { kind: 'search' };}
    if (segments[0] === 'messages') {return { kind: 'messages', chatId: segments[1] ? decodeSegment(segments[1]) : null };}
    if (segments[0] !== 'repos' || !segments[1]) {return { kind: 'home' };}
    const selectionId = decodeSegment(segments[1]);
    if (segments[2] === 'remote-chats' && segments[3]) {
        return segments[4]
            ? { kind: 'remote-chat', selectionId, linkId: decodeSegment(segments[3]), processId: decodeSegment(segments[4]) }
            : { kind: 'remote-chat', selectionId, linkId: decodeSegment(segments[3]) };
    }
    if (segments[2] === 'chats' || segments[2] === 'activity') {
        return segments[3]
            ? { kind: 'chat', selectionId, taskId: decodeSegment(segments[3]) }
            : { kind: 'new-chat', selectionId };
    }
    return { kind: 'project', selectionId };
}

/**
 * The workspace selection the Projects look has open for `hash`, or null on
 * pages with no project (Home, Inbox, global chats...). The Projects look
 * routes from the hash and never sets `selectedRepoId`, so this is its
 * equivalent for things like the active-workspace report.
 */
export function shellRouteSelectionId(hash: string): string | null {
    const route = parseShellRoute(hash);
    const selectionId = route.kind === 'project' || route.kind === 'chat' || route.kind === 'new-chat' || route.kind === 'remote-chat'
        ? route.selectionId
        : null;
    return selectionId && !isGlobalSelection(selectionId) ? selectionId : null;
}

const PANEL_THREAD_PARAM = 'thread';

/** The thread open in the project panel, kept in the hash (`…?thread=<id>`) so Back closes it and reloads reopen it. */
export function panelThreadFromHash(hash: string): string | null {
    const query = hash.split('?')[1];
    return query ? new URLSearchParams(query).get(PANEL_THREAD_PARAM) || null : null;
}

/** `hash` with the panel thread set to `threadId` (or removed for null); other query params stay. */
export function withPanelThread(hash: string, threadId: string | null): string {
    const at = hash.indexOf('?');
    const path = at < 0 ? hash : hash.slice(0, at);
    const params = new URLSearchParams(at < 0 ? '' : hash.slice(at + 1));
    if (threadId) params.set(PANEL_THREAD_PARAM, threadId);
    else params.delete(PANEL_THREAD_PARAM);
    const query = params.toString();
    return query ? `${path}?${query}` : path;
}

/**
 * The chat a "View thread" style link opens: a `#chat-references/<server>/<workspace>/<process>`
 * link (not an artifact one) or a `#repos/<selection>/chats/<process>` link; null for anything else.
 */
export function linkedChatProcessId(href: string | null | undefined): string | null {
    if (!href) {return null;}
    if (href.startsWith('#chat-references/')) {
        const reference = parseDashboardChatReference(href);
        return reference && reference.artifactPath === undefined ? reference.processId : null;
    }
    const segments = hashSegments(href.split('?')[0]);
    return segments[0] === 'repos' && segments[2] === 'chats' && segments[3] && segments.length === 4
        ? decodeSegment(segments[3]) : null;
}

/**
 * A project's panel thread id for a chat id: the thread row with that id, a
 * sandbox thread whose chat it is (`sandbox:<link>` for the linked chat,
 * `sandbox:<link>:<process>` for another chat in its sandbox), or null when
 * the project lists no such thread.
 */
export function projectThreadIdForChat(
    chatId: string,
    threads: readonly { id: string; processId?: string; linkId?: string }[],
    sandboxLinks: readonly { id: string; chatId: string }[] = [],
): string | null {
    if (threads.some(t => t.id === chatId)) {return chatId;}
    const link = sandboxLinks.find(l => l.chatId === chatId);
    if (link) {return `sandbox:${link.id}`;}
    return threads.find(t => t.linkId && t.processId === chatId)?.id ?? null;
}

/** A project sandbox chat link (a `SandboxThread`), as `projectThreadPageHash` reads it. */
export interface SandboxThreadLink {
    id: string;
    /** The linked chat. */
    chatId?: string;
    workspaceId?: string;
    sandboxId?: string;
    /** Other chats in the link's sandbox. */
    sandboxChats?: readonly { chatId: string }[];
}

/**
 * The full page of a project's thread, where narrow screens open it (the
 * Threads panel is hidden there): a chat in one of the project's sandboxes
 * opens the way the Inbox opens it (`#repos/<project>/remote-chats/<link>`),
 * any other listed chat as a project chat page. `href` is the clicked link;
 * a `#chat-references/…/sandbox-<id>/…` one names the sandbox even when its
 * chat is not listed yet. Null when the project lists no such chat.
 */
export function projectThreadPageHash(
    selectionId: string,
    chatId: string,
    chats: readonly ShellChat[],
    sandboxLinks: readonly SandboxThreadLink[],
    href?: string | null,
): string | null {
    for (const link of sandboxLinks) {
        if (link.chatId === chatId) {return remoteChatHash(selectionId, link.id);}
        if (link.sandboxChats?.some(c => c.chatId === chatId)) {return remoteChatHash(selectionId, link.id, chatId);}
    }
    const reference = href?.startsWith('#chat-references/') ? parseDashboardChatReference(href) : null;
    const workspace = reference?.workspaceId ?? '';
    if (workspace.startsWith('sandbox-')) {
        const link = sandboxLinks.find(l => l.workspaceId === workspace || l.sandboxId === workspace.slice('sandbox-'.length));
        if (link) {return remoteChatHash(selectionId, link.id, chatId);}
    }
    return findChatForTask(chats, chatId) ? chatHash(selectionId, chatId) : null;
}

/** The full page of a Threads panel row id (`<chat>`, `sandbox:<link>` or `sandbox:<link>:<process>`). */
export function panelThreadPageHash(selectionId: string, threadId: string): string {
    if (!threadId.startsWith('sandbox:')) {return chatHash(selectionId, threadId);}
    const rest = threadId.slice('sandbox:'.length);
    const at = rest.indexOf(':');
    return at < 0 ? remoteChatHash(selectionId, rest) : remoteChatHash(selectionId, rest.slice(0, at), rest.slice(at + 1));
}

export function projectHash(selectionId: string): string {
    return `#repos/${encodeSegment(selectionId)}/project`;
}

/**
 * Where a link to a project's own chat lands in the Projects look: the project
 * page, which shows that chat. The link's `?…` params (a panel thread, a turn
 * to jump to) carry over.
 */
export function projectOwnChatHash(selectionId: string, linkHash: string): string {
    const at = linkHash.indexOf('?');
    return projectHash(selectionId) + (at < 0 ? '' : linkHash.slice(at));
}

/** The `?turnIndex=` (or `?turn=`) a chat link asks to jump to, or undefined. */
export function turnIndexFromHash(hash: string): number | undefined {
    const query = hash.split('?')[1];
    const params = new URLSearchParams(query ?? '');
    const raw = params.get('turnIndex') ?? params.get('turn');
    return raw !== null && /^\d+$/.test(raw) && Number.isSafeInteger(Number(raw)) ? Number(raw) : undefined;
}

export function newChatHash(selectionId: string): string {
    return `#repos/${encodeSegment(selectionId)}/chats`;
}

export function chatHash(selectionId: string, taskId: string): string {
    return `#repos/${encodeSegment(selectionId)}/chats/${encodeSegment(taskId)}`;
}

/** A project sandbox chat: the linked chat, or (`processId`) another chat in the same sandbox. */
export function remoteChatHash(selectionId: string, linkId: string, processId?: string): string {
    return `#repos/${encodeSegment(selectionId)}/remote-chats/${encodeSegment(linkId)}${processId ? `/${encodeSegment(processId)}` : ''}`;
}

export const INBOX_HASH = '#inbox';
export const PLUGINS_HASH = '#plugins';
export const PROJECTS_HASH = '#projects';
export const ARTIFACTS_HASH = '#artifacts';
/** One artifact open on the Artifacts page, so Back closes it and the URL can be shared or reloaded. */
export function artifactHash(selectionId: string, artifactId: string): string {
    return `${ARTIFACTS_HASH}/${encodeSegment(selectionId)}/${encodeSegment(artifactId)}`;
}
export const SCHEDULED_HASH = '#scheduled';
export const SEARCH_HASH = '#search';
export const MESSAGES_HASH = '#messages';
/** One Teams chat in the Messages view. */
export function messagesChatHash(chatId: string): string {
    return `${MESSAGES_HASH}/${encodeSegment(chatId)}`;
}
/** A new chat in no project (the Global workspace). */
export const NEW_GLOBAL_CHAT_HASH = newChatHash(GLOBAL_WORKSPACE_ID);

// ── Pinned ───────────────────────────────────────────────────────────────────

/** A thread was pinned or unpinned in this window: the sidebar's Pinned list reads again. */
export const THREAD_PINS_CHANGED_EVENT = 'coc-projects-thread-pins-changed';

export function notifyThreadPinsChanged(): void {
    if (typeof window !== 'undefined') window.dispatchEvent(new Event(THREAD_PINS_CHANGED_EVENT));
}

/**
 * Pinned chats, kept per browser. Projects pin on their server
 * (`ShellProject.pinned`); project keys stay here only for servers too old to
 * say, and are moved to the server once it does (`effectivePinned`).
 */
export const PINNED_KEY = 'coc-projects-shell-pinned';

export type PinRef = { kind: 'project'; selectionId: string } | { kind: 'chat'; taskId: string };

export function pinKey(ref: PinRef): string {
    return ref.kind === 'project' ? `project:${ref.selectionId}` : `chat:${ref.taskId}`;
}

export function readPinned(storage: Pick<Storage, 'getItem'> | undefined = safeStorage()): string[] {
    try {
        const parsed: unknown = JSON.parse(storage?.getItem(PINNED_KEY) ?? '[]');
        return Array.isArray(parsed) ? parsed.filter((k): k is string => typeof k === 'string') : [];
    } catch {
        return [];
    }
}

/** Pins at the top (newest pin first) or unpins. Returns the new list. */
export function togglePinned(pinned: readonly string[], key: string): string[] {
    return pinned.includes(key) ? pinned.filter(k => k !== key) : [key, ...pinned];
}

export function writePinned(pinned: readonly string[], storage: Pick<Storage, 'setItem'> | undefined = safeStorage()): void {
    try { storage?.setItem(PINNED_KEY, JSON.stringify(pinned)); } catch { /* private mode */ }
}

function safeStorage(): Storage | undefined {
    try { return typeof window === 'undefined' ? undefined : window.localStorage; } catch { return undefined; }
}

export type PinnedEntry = { key: string; kind: 'project'; project: ShellProject } | { key: string; kind: 'chat'; chat: ShellChat };

/** Resolve pin keys against what the sidebar knows, in pin order; unknown keys are skipped. */
export function resolvePinned(pinned: readonly string[], projects: readonly ShellProject[], chats: readonly ShellChat[]): PinnedEntry[] {
    const out: PinnedEntry[] = [];
    for (const key of pinned) {
        if (key.startsWith('project:')) {
            const project = projects.find(p => p.selectionId === key.slice('project:'.length));
            if (project) {out.push({ key, kind: 'project', project });}
        } else if (key.startsWith('chat:')) {
            const chat = chats.find(c => c.summary.id === key.slice('chat:'.length));
            if (chat) {out.push({ key, kind: 'chat', chat });}
        }
    }
    return out;
}

/**
 * The pin keys the sidebar shows, in order: projects pinned on their server
 * (local first, then remote servers, each in the user's order), then the
 * browser's own keys (chats, and projects on servers that don't keep pins).
 * Also returns the browser's project keys a server now keeps, to move there.
 */
export function effectivePinned(local: readonly string[], projects: readonly ShellProject[]): { pinned: string[]; toMigrate: ShellProject[] } {
    const byKey = new Map(projects.map(p => [pinKey({ kind: 'project', selectionId: p.selectionId }), p]));
    const serverPinned = projects.filter(p => p.pinned === true);
    const serverKeys = serverPinned.map(p => pinKey({ kind: 'project', selectionId: p.selectionId }));
    const toMigrate: ShellProject[] = [];
    const rest: string[] = [];
    for (const key of local) {
        const project = byKey.get(key);
        if (project?.pinned !== undefined) {
            if (!project.pinned) {toMigrate.push(project);}
            continue;
        }
        rest.push(key);
    }
    return { pinned: [...serverKeys, ...rest], toMigrate };
}

/** Pins and places the sidebar shows before the server confirms them. */
export interface ProjectOverrides {
    pinned: Readonly<Record<string, boolean>>;
    sortOrder: Readonly<Record<string, number>>;
}

export const NO_PROJECT_OVERRIDES: ProjectOverrides = { pinned: {}, sortOrder: {} };

/** Sections with the pending pins and places applied, re-sorted. */
export function applyProjectOverrides(sections: readonly ProjectSection[], overrides: ProjectOverrides): ProjectSection[] {
    if (Object.keys(overrides.pinned).length === 0 && Object.keys(overrides.sortOrder).length === 0) {return [...sections];}
    return sections.map(section => ({
        ...section,
        projects: section.projects.map(p => ({
            ...p,
            ...(p.selectionId in overrides.pinned ? { pinned: overrides.pinned[p.selectionId] } : {}),
            ...(p.selectionId in overrides.sortOrder ? { sortOrder: overrides.sortOrder[p.selectionId] } : {}),
        })).sort(compareProjects),
    }));
}

/**
 * Places for a dragged list: the projects keep the sort_order values they
 * hold, handed out in the new order (as the server's UpdateProject
 * sort_order moves do).
 */
export function reorderedSortOrders(projects: readonly ShellProject[], newOrder: readonly string[]): Record<string, number> {
    const slots = projects.map(p => p.sortOrder ?? 0).sort((a, b) => a - b);
    return Object.fromEntries(newOrder.map((selectionId, i) => [selectionId, slots[i] ?? 0]));
}

/** The one id that moved between two orders of the same ids (a drag), or null. */
export function movedId(before: readonly string[], after: readonly string[]): string | null {
    if (before.length !== after.length) {return null;}
    for (const id of before) {
        const a = before.filter(x => x !== id);
        const b = after.filter(x => x !== id);
        if (before.indexOf(id) !== after.indexOf(id) && a.every((x, i) => x === b[i])) {return id;}
    }
    return null;
}

/**
 * The new order after dragging `moved` onto `target` (above or below it).
 * Returns null when nothing moves.
 */
export function reorderIds(ids: readonly string[], moved: string, target: string, position: 'above' | 'below'): string[] | null {
    if (moved === target || !ids.includes(moved) || !ids.includes(target)) {return null;}
    const rest = ids.filter(id => id !== moved);
    const at = rest.indexOf(target) + (position === 'below' ? 1 : 0);
    const next = [...rest.slice(0, at), moved, ...rest.slice(at)];
    return next.every((id, i) => id === ids[i]) ? null : next;
}

// ── Formatting ───────────────────────────────────────────────────────────────

export function timeAgo(iso: string | undefined, now = Date.now()): string {
    const t = Date.parse(iso ?? '');
    if (!Number.isFinite(t)) {return '';}
    const minutes = Math.max(0, Math.round((now - t) / 60000));
    if (minutes < 1) {return 'now';}
    if (minutes < 60) {return `${minutes}m`;}
    const hours = Math.round(minutes / 60);
    return hours < 48 ? `${hours}h` : `${Math.round(hours / 24)}d`;
}

/** "#123" for a pull request URL, else the URL's last segment. */
export function prLabel(url: string): string {
    const m = /\/pull(?:requests?)?\/(\d+)/.exec(url);
    return m ? `#${m[1]}` : url.split('/').filter(Boolean).pop() ?? url;
}

// ── Read state ───────────────────────────────────────────────────────────────

/** The seen stamp a finished chat gets when read: its end time as ISO. Null while it runs. */
export function seenStampFor(summary: Pick<ProcessSummaryLike, 'status' | 'endTime'>): string | null {
    if (summary.status !== 'completed' && summary.status !== 'failed') {return null;}
    const t = Date.parse(summary.endTime ?? '');
    return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

/** A finished chat whose last result has not been read (same rule as the server's unread counts). */
export function isUnread(summary: Pick<ProcessSummaryLike, 'id' | 'status' | 'endTime'>, seen: Readonly<Record<string, string>>): boolean {
    const stamp = seenStampFor(summary);
    return stamp !== null && seen[summary.id] !== stamp;
}

/**
 * A thread row's status line: the start of its latest reply, without the
 * markdown markers a preview keeps (headings, bold, a leading bullet or quote).
 */
export function statusLine(preview: string | undefined): string {
    return plainChatFailure(preview ?? '')
        .replace(/(\*\*|__)/g, '')
        .replace(/(^|\s)#{1,6}\s+/g, '$1')
        .replace(/^\s*(?:[-*>]|\d+\.)\s+/, '')
        .replace(/\s+/g, ' ')
        .trim();
}
