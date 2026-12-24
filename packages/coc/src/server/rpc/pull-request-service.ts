import { create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type ConnectRouter, type ServiceImpl } from '@connectrpc/connect';
import {
    AutoMergeState, CheckSchema, CheckState, Mergeability, PullRequestAccessErrorSchema, PullRequestFilter, PullRequestSchema,
    PullRequestService, PullRequestState, RecentPullRequestSchema, ReviewEvent, ReviewProgressSchema, ReviewThreadKind, ReviewThreadSchema, ReviewVote,
    checkLogTailLines, isResolvedThreadStatus, requestedThreadStatus, validateUpdateReviewer, validateCreateReviewComment, validateUpdateReviewThread, validateSubmitReview,
    type ReviewComment, type ReviewCommentPosition as ApiReviewCommentPosition,
    type Check, type Person, type PullRequest, type PullRequestCommit, type PullRequestFileSide, type Reviewer, type ReviewThread,
} from '@plusplusoneplusplus/coc-api';
import { GitHubRateLimitError, GitHubRequestError, type ReviewCommentPosition, type ReviewEvent as ProviderReviewEvent } from '@plusplusoneplusplus/coc-native';
import { PullRequestRouteError, type PullRequestActions } from '../repos/pr-routes';
import { checksState } from './chat-pull-requests';
import { continuePage, offsetOf, pageSize } from './paging';

export interface PullRequestServiceDeps {
    /** Everything the service reads and writes, from createPullRequestActions. */
    actions?: PullRequestActions;
}

const ROUTE_ERROR_CODES: Record<number, Code> = {
    400: Code.InvalidArgument, 401: Code.Unauthenticated, 403: Code.PermissionDenied, 404: Code.NotFound,
    405: Code.FailedPrecondition, 409: Code.FailedPrecondition, 422: Code.InvalidArgument, 501: Code.Unimplemented, 502: Code.Unavailable, 503: Code.Unavailable,
};

/** A provider or scope failure as a Connect error, the way the old routes answered it. */
export function toConnectError(error: unknown): ConnectError {
    if (error instanceof ConnectError) {return error;}
    if (error instanceof GitHubRateLimitError || (error instanceof GitHubRequestError && error.kind === 'rate-limited')) {
        return new ConnectError(error.message, Code.ResourceExhausted);
    }
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof PullRequestRouteError) {
        const body = (error.body ?? {}) as { error?: string; detected?: string; remoteUrl?: string; host?: string; login?: string };
        const details = error.statusCode === 401 && body.error
            ? [{ desc: PullRequestAccessErrorSchema, value: {
                reason: body.error, detected: body.detected ?? '', remoteUrl: body.remoteUrl ?? '', host: body.host ?? '', login: body.login ?? '',
            } }]
            : undefined;
        return new ConnectError(message, ROUTE_ERROR_CODES[error.statusCode] ?? Code.Internal, undefined, details);
    }
    if (/not found|404/i.test(message)) {return new ConnectError(message, Code.NotFound);}
    if (/unauthori[sz]ed|401|authentication/i.test(message)) {return new ConnectError(message, Code.Unauthenticated);}
    return new ConnectError(message, Code.Internal);
}

interface IdentityJson { id?: string | number; displayName?: string; login?: string; avatarUrl?: string }
interface PullRequestJson {
    number: number; title: string; description?: string; author?: IdentityJson; sourceBranch?: string; targetBranch?: string;
    status?: string; isDraft?: boolean; createdAt?: string; updatedAt?: string; url?: string; labels?: string[];
    reviewers?: { identity?: IdentityJson; vote?: string; isRequired?: boolean }[];
    headSha?: string; baseSha?: string; id?: string | number; mergedAt?: string | Date; closedAt?: string | Date;
    diffStats?: { additions?: number; deletions?: number; changedFiles?: number };
    mergeability?: { state?: string };
    autoMerge?: { enabled?: boolean; state?: string; mergeMethod?: string; blockedReason?: string };
}
interface ReviewerJson { identity?: IdentityJson; vote?: string; isRequired?: boolean }
interface CheckJson { id: string; name: string; group?: string; status: string; source?: string; description?: string; detailsUrl?: string; startedAt?: string | Date; completedAt?: string | Date }
interface CommitJson { id: string; shortId?: string; subject?: string; message?: string; author?: IdentityJson; authoredAt?: string; url?: string }
interface ThreadJson {
    id: string | number; status?: string; createdAt?: string | Date;
    comments?: { id: string | number; author?: IdentityJson; body?: string; createdAt?: string | Date; url?: string }[];
    threadContext?: { filePath?: string; line?: number; startLine?: number; endLine?: number; side?: string };
    kind?: string; canReply?: boolean; canResolve?: boolean;
}

