/**
 * What a project (repo group) shows across its repos, run natively
 * (`rust/core/src/project_activity`): token usage, notifications, group
 * search, which chats it owns or archives, and the repo lists of the "Add
 * context" pickers. The aggregated chat list is in `project-chat-feed.ts`,
 * the MCP servers in `workspace-mcp.ts`.
 *
 * The caller keeps the process store, the queues, the network and its
 * subscriptions; it passes the few fields a decision reads and applies the
 * answer to its own records.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import type { TokenUsage } from './generated-agent-contract';
import { observed } from './observe';
import { repoGroupRegistrySnapshot, runRepoGroupOp, type RepoGroupMember, type RepoGroupRegistry } from './repo-groups';
import { type NativeDatabase, nativeDatabaseHandle, withSqliteError } from './sqlite';

/** The slice of the addon this capability needs. */
export interface NativeProjectActivityAddon {
    projectActivityRun: typeof Bindings.projectActivityRun;
    projectFolderSize: typeof Bindings.projectFolderSize;
    NativeProjectChats: typeof Bindings.NativeProjectChats;
    NativeProjectChatFeed: typeof Bindings.NativeProjectChatFeed;
    NativeProjectNotifier: typeof Bindings.NativeProjectNotifier;
}

const ADDON_EXPORTS: readonly (keyof NativeProjectActivityAddon)[] = [
    'projectActivityRun',
    'projectFolderSize',
    'NativeProjectChats',
    'NativeProjectChatFeed',
    'NativeProjectNotifier',
];

let cached: NativeProjectActivityAddon | undefined;

