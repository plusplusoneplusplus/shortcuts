import { create } from '@bufbuild/protobuf';
import { ChecksState, DiffStatsSchema, PullRequestSchema, PullRequestState, type PullRequest } from '@plusplusoneplusplus/coc-api';
import { type ProcessStore } from '@plusplusoneplusplus/forge';
import { GitHubRateLimitError, GitHubRequestError, resolveCanonicalOriginId } from '@plusplusoneplusplus/coc-native';
import { bareTaskIdForProcess } from '../processes/record-pull-request-binding';
import {
    createPrChecksFetcher, createPrStatusFetcher, parsePullRequestUrl,
    type PrChecksFetcher, type PrStatusFetcher,
} from '../triggers/pr-status-fetcher';
import type { PrIdentity, WatchedPrStatus } from '../triggers/trigger-types';

export interface ChatPullRequestsDeps {
    store: Pick<ProcessStore, 'getWorkspaces'> & { getDatabase?: ProcessStore['getDatabase'] };
    dataDir: string;
    fetchStatus?: PrStatusFetcher;
    fetchChecks?: PrChecksFetcher;
    /** How often the chat ↔ PR bindings are re-read, ms. Default 30000. */
    bindingsMs?: number;
    /** How often an open PR's state and checks are re-read, ms. Default 60000. */
    stateMs?: number;
    now?: () => number;
}

/** The pull requests chats opened, with their state, for `Chat.pull_requests`. */
export interface ChatPullRequests {
    /**
     * What is known now for a chat, newest first. Never waits on the network:
     * stale bindings and open PRs are re-read in the background, and the
     * next call (for example the next watch poll) sees the result.
     */
    forChat(chatId: string): PullRequest[];
    /** Re-read stale bindings and PR states; resolves when done. */
    refresh(): Promise<void>;
    /**
     * A chat's PRs as of now: re-reads the bindings, and the states of its
     * PRs not yet merged or closed (each at most once per state interval).
     */
    current(chatId: string): Promise<PullRequest[]>;
}

interface Known { identity: PrIdentity; pr: PullRequest; readAt: number }

/** PR state reads in flight at once during a refresh. */
const STATE_READ_CONCURRENCY = 6;

const STATE: Record<WatchedPrStatus, PullRequestState> = {
    open: PullRequestState.OPEN,
    draft: PullRequestState.DRAFT,
    merged: PullRequestState.MERGED,
    closed: PullRequestState.CLOSED,
};

/** A remote URL's pull request page for `number`, or undefined for hosts without PRs here. */
export function pullRequestUrlFor(remoteUrl: string, number: string): string | undefined {
    const url = remoteUrl.trim().replace(/\.git$/, '').replace(/\/+$/, '');
    const github = /github\.com[:/]([^/]+)\/([^/]+)$/.exec(url);
    if (github) {return `https://github.com/${github[1]}/${github[2]}/pull/${number}`;}
    const ado = /dev\.azure\.com\/([^/]+)\/([^/]+)\/_git\/([^/]+)$/.exec(url)
        ?? /ssh\.dev\.azure\.com:v3\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(url);
    if (ado) {return `https://dev.azure.com/${ado[1]}/${ado[2]}/_git/${ado[3]}/pullrequest/${number}`;}
    const vs = /^https:\/\/(?:[^@/]+@)?([^./]+)\.visualstudio\.com\/(?:DefaultCollection\/)?([^/]+)\/_git\/([^/]+)$/.exec(url);
    if (vs) {return `https://${vs[1]}.visualstudio.com/${vs[2]}/_git/${vs[3]}/pullrequest/${number}`;}
    return undefined;
}

/** One state for a PR's checks: any failure wins, then anything still running. */
export function checksState(statuses: readonly string[]): ChecksState {
    if (statuses.some(s => s === 'failure' || s === 'cancelled')) {return ChecksState.FAILING;}
    if (statuses.some(s => s === 'pending' || s === 'running')) {return ChecksState.PENDING;}
    if (statuses.some(s => s === 'success')) {return ChecksState.PASSING;}
    return ChecksState.UNSPECIFIED;
}

/**
 * PR badges for chats, from the chat ↔ PR bindings every PR path writes
 * (create_pull_request, detected PR links). States come from GitHub or Azure
 * DevOps with this server's sign-ins; merged and closed PRs are read once.
 */