const iso = (value: unknown) => {
    const date = typeof value === 'string' && value ? new Date(value) : undefined;
    return date && Number.isFinite(date.getTime()) ? timestampFromDate(date) : undefined;
};

const ts = (value: string | Date | undefined) => {
    const date = value ? new Date(value) : undefined;
    return date && Number.isFinite(date.getTime()) ? timestampFromDate(date) : undefined;
};

const person = (i: IdentityJson | undefined): Person | undefined => i
    ? { $typeName: 'coc.v1.Person', id: String(i.id ?? ''), name: i.displayName ?? '', login: i.login ?? '', avatarUrl: i.avatarUrl ?? '' }
    : undefined;

const VOTE: Record<string, ReviewVote> = {
    'approved': ReviewVote.APPROVED, 'approved-with-suggestions': ReviewVote.APPROVED_WITH_SUGGESTIONS,
    'rejected': ReviewVote.REJECTED, 'no-vote': ReviewVote.NONE, 'waiting-for-author': ReviewVote.WAITING_FOR_AUTHOR,
};
const MERGEABILITY: Record<string, Mergeability> = {
    mergeable: Mergeability.MERGEABLE, conflicting: Mergeability.CONFLICTING, blocked: Mergeability.BLOCKED,
};
const AUTO_MERGE: Record<string, AutoMergeState> = {
    'not-enabled': AutoMergeState.OFF, armed: AutoMergeState.ARMED, queued: AutoMergeState.QUEUED, blocked: AutoMergeState.BLOCKED,
};
const CHECK: Record<string, CheckState> = {
    pending: CheckState.PENDING, running: CheckState.RUNNING, success: CheckState.SUCCESS, failure: CheckState.FAILURE,
    cancelled: CheckState.CANCELLED, skipped: CheckState.SKIPPED, warning: CheckState.WARNING,
};
const FILTER: Record<PullRequestFilter, string> = {
    [PullRequestFilter.UNSPECIFIED]: 'open', [PullRequestFilter.OPEN]: 'open', [PullRequestFilter.MERGED]: 'merged',
    [PullRequestFilter.CLOSED]: 'closed', [PullRequestFilter.ALL]: 'all',
};

function state(pr: PullRequestJson): PullRequestState {
    if (pr.status === 'merged') {return PullRequestState.MERGED;}
    if (pr.status === 'closed') {return PullRequestState.CLOSED;}
    if (pr.isDraft || pr.status === 'draft') {return PullRequestState.DRAFT;}
    return pr.status === 'open' ? PullRequestState.OPEN : PullRequestState.UNSPECIFIED;
}

/** `owner/repo` (GitHub) or `org/project/repo` (Azure DevOps) from a pull request URL. */
function repoOf(url: string): string {
    const github = /github\.com\/([^/]+)\/([^/]+)\/pull\//.exec(url);
    if (github) {return `${github[1]}/${github[2]}`;}
    const ado = /dev\.azure\.com\/([^/]+)\/([^/]+)\/_git\/([^/]+)\//.exec(url)
        ?? /([^./]+)\.visualstudio\.com\/(?:DefaultCollection\/)?([^/]+)\/_git\/([^/]+)\//.exec(url);
    return ado ? `${ado[1]}/${ado[2]}/${ado[3]}` : '';
}