/** Required capability; a missing or stale addon is a hard error. */
export function loadNativeProjectActivity(): NativeProjectActivityAddon {
    if (cached) return cached;
    const addon = loadNativeAddon() as Record<string, unknown> | null;
    if (addon && ADDON_EXPORTS.every(name => typeof addon[name] === 'function')) {
        return (cached = addon as unknown as NativeProjectActivityAddon);
    }
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the project activity capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/** Runs one stateless operation; `undefined` when it answers nothing. */
export function runProjectActivityOp<T>(op: { op: string } & Record<string, unknown>): T {
    return (JSON.parse(loadNativeProjectActivity().projectActivityRun(JSON.stringify(op))) ?? undefined) as T;
}

// ---------------------------------------------------------------- chats

/** A chat moved between a repo and its project. */
export interface ProjectChatMove {
    id: string;
    from: string;
    to: string;
    /** Moved back to the repo it came from. */
    restored: boolean;
}

/** What a project reads and moves in the process database. */
export class ProjectChatsStore {
    private readonly native: Bindings.NativeProjectChats;

    constructor(database: NativeDatabase) {
        this.native = observed(new (loadNativeProjectActivity().NativeProjectChats)(nativeDatabaseHandle(database)), 'projectChats');
    }

    /** The chats of a workspace whose messages hold every word of `query`, each with a snippet. */
    search(workspaceId: string, query: string): Map<string, string> {
        return new Map(withSqliteError(() => this.native.search(workspaceId, query)) as Array<[string, string]>);
    }

    /** The shown chat folder of each filed chat of a workspace. */
    folders(workspaceId: string): Map<string, { folderId: string; folderName: string }> {
        return new Map(withSqliteError(() => this.native.folders(workspaceId))
            .map(([chat, folderId, folderName]) => [chat, { folderId, folderName }]));
    }

    /** How many pull requests, of any repo, each of these bare task ids is bound to. */
    pullRequestCounts(taskIds: string[]): Map<string, number> {
        return new Map(withSqliteError(() => this.native.pullRequestCounts(taskIds)).map(({ taskId, count }) => [taskId, count]));
    }

    /**
     * Moves the idle chats of each repo in `owners` into its project, and
     * chats back to a `registered` repo whose reason to move went away, with
     * their wake-ups and their record in the `pads` documents collection.
     */
    reconcile(owners: ReadonlyMap<string, string>, registered: Iterable<string>, pads: string): ProjectChatMove[] {
        const pairs = [...owners].map(([repo, project]) => [repo, project]);
        return JSON.parse(withSqliteError(() => this.native.reconcile(pairs, [...registered], pads))) as ProjectChatMove[];
    }
}

/**
 * The project that owns each repo's chats: repos in exactly one project, and
 * only where that project keeps chats (no `memberChatsInRepos`).
 */
export async function projectChatOwners(dataDir: string, store: RepoGroupRegistry): Promise<Map<string, string>> {
    return new Map(runRepoGroupOp<Array<[string, string]>>(dataDir, { op: 'chatOwners', workspaces: await repoGroupRegistrySnapshot(store) }));
}

/** A chat as the resolved-thread archiver reads it. */
export interface ResolvedThreadEntry {
    id: string;
    status: string;
    startTime: string;
    endTime?: string;
    lastEventAt?: string;
    activityAt?: string;
    archived?: boolean;
    pinnedAt?: string;
    botControl?: unknown;
    pendingAskUserCount?: number;
    openDecisionCount?: number;
    resolution?: { resolved: boolean; at: string };
}

/**
 * The chats resolved since before `cutoff` (epoch ms), by their Resolve mark
 * or else their last activity, that nothing keeps: the orchestrator, chats in
 * the queue (`active`), pinned and bot-controlled chats and chats waiting on
 * the user stay.
 */
export function dueResolvedThreads(input: {
    entries: readonly ResolvedThreadEntry[];
    group: { adoptedAt?: string; orchestratorProcessId?: string; threadMarks?: Record<string, { resolved: boolean; at: string }> };
    active: Iterable<string>;
    cutoff: number;
}): string[] {
    const { adoptedAt, orchestratorProcessId, threadMarks } = input.group;
    return runProjectActivityOp({
        op: 'dueThreads',
        entries: input.entries.map(e => ({
            id: e.id, status: e.status, startTime: e.startTime, endTime: e.endTime, lastEventAt: e.lastEventAt, activityAt: e.activityAt,
            archived: e.archived, pinnedAt: e.pinnedAt, botControl: !!e.botControl, pendingAskUserCount: e.pendingAskUserCount,
            openDecisionCount: e.openDecisionCount, resolution: e.resolution,
        })),
        group: { adoptedAt, orchestratorProcessId, threadMarks },
        active: [...input.active],
        cutoff: input.cutoff,
    });
}

// ---------------------------------------------------------------- notifications

export type ProjectNotificationKind = 'needs_input' | 'project_chat' | 'thread';

export interface ProjectNotificationSwitchSet {
    needsInput?: boolean;
    projectChat?: boolean;
    threads?: boolean;
}

/** An event as native code makes it; the caller adds `threadId` for local chats, and the time. */
export interface ProjectChatNotification {
    projectId: string;
    projectName: string;
    chatId: string;
    kind: ProjectNotificationKind;
    title: string;
    body: string;
    projectChat: boolean;
}

/** The project a notification is for. */
export interface NotifiedProject {
    id: string;
    name: string;
    orchestratorProcessId?: string;
    notifications?: ProjectNotificationSwitchSet;
}

/** The fields of a chat a notification shows. */
export interface NotifiedChat {
    id: string;
    workspaceId?: string;
    customTitle?: string;
    title?: string;
    promptPreview?: string;
}

/** A thread's chat on another server. */
export interface NotifiedRemoteChat {
    linkId: string;
    chatId: string;
    linkChat: boolean;
    title: string;
    lastReplyPreview?: string;
}

export type ProjectChatChange = 'ask' | 'decision' | 'failed' | 'finished';

/** The project's notification switches with the defaults (threads off) filled in. */
export function effectiveNotificationSwitches(set: ProjectNotificationSwitchSet | undefined): Required<ProjectNotificationSwitchSet> {
    return runProjectActivityOp({ op: 'notificationSwitches', set });
}

/** Remembers what each chat looked like last, to tell what changed. A chat seen first only sets the baseline. */
export class ProjectChatWatcher {
    private readonly native = new (loadNativeProjectActivity().NativeProjectNotifier)();

    changed(chat: { id: string; status: string; asks: number; openDecisionIds: string[] }): { change: ProjectChatChange; decisionId?: string } | undefined {
        const { id, status, asks, openDecisionIds } = chat;
        return this.native.changed(id, status, asks, openDecisionIds) as { change: ProjectChatChange; decisionId?: string } | null ?? undefined;
    }

    remoteChanged(chat: { linkId: string; chatId: string; status: string; endTime?: string; asks: number; openDecisions: number }): ProjectChatChange | undefined {
        const { linkId, chatId, status, endTime, asks, openDecisions } = chat;
        return this.native.remoteChanged(`${linkId}:${chatId}`, status, endTime ?? '', asks, openDecisions)?.change as ProjectChatChange | undefined;
    }
}

/**
 * The event a change makes, or `undefined` when the project's switches hold
 * it back. `text` is the chat's error or result, `question` what it asks.
 */
export function projectChatNotification(input: {
    change: ProjectChatChange;
    chat: NotifiedChat;
    project: NotifiedProject;
    text?: string;
    question?: string;
    /** The decision is a push the chat was refused. */
    notAuthorized?: boolean;
}): ProjectChatNotification | undefined {
    return runProjectActivityOp({ op: 'notificationEvent', ...input });
}

/** The event for a thread back from being set aside. */
export function projectReminderNotification(input: { chat: NotifiedChat; project: NotifiedProject }): ProjectChatNotification | undefined {
    return runProjectActivityOp({ op: 'reminderEvent', ...input });
}

/** The event for a change in a thread's chat on another server. */
export function remoteThreadNotification(input: {
    change: ProjectChatChange;
    chat: NotifiedRemoteChat;
    project: NotifiedProject;
}): ProjectChatNotification & { threadId: string } | undefined {
    return runProjectActivityOp({ op: 'remoteNotificationEvent', ...input });
}

// ---------------------------------------------------------------- group search

export type GroupSearchStatus = 'complete' | 'partial' | 'failed' | 'no-searchable-members';

export interface GroupSearchSummary {
    status: GroupSearchStatus;
    memberCount: number;
    searchableMemberCount: number;
    searchedMemberCount: number;
    unavailableMemberCount: number;
    failedMemberCount: number;
}

/** Member counters and the status they imply, shared by file and content group search. */
export function groupSearchSummary(memberCount: number, searchableMemberCount: number, failedMemberCount: number): GroupSearchSummary {
    return runProjectActivityOp({ op: 'searchSummary', members: memberCount, searchable: searchableMemberCount, failed: failedMemberCount });
}

/**
 * Split `cap` across members that each want `counts[i]` matches, max-min
 * fair: an equal share each, the unused part of a share going back to those
 * still waiting, and the last indivisible units one apiece in member order.
 */
export function apportionMatchQuota(counts: readonly number[], cap: number): number[] {
    return runProjectActivityOp({ op: 'apportion', counts, cap });
}

export interface GroupContentSearchFailure {
    workspaceId: string;
    repoName?: string;
    reason: 'stale' | 'unavailable' | 'error';
    message: string;
}

/** The group answer to one content search; `keep` matches of live member `index` belong to it. */
export interface GroupContentSearchPlan extends GroupSearchSummary {
    limit: number;
    members: Array<{ index: number; workspaceId: string; repoName: string; keep: number; totalMatches: number; truncated: boolean }>;
    failures: GroupContentSearchFailure[];
    truncated: boolean;
    totalMatches: number;
}

/**
 * Combines one content search per live member, in membership order: how many
 * matches of each to keep under `limit`, and which members failed or are
 * stale. Failure messages never hold a member's root folder.
 */
export function planGroupContentSearch(input: {
    members: readonly RepoGroupMember[];
    searches: ReadonlyArray<{ matches: number; truncated: boolean } | { error: string; unavailable: boolean }>;
    limit: number;
}): GroupContentSearchPlan {
    return runProjectActivityOp({ op: 'contentSearch', ...input });
}

/** What a ranked file name match sorts by. */
export interface RankedNameMatch {
    score: number;
    ranking: { tier: number; targetLen: number; pathLen: number; snapshotIndex: number };
}

/**
 * The best `limit` matches over one name search per live member (`undefined`
 * for one that failed), as `[search, match]` index pairs.
 */
export function rankGroupNameMatches(input: {
    memberCount: number;
    searches: ReadonlyArray<readonly RankedNameMatch[] | undefined>;
    limit: number;
}): GroupSearchSummary & { picks: Array<[number, number]> } {
    return runProjectActivityOp({
        op: 'rankNames',
        memberCount: input.memberCount,
        limit: input.limit,
        searches: input.searches.map(matches => matches?.map(({ score, ranking }) =>
            [ranking.tier, score, ranking.targetLen, ranking.pathLen, ranking.snapshotIndex]) ?? null),
    });
}

// ---------------------------------------------------------------- usage

export interface ProjectUsageThread {
    chatId: string;
    title: string;
    workspaceId: string;
    serverId: string;
    serverLabel: string;
    projectChat: boolean;
    model: string;
    usage: TokenUsage;
    pullRequests: number;
    mergedPullRequests: number;
    linesAdded: number;
    linesRemoved: number;
    artifacts: number;
    startedAt?: Date;
    /** Sandbox thread link the chat belongs to. */
    linkId?: string;
}

export interface ProjectUsage {
    total: TokenUsage;
    models: Array<{ model: string; usage: TokenUsage }>;
    threads: ProjectUsageThread[];
    threadCount: number;
    pullRequests: number;
    mergedPullRequests: number;
    linesAdded: number;
    linesRemoved: number;
    artifacts: number;
    uncountedServers: string[];
    fileCount: number;
    fileBytes: number;
}

/** One chat as project usage reads it. */
export interface UsageChat {
    id: string;
    customTitle?: string;
    title?: string;
    promptPreview?: string;
    workspaceId: string;
    projectChat: boolean;
    /** Epoch ms. */
    startedAt?: number;
    linkId?: string;
    model?: string;
    provider?: string;
    /** Chats without usage are left out. */
    usage?: TokenUsage;
    /** Retained turn usage and the model/provider active for each turn. */
    usageTurns?: Array<{
        timestamp: string | number | Date;
        model?: unknown;
        provider?: unknown;
        tokenUsage?: unknown;
    }>;
    /** Pull requests bound to the chat. */
    boundPullRequests: number;
    /** The pull requests the chat opened, as last read. */
    pullRequests: Array<{ merged: boolean; additions: number; deletions: number }>;
    artifacts: number;
}

/** A thread on another server, as its usage is asked for. */
export interface UsageThreadLink {
    processId?: string;
    linkId?: string;
    serverId: string;
    title?: string;
    pullRequests?: number;
    mergedPullRequests?: number;
}

function withDates(usage: ProjectUsage): ProjectUsage {
    for (const thread of usage.threads) {
        if (thread.startedAt !== undefined) thread.startedAt = new Date(thread.startedAt);
    }
    return usage;
}

/** Dates as epoch ms, the way native code reads them. */
export function projectUsageWithTimes(usage: ProjectUsage): object {
    return { ...usage, threads: usage.threads.map(t => ({ ...t, startedAt: t.startedAt?.getTime() })) };
}

/** Usage of a set of chats, each priced on its own model, most tokens first. */
export function summarizeProjectUsage(chats: readonly UsageChat[]): ProjectUsage {
    return withDates(runProjectActivityOp({ op: 'usageSummary', chats }));
}

/** This server's usage with the answers of the other servers; one without `usage` is named as uncounted. */
export function mergeProjectUsage(input: {
    local: ProjectUsage;
    servers: ReadonlyArray<{ label: string; usage?: ProjectUsage; threads: readonly UsageThreadLink[] }>;
    fileCount: number;
    fileBytes: number;
}): ProjectUsage {
    return withDates(runProjectActivityOp({
        op: 'mergeUsage',
        ...input,
        local: projectUsageWithTimes(input.local),
        servers: input.servers.map(server => ({ ...server, usage: server.usage && projectUsageWithTimes(server.usage) })),
    }));
}

/** Number and total size of the files under `dir` (0 when it is missing); links are not followed. */
export async function folderSize(dir: string): Promise<{ count: number; bytes: number }> {
    return loadNativeProjectActivity().projectFolderSize(dir);
}

// ---------------------------------------------------------------- remote repo lists

export interface RemoteRepoSummary {
    /** `owner/repo` or the Azure DevOps repo name. */
    name: string;
    /** Clone URL (https). */
    url: string;
    webUrl?: string;
    defaultBranch?: string;
    private?: boolean;
    updatedAt?: string;
}

/**
 * The listed GitHub repos whose name holds `query` (lower case), after
 * `exact`, the answer for the one repo it names. `lookUp` asks for `exact`.
 */
export function githubRepoSummaries(list: unknown, query: string, exact?: unknown): { repos: RemoteRepoSummary[]; lookUp: boolean } {
    return runProjectActivityOp({ op: 'githubRepos', list, query, exact });
}

/** The names in an Azure DevOps list answer, sorted. */
export function adoListedNames(json: unknown, key: 'accountName' | 'name'): string[] {
    return runProjectActivityOp({ op: 'adoNames', json, key });
}

/** The enabled repos of an Azure DevOps list answer, by name, without the user name in their URLs. */
export function adoRepoSummaries(json: unknown): RemoteRepoSummary[] {
    return runProjectActivityOp({ op: 'adoRepos', json });
}

/** The repos whose name holds `query` (lower case): exact match, prefix matches, then the rest. */
export function rankRemoteRepos(repos: readonly RemoteRepoSummary[], query: string): RemoteRepoSummary[] {
    return query ? runProjectActivityOp({ op: 'rankRepos', repos, query }) : [...repos];
}