export function createChatPullRequests(deps: ChatPullRequestsDeps): ChatPullRequests {
    const now = deps.now ?? Date.now;
    const bindingsMs = deps.bindingsMs ?? 30_000;
    const stateMs = deps.stateMs ?? 60_000;
    const fetchStatus = deps.fetchStatus ?? createPrStatusFetcher({ dataDir: deps.dataDir });
    const fetchChecks = deps.fetchChecks ?? createPrChecksFetcher({ dataDir: deps.dataDir });
    /** Bare task id → PR urls, newest first. */
    let byTask = new Map<string, string[]>();
    const known = new Map<string, Known>();
    let bindingsReadAt = -Infinity;
    let running: Promise<void> | undefined;

    async function readBindings(): Promise<void> {
        const db = deps.store.getDatabase?.();
        if (!db) {return;}
        let rows: { scope: string; pr_id: string; task_id: string; created_at: string }[];
        try {
            rows = db.prepare('SELECT workspace_id AS scope, pr_id, task_id, created_at FROM pull_request_chat_bindings ORDER BY created_at DESC').all() as typeof rows;
        } catch {
            return; // No bindings table yet.
        }
        const remotes = new Map<string, { remoteUrl: string; repoId: string }>();
        for (const ws of await deps.store.getWorkspaces()) {
            const origin = ws.remoteUrl ? resolveCanonicalOriginId({ remoteUrl: ws.remoteUrl, workspaceId: ws.id }) : '';
            if (ws.remoteUrl && !remotes.has(origin)) {remotes.set(origin, { remoteUrl: ws.remoteUrl, repoId: ws.id });}
        }
        const next = new Map<string, string[]>();
        for (const row of rows) {
            const remote = remotes.get(row.scope);
            const url = remote ? pullRequestUrlFor(remote.remoteUrl, row.pr_id) : undefined;
            const identity = url ? parsePullRequestUrl(url) : undefined;
            if (!url || !identity) {continue;}
            if (!known.has(url)) {
                known.set(url, { identity, readAt: -Infinity, pr: create(PullRequestSchema, { number: identity.number, url, repo: identity.repoPath, repoId: remote!.repoId }) });
            }
            const list = next.get(row.task_id) ?? [];
            if (!list.includes(url)) {list.push(url);}
            next.set(row.task_id, list);
        }
        byTask = next;
    }

    async function readState(entry: Known): Promise<void> {
        entry.readAt = now();
        try {
            const snapshot = await fetchStatus(entry.identity);
            const state = STATE[snapshot.status] ?? PullRequestState.UNSPECIFIED;
            let checks = ChecksState.UNSPECIFIED;
            if (state === PullRequestState.OPEN || state === PullRequestState.DRAFT) {
                checks = checksState(await fetchChecks(entry.identity).catch(error => {
                    if (error instanceof GitHubRateLimitError || (error instanceof GitHubRequestError && error.kind === 'rate-limited')) throw error;
                    return [];
                }));
            }
            const diffStats = snapshot.additions !== undefined && snapshot.deletions !== undefined
                ? create(DiffStatsSchema, { additions: snapshot.additions, deletions: snapshot.deletions, changedFiles: snapshot.changedFiles ?? 0 })
                : entry.pr.diffStats;
            entry.pr = create(PullRequestSchema, { ...entry.pr, title: snapshot.title || entry.pr.title, state, checks, ...(diffStats ? { diffStats } : {}) });
        } catch (error) {
            if (error instanceof GitHubRateLimitError || (error instanceof GitHubRequestError && error.kind === 'rate-limited')) {
                entry.readAt = Math.max(entry.readAt, (error.retryAt ?? now() + stateMs) - stateMs);
            }
            // Not signed in or offline: keep what we had and try again later.
        }
    }

    const settled = (e: Known) => e.pr.state === PullRequestState.MERGED || e.pr.state === PullRequestState.CLOSED;

    async function run(): Promise<void> {
        if (now() - bindingsReadAt >= bindingsMs) {
            bindingsReadAt = now();
            await readBindings();
        }
        const wanted = new Set([...byTask.values()].flat());
        const due = [...known].filter(([url, entry]) => wanted.has(url) && !settled(entry) && now() - entry.readAt >= stateMs)
            .map(([, entry]) => entry);
        // A few at a time: one by one, a project with many open PRs took a
        // network round trip (two for open PRs) per PR before anything settled.
        let next = 0;
        await Promise.all(Array.from({ length: Math.min(STATE_READ_CONCURRENCY, due.length) }, async () => {
            while (next < due.length) {await readState(due[next++]);}
        }));
    }

    function refresh(): Promise<void> {
        running ??= run().finally(() => { running = undefined; });
        return running;
    }

    const entriesOf = (chatId: string) => (byTask.get(bareTaskIdForProcess(chatId)) ?? []).flatMap(url => {
        const entry = known.get(url);
        return entry ? [entry] : [];
    });

    return {
        refresh,
        forChat(chatId) {
            void refresh();
            return entriesOf(chatId).map(entry => entry.pr);
        },
        async current(chatId) {
            bindingsReadAt = now();
            await readBindings();
            const entries = entriesOf(chatId);
            await Promise.all(entries.filter(entry => !settled(entry) && now() - entry.readAt >= stateMs).map(readState));
            return entries.map(entry => entry.pr);
        },
    };
}