/** Summary fields always; the detail fields only when `detail`. */
export function toPullRequest(pr: PullRequestJson, detail: boolean, repoId = ''): PullRequest {
    const url = pr.url ?? '';
    const out = create(PullRequestSchema, {
        number: pr.number, url, title: pr.title, state: state(pr), repo: repoOf(url), author: person(pr.author),
        sourceBranch: pr.sourceBranch ?? '', targetBranch: pr.targetBranch ?? '',
        createdAt: ts(pr.createdAt), updatedAt: ts(pr.updatedAt), labels: pr.labels ?? [], repoId,
        providerId: pr.id === undefined ? '' : String(pr.id), mergedAt: ts(pr.mergedAt), closedAt: ts(pr.closedAt),
        diffStats: pr.diffStats
            ? { additions: pr.diffStats.additions ?? 0, deletions: pr.diffStats.deletions ?? 0, changedFiles: pr.diffStats.changedFiles ?? 0 }
            : undefined,
    });
    if (detail) {
        out.description = pr.description ?? '';
        out.reviewers = (pr.reviewers ?? []).map(toReviewer);
        out.mergeability = MERGEABILITY[pr.mergeability?.state ?? ''] ?? Mergeability.UNSPECIFIED;
        out.autoMerge = {
            $typeName: 'coc.v1.AutoMerge',
            state: AUTO_MERGE[pr.autoMerge?.state ?? (pr.autoMerge?.enabled ? 'armed' : 'not-enabled')] ?? AutoMergeState.UNSPECIFIED,
            mergeMethod: pr.autoMerge?.mergeMethod ?? '',
            blockedReason: pr.autoMerge?.blockedReason ?? '',
        };
        out.headSha = pr.headSha ?? '';
        out.baseSha = pr.baseSha ?? '';
    }
    return out;
}

export function toReviewer(r: ReviewerJson): Reviewer {
    return { $typeName: 'coc.v1.Reviewer', person: person(r.identity), vote: VOTE[r.vote ?? ''] ?? ReviewVote.UNSPECIFIED, required: r.isRequired ?? false, isViewer: false };
}

export function toCheck(c: CheckJson): Check {
    return create(CheckSchema, {
        id: c.id, name: c.name, group: c.group ?? '', state: CHECK[c.status] ?? CheckState.UNSPECIFIED,
        description: c.description ?? '', url: c.detailsUrl ?? '', startedAt: ts(c.startedAt), completedAt: ts(c.completedAt),
        source: c.source ?? '',
    });
}

type CommentJson = NonNullable<ThreadJson['comments']>[number];

export function toComment(c: CommentJson): ReviewComment {
    return { $typeName: 'coc.v1.ReviewComment', id: String(c.id), author: person(c.author), body: c.body ?? '', createdAt: ts(c.createdAt), url: c.url ?? '' };
}

const REVIEW_EVENT: Partial<Record<ReviewEvent, ProviderReviewEvent>> = {
    [ReviewEvent.APPROVE]: 'approve', [ReviewEvent.REQUEST_CHANGES]: 'request-changes', [ReviewEvent.COMMENT]: 'comment',
    [ReviewEvent.APPROVE_WITH_SUGGESTIONS]: 'approve-with-suggestions', [ReviewEvent.REJECT]: 'reject', [ReviewEvent.RESET_VOTE]: 'reset-vote',
};

const position = (p: ApiReviewCommentPosition): ReviewCommentPosition => ({
    filePath: p.path.replace(/^\/+/, ''), endLine: p.endLine, startLine: p.startLine || p.endLine, side: p.onOldSide ? 'left' : 'right',
});

const THREAD_KIND: Record<string, ReviewThreadKind> = {
    'discussion': ReviewThreadKind.DISCUSSION, 'review-summary': ReviewThreadKind.REVIEW_SUMMARY,
    'comment': ReviewThreadKind.COMMENT, 'system': ReviewThreadKind.SYSTEM,
};

export function toThread(t: ThreadJson): ReviewThread {
    const ctx = t.threadContext ?? {};
    const start = ctx.startLine ?? ctx.line ?? 0;
    return create(ReviewThreadSchema, {
        id: String(t.id),
        resolved: isResolvedThreadStatus(t.status),
        path: ctx.filePath ?? '',
        startLine: start,
        endLine: ctx.endLine ?? ctx.line ?? start,
        onOldSide: ctx.side === 'left',
        status: t.status ?? '',
        createdAt: ts(t.createdAt),
        comments: (t.comments ?? []).map(toComment),
        kind: THREAD_KIND[t.kind ?? 'discussion'] ?? ReviewThreadKind.DISCUSSION,
        canReply: t.canReply ?? true,
        canResolve: t.canResolve ?? true,
    });
}

const required = (value: string, name: string) => {
    if (!value) {throw new ConnectError(`${name} is required`, Code.InvalidArgument);}
    return value;
};

const positive = (value: number) => {
    if (!(value > 0)) {throw new ConnectError('number is required', Code.InvalidArgument);}
    return value;
};

