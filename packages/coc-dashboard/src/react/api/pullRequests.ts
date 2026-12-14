/**
 * Pull request reads and auto-merge over `PullRequestService`, aimed at the same
 * server (and through the same fetch) as the clone-aware `CocClient` the caller
 * already holds.
 *
 * `prReads(client)` keeps the old `client.pullRequests.*ForOrigin` signatures
 * and answers in their REST shapes (identities, check statuses, thread
 * contexts), so the pull request views keep their rendering. Connect errors
 * throw as plain errors carrying the server's message.
 */

import { ConnectError } from '@connectrpc/connect';
import { timestampDate, type Timestamp } from '@bufbuild/protobuf/wkt';
import {
    CheckState,
    PullRequestService,
    ReviewVote,
    type Check,
    type Person,
    type PullRequestCommit,
    type Reviewer,
    type ReviewThread,
} from '@plusplusoneplusplus/coc-api';
import type { CocClient, PullRequestCheck, PullRequestCheckStatus } from '@plusplusoneplusplus/coc-client';
import { createRpcClient } from './rpc';

export interface PrReadOptions {
    workspaceId: string;
    repoId?: string;
    force?: boolean;
    signal?: AbortSignal;
}

export interface PrIdentity { id: string; displayName: string; login?: string; avatarUrl?: string }

const VOTES: Record<ReviewVote, string> = {
    [ReviewVote.UNSPECIFIED]: 'no-vote',
    [ReviewVote.NONE]: 'no-vote',
    [ReviewVote.APPROVED]: 'approved',
    [ReviewVote.APPROVED_WITH_SUGGESTIONS]: 'approved-with-suggestions',
    [ReviewVote.WAITING_FOR_AUTHOR]: 'waiting-for-author',
    [ReviewVote.REJECTED]: 'rejected',
};

const CHECK_STATUS: Record<CheckState, PullRequestCheckStatus> = {
    [CheckState.UNSPECIFIED]: 'unknown',
    [CheckState.PENDING]: 'pending',
    [CheckState.RUNNING]: 'running',
    [CheckState.SUCCESS]: 'success',
    [CheckState.FAILURE]: 'failure',
    [CheckState.CANCELLED]: 'cancelled',
    [CheckState.SKIPPED]: 'skipped',
    [CheckState.WARNING]: 'warning',
};

function targetOf(client: CocClient): { apiBase: string; fetch?: (url: string, init?: RequestInit) => Promise<Response> } {
    const { baseUrl, apiBasePath, fetch } = client.options;
    return { apiBase: `${baseUrl ?? ''}${apiBasePath ?? '/api'}`, fetch };
}

const iso = (t: Timestamp | undefined): string | undefined => (t ? timestampDate(t).toISOString() : undefined);

export function toIdentity(p: Person | undefined): PrIdentity {
    return {
        id: p?.id ?? '',
        displayName: p?.name || p?.login || '',
        ...(p?.login ? { login: p.login } : {}),
        ...(p?.avatarUrl ? { avatarUrl: p.avatarUrl } : {}),
    };
}

export function toReviewerJson(r: Reviewer) {
    return { identity: toIdentity(r.person), vote: VOTES[r.vote] ?? 'no-vote', isRequired: r.required };
}

export function toCheckJson(c: Check): PullRequestCheck {
    const startedAt = iso(c.startedAt);
    const completedAt = iso(c.completedAt);
    return {
        id: c.id,
        name: c.name,
        ...(c.group ? { group: c.group } : {}),
        status: CHECK_STATUS[c.state] ?? 'unknown',
        source: c.source === 'status' ? 'status' : 'check',
        ...(c.description ? { description: c.description } : {}),
        ...(c.url ? { detailsUrl: c.url } : {}),
        ...(startedAt ? { startedAt } : {}),
        ...(completedAt ? { completedAt } : {}),
        ...(startedAt && completedAt ? { durationMs: Date.parse(completedAt) - Date.parse(startedAt) } : {}),
    };
}

export function toCommitJson(c: PullRequestCommit) {
    return {
        id: c.sha,
        shortId: c.shortSha || c.sha.slice(0, 7),
        message: c.message || c.subject,
        subject: c.subject,
        author: toIdentity(c.author),
        authoredAt: iso(c.authoredAt) ?? '',
        ...(c.url ? { url: c.url } : {}),
    };
}

export function toThreadJson(t: ReviewThread) {
    return {
        id: t.id,
        status: t.status || (t.resolved ? 'resolved' : 'active'),
        createdAt: iso(t.createdAt) ?? iso(t.comments[0]?.createdAt) ?? '',
        comments: t.comments.map(c => ({
            id: c.id,
            author: toIdentity(c.author),
            body: c.body,
            createdAt: iso(c.createdAt) ?? '',
            ...(c.url ? { url: c.url } : {}),
        })),
        ...(t.path
            ? {
                threadContext: {
                    filePath: t.path,
                    ...(t.startLine ? { line: t.endLine || t.startLine, startLine: t.startLine, endLine: t.endLine || t.startLine } : {}),
                    side: t.onOldSide ? 'left' : 'right',
                },
            }
            : {}),
    };
}

export function prReads(client: CocClient) {
    const rpc = createRpcClient(PullRequestService, targetOf(client));
    const call = async <T>(run: () => Promise<T>): Promise<T> => {
        try {
            return await run();
        } catch (error) {
            if (error instanceof ConnectError) {throw new Error(error.rawMessage || error.message);}
            throw error;
        }
    };
    const key = (prId: string, o: PrReadOptions) => ({ repoId: o.repoId || o.workspaceId, number: Number(prId) });
    const opts = (o: PrReadOptions) => (o.signal ? { signal: o.signal } : undefined);

    return {
        getThreadsForOrigin: async (_originId: string, prId: string, o: PrReadOptions) =>
            ({ threads: (await call(() => rpc.listReviewThreads(key(prId, o), opts(o)))).threads.map(toThreadJson) }),
        getReviewersForOrigin: async (_originId: string, prId: string, o: PrReadOptions) =>
            ({ reviewers: (await call(() => rpc.listReviewers({ ...key(prId, o), refresh: o.force === true }, opts(o)))).reviewers.map(toReviewerJson) }),
        getCommitsForOrigin: async (_originId: string, prId: string, o: PrReadOptions) =>
            ({ commits: (await call(() => rpc.listPullRequestCommits(key(prId, o), opts(o)))).commits.map(toCommitJson) }),
        getChecksForOrigin: async (_originId: string, prId: string, o: PrReadOptions) =>
            ({ checks: (await call(() => rpc.listPullRequestChecks({ ...key(prId, o), refresh: o.force === true }, opts(o)))).checks.map(toCheckJson) }),
        async setAutoMergeForOrigin(_originId: string, prId: string, enabled: boolean, o: PrReadOptions & { mergeMethod?: string }) {
            await call(() => rpc.setAutoMerge({ ...key(prId, o), enabled, mergeMethod: o.mergeMethod ?? '' }, opts(o)));
            return { enabled };
        },
    };
}
