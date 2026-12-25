/**
 * Replies to chat commands (`list topics`, `list remotes`, `quota`, `git
 * status`, `compact`, …), job notices, and the identity a bridge saves on a
 * conversation it controls, for the Teams and WhatsApp bridges.
 *
 * Synchronous, as the server TypeScript it replaced was; answers are pinned to
 * that code by `rust/core/tests/messaging_commands.rs`. There is no JavaScript
 * fallback. Lists cross as styled segments, because each bridge supplies its
 * own text styling. Reading stores, servers and repos stays in
 * `packages/coc/src/server/messaging`.
 */

import { renderHelp } from './connector';
import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';

const FUNCTIONS = [
    'pickLocalChatTopics', 'localChatTopicList', 'chatTopicTarget', 'findChatWorkspace', 'chatRepoList',
    'chatRemoteList', 'isNumberedChatRemote', 'numberedChatRemote', 'namedChatRemote', 'remoteChatTopicList',
    'chatQuotaReply', 'chatGitChanges', 'chatGitSummary', 'chatGitFailure', 'chatGitReply', 'chatCompactReply',
    'chatJobNoticeLine', 'chatAutoCompactionDetail', 'botController', 'validateBotControlClaim',
] as const;

type NativeCommandsAddon = Pick<typeof Bindings, typeof FUNCTIONS[number]>;

let checked: unknown;

function native(): NativeCommandsAddon {
    const addon = loadNativeAddon() as unknown;
    if (addon !== checked) {
        const candidate = addon as NativeCommandsAddon | null;
        if (!candidate || !FUNCTIONS.every(name => typeof candidate[name] === 'function')) {
            throw new NativeAddonLoadError(
                `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the messaging command capability.\n` +
                    'The binary predates it — rebuild it with `npm run build:native -w packages/coc-native`.',
            );
        }
        checked = addon;
    }
    return addon as NativeCommandsAddon;
}

/** A bridge's inline styling. */
export interface ChatTextFormat {
    strong: (text: string) => string;
    code: (text: string) => string;
    /** Applied to plain text such as chat titles. */
    escape: (text: string) => string;
}

/** The chat fields a topic list reads; saved processes and remote summaries both fit. */
export interface ChatTopicFields {
    id: string;
    status?: string;
    title?: string;
    customTitle?: string;
    promptPreview?: string;
    lastEventAt?: Date | string;
    startTime?: Date | string;
    pinnedAt?: unknown;
}

function epochMs(value: Date | string | undefined): number | undefined {
    const ms = value === undefined || value === null ? NaN : new Date(value).getTime();
    return Number.isNaN(ms) ? undefined : ms;
}

/** Stored and remote records can hold `null` for an unset field, which the addon rejects. */
const set = <T>(value: T | null | undefined): T | undefined => value ?? undefined;

function nativeTopic(topic: ChatTopicFields): Bindings.NativeChatTopic {
    return {
        id: topic.id, status: set(topic.status), title: set(topic.title), customTitle: set(topic.customTitle),
        promptPreview: set(topic.promptPreview), pinned: !!topic.pinnedAt,
        activity: epochMs(topic.lastEventAt ?? topic.startTime), created: epochMs(topic.startTime),
    };
}

/**
 * The topics the local list shows, best first: created in the last day in one
 * of `workspaceIds`. Pass the winners back with the next store page.
 */
export function pickLocalTopics<T extends ChatTopicFields>(
    topics: readonly T[], workspaceId: (topic: T) => string, workspaceIds: readonly string[], now: number,
): T[] {
    const rows = topics.map(topic => ({ ...nativeTopic(topic), workspaceId: workspaceId(topic) }));
    return native().pickLocalChatTopics(rows, [...workspaceIds], now).map(index => topics[index]);
}

export interface LocalTopicRow {
    topic: ChatTopicFields;
    workspaceId: string;
    /** The repo's display name. */
    repo: string;
    current: boolean;
}