interface FileSideJson { content?: string; ref?: string; exists?: boolean }
interface FileContentJson { path?: string; fileName?: string; language?: string; base?: FileSideJson; head?: FileSideJson; binary?: boolean; tooLarge?: boolean }
interface ReviewProgressJson { repoId?: string; headSha?: string; reviewedFiles?: string[]; visitedFiles?: string[]; lastSelectedFile?: string | null; updatedAt?: string }
interface RecentJson { repoId?: string; number: number; title?: string; webUrl?: string; openedAt?: string }

const side = (s: FileSideJson | undefined): PullRequestFileSide => ({
    $typeName: 'coc.v1.PullRequestFileSide', ref: s?.ref ?? '', content: s?.content ?? '', exists: s?.exists ?? false,
});

const progressOf = (repoId: string, number: number, p: ReviewProgressJson) => create(ReviewProgressSchema, {
    repoId, number, headSha: p.headSha ?? '', reviewedFiles: p.reviewedFiles ?? [], visitedFiles: p.visitedFiles ?? [],
    lastSelectedFile: p.lastSelectedFile ?? '', updatedAt: iso(p.updatedAt),
});

const recentOf = (repoId: string) => (r: RecentJson) => create(RecentPullRequestSchema, {
    repoId: r.repoId || repoId, number: r.number, title: r.title ?? '', url: r.webUrl ?? '', openedAt: iso(r.openedAt),
});

export function createPullRequestService(deps: PullRequestServiceDeps): ServiceImpl<typeof PullRequestService> {
    const act = async <T>(run: (actions: PullRequestActions) => Promise<T>): Promise<T> => {
        if (!deps.actions) {throw new ConnectError('pull request actions are not available on this server', Code.Unimplemented);}
        try {
            return await run(deps.actions);
        } catch (error) {
            throw toConnectError(error);
        }
    };
    const pr = (number: number) => String(positive(number));
    /** Best-effort: flags the reviewer who is the server's own account; unknown leaves every flag false. */
    const markViewer = async (repoId: string, number: number, reviewers: Reviewer[]) => {
        if (!reviewers.length || !deps.actions?.viewer) {return;}
        const viewer = await deps.actions.viewer(repoId, pr(number)).catch(() => undefined);
        if (!viewer) {return;}
        const id = viewer.id?.toLowerCase();
        const login = viewer.login?.toLowerCase();
        for (const r of reviewers) {
            r.isViewer = (!!login && r.person?.login.toLowerCase() === login) || (!!id && r.person?.id.toLowerCase() === id);
        }
    };

    return {
        async listPullRequests(req) {
            const repoId = required(req.repoId, 'repo_id');
            const size = pageSize(req.pageSize, 25, 100);
            const skip = offsetOf(req.pageToken);
            const filter = FILTER[req.filter] ?? 'open';
            // Providers list merged and closed together, and the list filters titles
            // after paging, so those filters read the newest 100 and page here.
            const local = req.query !== '' || filter === 'merged' || filter === 'closed';
            const result = await act(a => a.list(repoId, {
                status: local && filter !== 'open' ? (filter === 'all' ? 'all' : 'closed') : filter,
                scope: req.mine ? 'mine' : 'all', top: local ? 100 : size + 1, skip: local ? 0 : skip, force: req.refresh,
            }));
            let all = (result.pullRequests as PullRequestJson[]).map(p => toPullRequest(p, false, repoId));
            if (filter === 'merged') {all = all.filter(p => p.state === PullRequestState.MERGED);}
            if (filter === 'closed') {all = all.filter(p => p.state === PullRequestState.CLOSED);}
            if (req.query) {
                const needle = req.query.toLowerCase();
                all = all.filter(p => p.title.toLowerCase().includes(needle));
            }
            const page = local ? all.slice(skip, skip + size + 1) : all;
            return {
                pullRequests: page.slice(0, size),
                nextPageToken: continuePage(skip, size, page.length > size),
                fetchedAt: result.fetchedAt ? timestampFromDate(new Date(result.fetchedAt)) : undefined,
            };
        },

        async getPullRequest(req) {
            const repoId = required(req.repoId, 'repo_id');
            const found = await act(a => a.get(repoId, pr(req.number), req.refresh));
            const pullRequest = toPullRequest(found as unknown as PullRequestJson, true, repoId);
            // Best-effort: an unknown viewer leaves it false.
            pullRequest.viewerIsAuthor = (await deps.actions?.viewerIsAuthor?.(repoId, pr(req.number)).catch(() => undefined)) === true;
            await markViewer(repoId, req.number, pullRequest.reviewers);
            return { pullRequest };
        },

        async listCommitPullRequests(req) {
            const repoId = required(req.repoId, 'repo_id');
            const result = await act(a => a.forCommit(repoId, required(req.sha, 'sha'))) as { pullRequests: PullRequestJson[] };
            return { pullRequests: result.pullRequests.map(p => toPullRequest(p, false, repoId)) };
        },

        async listPullRequestCommits(req) {
            const result = await act(a => a.commits(required(req.repoId, 'repo_id'), pr(req.number))) as { commits: CommitJson[] };
            return {
                commits: result.commits.map((c): PullRequestCommit => ({
                    $typeName: 'coc.v1.PullRequestCommit', sha: c.id, shortSha: c.shortId ?? c.id.slice(0, 7),
                    subject: c.subject ?? (c.message ?? '').split('\n')[0], message: c.message ?? '',
                    author: person(c.author), authoredAt: ts(c.authoredAt), url: c.url ?? '',
                })),
            };
        },

        async listPullRequestChecks(req) {
            const result = await act(a => a.checks(required(req.repoId, 'repo_id'), pr(req.number), req.refresh)) as { checks: CheckJson[] };
            return { checks: result.checks.map(toCheck), state: checksState(result.checks.map(c => c.status)) };
        },

        async listReviewers(req) {
            const result = await act(a => a.reviewers(required(req.repoId, 'repo_id'), pr(req.number), req.refresh)) as { reviewers: ReviewerJson[] };
            const reviewers = result.reviewers.map(toReviewer);
            await markViewer(req.repoId, req.number, reviewers);
            return { reviewers };
        },

        async listReviewThreads(req) {
            const result = await act(a => a.threads(required(req.repoId, 'repo_id'), pr(req.number))) as { threads: ThreadJson[] };
            return { threads: result.threads.map(toThread) };
        },

        async getPullRequestDiff(req, ctx) {
            const repoId = required(req.repoId, 'repo_id');
            if (req.sides) {
                const c = await act(a => a.fileContent(repoId, pr(req.number), required(req.path, 'path'))) as FileContentJson;
                return {
                    diff: '',
                    sides: {
                        $typeName: 'coc.v1.PullRequestFileSides', path: c.path ?? req.path, fileName: c.fileName ?? '', language: c.language ?? '',
                        base: side(c.base), head: side(c.head), binary: c.binary ?? false, tooLarge: c.tooLarge ?? false,
                    },
                };
            }
            if (req.path) {
                const r = await act(a => a.fileDiff(repoId, pr(req.number), req.path, req.fullContext, ctx.signal));
                return { diff: r.diff, fullContextUnavailable: r.fullContextUnavailable === true, fullContextUnavailableReason: r.fullContextUnavailableReason ?? '' };
            }
            return { diff: await act(a => a.diff(repoId, pr(req.number), ctx.signal)) };
        },

        async setAutoMerge(req) {
            await act(a => a.setAutoMerge(required(req.repoId, 'repo_id'), pr(req.number), req.enabled, req.mergeMethod || undefined));
            return {};
        },

        async listPullRequestChats(req) {
            const repoId = required(req.repoId, 'repo_id');
            const bindings = await act(a => a.listChats(repoId, {
                ...(req.chatId ? { chatId: req.chatId } : {}), ...(req.number ? { prId: String(req.number) } : {}),
            }));
            return {
                chats: Object.entries(bindings)
                    .filter(([number]) => /^\d+$/.test(number))
                    .map(([number, b]) => ({ $typeName: 'coc.v1.PullRequestChat' as const, number: Number(number), chatId: b.taskId, createdAt: iso(b.createdAt) })),
            };
        },

        async updatePullRequestChat(req) {
            const repoId = required(req.repoId, 'repo_id');
            if (req.archiveBoundChat) {
                if (req.chatId) {throw new ConnectError('archive_bound_chat unbinds; leave chat_id empty', Code.InvalidArgument);}
                return { archivedChatId: (await act(a => a.startFreshChat(repoId, pr(req.number)))) ?? '' };
            }
            await act(a => a.setChat(repoId, pr(req.number), req.chatId));
            return { archivedChatId: '' };
        },

        async getReviewProgress(req) {
            const repoId = required(req.repoId, 'repo_id');
            const p = await act(a => a.getReviewProgress(repoId, pr(req.number), required(req.headSha, 'head_sha'))) as ReviewProgressJson;
            return { progress: progressOf(repoId, req.number, p) };
        },

        async updateReviewProgress(req) {
            const p = req.progress;
            if (!p) {throw new ConnectError('progress is required', Code.InvalidArgument);}
            const repoId = required(p.repoId, 'progress.repo_id');
            const saved = await act(a => a.saveReviewProgress(repoId, pr(p.number), {
                headSha: required(p.headSha, 'progress.head_sha'), reviewedFiles: p.reviewedFiles, visitedFiles: p.visitedFiles,
                lastSelectedFile: p.lastSelectedFile || null,
            })) as ReviewProgressJson;
            return { progress: progressOf(repoId, p.number, saved) };
        },

        async submitReview(req) {
            validateSubmitReview(req, { requestChangesNeedsBody: false });
            const review = await act(a => a.submitReview(req.repoId, pr(req.number), {
                event: REVIEW_EVENT[req.event]!,
                body: req.body,
                comments: req.comments.map(c => ({ ...position(c.position!), body: c.body })),
            }));
            return { reviewId: review.id, url: review.url ?? '' };
        },

        async createReviewComment(req) {
            validateCreateReviewComment(req);
            if (req.parentId) {
                const comment = toComment(await act(a => a.replyToThread(req.repoId, pr(req.number), req.parentId, req.body)) as CommentJson);
                return { comment };
            }
            const thread = toThread(await act(a => a.createReviewThread(req.repoId, pr(req.number), {
                body: req.body, ...(req.position ? { position: position(req.position) } : {}),
            })) as ThreadJson);
            return { comment: thread.comments[0], thread };
        },

        async updateReviewThread(req) {
            validateUpdateReviewThread(req);
            await act(a => a.setThreadStatus(req.repoId, pr(req.number), req.thread!.id, requestedThreadStatus(req)));
            return {};
        },

        async updateReviewer(req) {
            validateUpdateReviewer(req);
            const reviewer = await act(a => a.setReviewerRequired(req.repoId, pr(req.number), req.reviewerId, req.required)) as ReviewerJson;
            const out = toReviewer(reviewer);
            await markViewer(req.repoId, req.number, [out]);
            return { reviewer: out };
        },

        async getCheckLog(req) {
            const tail = checkLogTailLines(req);
            const log = await act(a => a.checkLog(req.repoId, pr(req.number), req.checkId, tail));
            return { lines: log.lines, totalLines: log.totalLines, step: log.step ?? '', url: log.url ?? '' };
        },

        async mergePullRequest(req) {
            const repoId = required(req.repoId, 'repo_id');
            const result = await act(a => a.merge(repoId, pr(req.number), {
                ...(req.mergeMethod ? { mergeMethod: req.mergeMethod } : {}),
                ...(req.commitTitle ? { commitTitle: req.commitTitle } : {}),
                ...(req.commitMessage ? { commitMessage: req.commitMessage } : {}),
                ...(req.deleteSourceBranch ? { deleteSourceBranch: true } : {}),
                ...(req.expectedHeadSha ? { expectedHeadSha: req.expectedHeadSha } : {}),
            }));
            return { state: result.merged ? PullRequestState.MERGED : PullRequestState.OPEN, mergeCommitSha: result.mergeCommitSha ?? '' };
        },

        async listRecentPullRequests(req) {
            const repoId = required(req.repoId, 'repo_id');
            return { pullRequests: (await act(a => a.listRecent(repoId)) as RecentJson[]).map(recentOf(repoId)) };
        },

        async updateRecentPullRequests(req) {
            const repoId = required(req.repoId, 'repo_id');
            let entries: unknown[];
            if (req.change.case === 'add') {
                const add = req.change.value;
                entries = await act(a => a.recordRecent(repoId, { number: add.number, title: add.title, ...(add.url ? { webUrl: add.url } : {}) }));
            } else if (req.change.case === 'remove') {
                const number = req.change.value;
                entries = await act(a => a.removeRecent(repoId, number));
            } else {
                throw new ConnectError('add or remove is required', Code.InvalidArgument);
            }
            return { pullRequests: (entries as RecentJson[]).map(recentOf(repoId)) };
        },
    };
}

export function registerPullRequestService(router: ConnectRouter, deps: PullRequestServiceDeps): void {
    router.service(PullRequestService, createPullRequestService(deps));
}