/** The local `list topics` reply; `prefix` is `/` where commands need one. */
export function formatLocalTopics(
    rows: readonly LocalTopicRow[], format: ChatTextFormat,
    { verbose = false, prefix = '', now }: { verbose?: boolean; prefix?: string; now: number },
): string {
    const topics = rows.map(({ topic, workspaceId, repo, current }) => ({ ...nativeTopic(topic), workspaceId, repo, current }));
    return renderHelp(native().localChatTopicList(topics, verbose, prefix, now), format);
}

export interface ChatTopicRef { workspaceId: string; processId: string }

/** What a `select topic` argument names: a 1-based list position, or candidate chats. */
export function readTopicTarget(arg: string, workspaceIds: readonly string[]): number | ChatTopicRef[] {
    return native().chatTopicTarget(arg, [...workspaceIds]);
}

/** Resolves a workspace by 1-based list position, exact id, or case-insensitive name/id. */
export function findChatWorkspace<W extends { id: string; name?: string }>(
    workspaces: readonly W[], nameOrIndex: string,
): W | undefined {
    const index = native().findChatWorkspace(workspaces.map(({ id, name }) => ({ id, name: set(name) })), nameOrIndex);
    return typeof index === 'number' ? workspaces[index] : undefined;
}

/** The `list repos` reply. */
export function formatRepoList(
    workspaces: readonly { id: string; name?: string; rootPath?: string }[], format: ChatTextFormat,
): string {
    return renderHelp(native().chatRepoList(workspaces.map(({ id, name, rootPath }) => ({ id, name: set(name), rootPath: set(rootPath) }))), format);
}

export interface ChatRemoteServer { id: string; name: string; kind: string; online: boolean }

/** A repo read from a remote server; `online` when it was read just now. */
export interface ChatRemoteRepo { serverId: string; workspaceId: string; name: string; online: boolean }

/** One remote repo from the last `list remotes` reply. */
export interface RemoteRepoRef {
    /** `n.m` as numbered in the reply, or the `name@server` typed. */
    ref: string;
    serverId: string;
    server: string;
    workspaceId: string;
    name: string;
}

function repoRef({ ref, serverId, server, workspaceId, name }: Bindings.NativeChatRemoteRepo): RemoteRepoRef {
    return { ref: ref!, serverId, server: server!, workspaceId, name };
}

/** The `list remotes` reply and the repos it numbers. */
export function formatRemotes(
    servers: ChatRemoteServer[], repos: ChatRemoteRepo[], format: ChatTextFormat,
): { reply: string; refs: RemoteRepoRef[] } {
    const list = native().chatRemoteList(servers, repos);
    return { reply: renderHelp(list.reply, format), refs: list.repos.map(repoRef) };
}

/** Whether a remote reference is an `n.m` number from `list remotes`, not `name@server`. */
export function isNumberedRemote(reference: string): boolean {
    return native().isNumberedChatRemote(reference);
}

/** The repo an `n.m` number names in the last listing, or the reply when there is none. */
export function findNumberedRemote(reference: string, listed: readonly RemoteRepoRef[] | undefined): RemoteRepoRef | string {
    const found = native().numberedChatRemote(reference, listed ? [...listed] : undefined);
    return typeof found === 'string' ? found : repoRef(found);
}

/** The repo a `name@server` reference names, or the reply when there is none. */
export function findNamedRemote(
    reference: string, servers: ChatRemoteServer[], repos: ChatRemoteRepo[],
): RemoteRepoRef | string {
    const found = native().namedChatRemote(reference, servers, repos);
    return typeof found === 'string' ? found : repoRef(found);
}

/** How many chats a remote repo's topic list shows. */
export const REMOTE_TOPIC_LIMIT = 10;

/** The `list topics <reference>` reply: a remote repo's latest chats, read-only. */
export function formatRemoteTopics(
    repo: RemoteRepoRef, reference: string, topics: readonly ChatTopicFields[], format: ChatTextFormat,
    { verbose = false, now }: { verbose?: boolean; now: number },
): string {
    return renderHelp(native().remoteChatTopicList(repo, reference, topics.map(nativeTopic), verbose, now), format);
}

/** The `quota` reply: one line per provider, without error details. */
export function formatQuotaReply(data: {
    providers: readonly {
        id: string; error?: string;
        quotaTypes?: readonly { type: string; isUnlimitedEntitlement?: boolean; remainingPercentage?: number; resetDate?: string }[];
    }[];
} | null | undefined, now: number): string {
    return native().chatQuotaReply((data?.providers ?? []).map(provider => ({
        id: provider.id, failed: !!provider.error,
        windows: (provider.quotaTypes ?? []).map(quota => ({
            type: quota.type, unlimited: !!quota.isUnlimitedEntitlement,
            remaining: set(quota.remainingPercentage), resetDate: set(quota.resetDate),
        })),
    })), now);
}

/** `git status` output split into ordinary changes and conflicts. */
export interface ChatGitChanges {
    /** Porcelain v1 lines for `parseGitStatusPorcelain`. */
    ordinary: string;
    conflicts: number;
    /** Whether the upstream exists, so ahead counts mean something. */
    tracking: boolean;
}

/** Reads `git status --porcelain=v2 --branch` and `git status --porcelain`. */
export function readGitChanges(porcelainV2: string, porcelainV1: string): ChatGitChanges {
    return native().chatGitChanges(porcelainV2, porcelainV1);
}

/** `clean` or the nonzero counts, then a positive `ahead` count. */
export function formatGitSummary(counts: {
    staged: number; unstaged: number; untracked: number; conflicts: number;
    /** Commits ahead of a usable upstream. */
    ahead?: number;
}): string {
    return native().chatGitSummary(counts);
}

/** Why a repo's status could not be read, without the error itself. */
export function describeGitFailure(message: string): string {
    return native().chatGitFailure(message);
}

/** The `git status` reply for `repos` repos and their lines. */
export function formatGitReply(repos: number, lines: string[]): string {
    return native().chatGitReply(repos, lines);
}

/** The `compact` reply; `title` is already escaped. `queued` is absent once the compaction is done. */
export function formatCompactReply(
    title: string, outcome: { queued?: 'queued' | 'running'; tokensBefore?: number | null; tokensAfter?: number | null },
): string {
    return native().chatCompactReply(title, outcome.queued, outcome.tokensBefore, outcome.tokensAfter);
}

/** `<repo> · <title> · ✅`. The bridge escapes it. */
export function formatJobNoticeLine(
    repo: string, title: string, operation: 'compact' | 'auto' | undefined,
    status: 'completed' | 'failed' | 'cancelled' | 'running',
): string {
    return native().chatJobNoticeLine(repo, title, operation, status);
}

export interface AutoCompactionRun {
    status: 'completed' | 'failed' | 'cancelled' | 'running';
    /** Whether it began before this notice. */
    started: boolean;
    messagesRemoved?: unknown;
    tokensRemoved?: unknown;
    /** The recorded outcome for the response that triggered it. */
    outcome?: string;
    /** Whether repeated failures paused automatic compaction. */
    paused: boolean;
}

/** The notice detail of an automatic compaction: fixed wording and counts only. */
export function formatAutoCompactionDetail(run: AutoCompactionRun): string {
    const count = (value: unknown) => typeof value === 'number' ? value : undefined;
    return native().chatAutoCompactionDetail({
        ...run, outcome: set(run.outcome), messagesRemoved: count(run.messagesRemoved), tokensRemoved: count(run.tokensRemoved),
    });
}

/** A bridge's fixed identity in `metadata.botControl`. */
export interface BotController { source: 'teams' | 'whatsapp'; key: string; label: string }

export function botController(source: BotController['source']): BotController {
    return native().botController(source) as BotController;
}

/**
 * The controller saved control metadata names, or why it is invalid. A thread
 * URL still needs the owning workspace's authorization.
 */
export function readBotControlClaim(value: unknown): BotController | string {
    const claim = (value && typeof value === 'object' && !Array.isArray(value) ? value : {}) as Record<string, unknown>;
    const text = (key: string) => typeof claim[key] === 'string' ? claim[key] as string : undefined;
    return native().validateBotControlClaim({
        keys: Object.keys(claim), state: text('state'), source: text('source'),
        controllerKey: text('controllerKey'), controllerLabel: text('controllerLabel'),
        hasThreadUrl: claim.externalThreadUrl !== undefined, threadUrl: text('externalThreadUrl'),
    }) as BotController | string;
}
