import { create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type ConnectRouter, type ServiceImpl } from '@connectrpc/connect';
import {
    AutoMergeState, CheckSchema, CheckState, Mergeability, PullRequestFilter, PullRequestSchema, PullRequestService,
    PullRequestState, ReviewThreadSchema, ReviewVote,
    type Check, type Person, type PullRequest, type PullRequestCommit, type ReviewThread,
} from '@plusplusoneplusplus/coc-api';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { resolvePullRequestStorageScope } from '../repos/pr-origin-scope';
import type { RepoTreeService } from '../repos/tree-service';
import { checksState } from './chat-pull-requests';
import { loopbackJson, loopbackText } from './loopback';

export interface PullRequestServiceDeps {
    /** This server's own REST base URL; every call goes through its pull request routes. */
    getLocalBaseUrl: () => string;
    /** The origin id the pull request routes key a repo's pull requests by. */
    resolveOriginId: (repoId: string) => Promise<string>;
}

interface IdentityJson { id?: string | number; displayName?: string; login?: string; avatarUrl?: string }
interface PullRequestJson {
    number: number; title: string; description?: string; author?: IdentityJson; sourceBranch?: string; targetBranch?: string;
    status?: string; isDraft?: boolean; createdAt?: string; updatedAt?: string; url?: string; labels?: string[];
    reviewers?: { identity?: IdentityJson; vote?: string; isRequired?: boolean }[];
    headSha?: string; baseSha?: string;
    mergeability?: { state?: string };
    autoMerge?: { enabled?: boolean; state?: string; mergeMethod?: string; blockedReason?: string };
}
interface CheckJson { id: string; name: string; group?: string; status: string; description?: string; detailsUrl?: string; startedAt?: string; completedAt?: string }
interface CommitJson { id: string; shortId?: string; subject?: string; message?: string; author?: IdentityJson; authoredAt?: string; url?: string }
interface ThreadJson {
    id: string | number; status?: string;
    comments?: { id: string | number; author?: IdentityJson; body?: string; createdAt?: string; url?: string }[];
    threadContext?: { filePath?: string; line?: number; startLine?: number; endLine?: number; side?: string };
}

const ts = (value: string | undefined) => {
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
    });
    if (detail) {
        out.description = pr.description ?? '';
        out.reviewers = (pr.reviewers ?? []).map(r => ({
            $typeName: 'coc.v1.Reviewer' as const, person: person(r.identity), vote: VOTE[r.vote ?? ''] ?? ReviewVote.UNSPECIFIED, required: r.isRequired ?? false,
        }));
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

export function toCheck(c: CheckJson): Check {
    return create(CheckSchema, {
        id: c.id, name: c.name, group: c.group ?? '', state: CHECK[c.status] ?? CheckState.UNSPECIFIED,
        description: c.description ?? '', url: c.detailsUrl ?? '', startedAt: ts(c.startedAt), completedAt: ts(c.completedAt),
    });
}

export function toThread(t: ThreadJson): ReviewThread {
    const ctx = t.threadContext ?? {};
    const start = ctx.startLine ?? ctx.line ?? 0;
    return create(ReviewThreadSchema, {
        id: String(t.id),
        resolved: t.status === 'resolved' || t.status === 'closed',
        path: ctx.filePath ?? '',
        startLine: start,
        endLine: ctx.endLine ?? ctx.line ?? start,
        onOldSide: ctx.side === 'left',
        comments: (t.comments ?? []).map(c => ({
            id: String(c.id), author: person(c.author), body: c.body ?? '', createdAt: ts(c.createdAt), url: c.url ?? '',
        })),
    });
}

/** Resolves a repo id to the origin id its pull requests are stored under, as the pull request routes do. */
export function originIdResolver(repos: Pick<RepoTreeService, 'resolveRepo'>, store: ProcessStore): (repoId: string) => Promise<string> {
    return async repoId => {
        const repo = await repos.resolveRepo(repoId);
        if (!repo) {throw new ConnectError(`repo ${repoId} not found`, Code.NotFound);}
        const scope = await resolvePullRequestStorageScope({ workspaceId: repoId, repoId, remoteUrl: repo.remoteUrl, rootPath: repo.localPath, processStore: store });
        return scope.storageOriginId;
    };
}

const required = (value: string, name: string) => {
    if (!value) {throw new ConnectError(`${name} is required`, Code.InvalidArgument);}
    return value;
};

const positive = (value: number) => {
    if (!(value > 0)) {throw new ConnectError('number is required', Code.InvalidArgument);}
    return value;
};

export function createPullRequestService(deps: PullRequestServiceDeps): ServiceImpl<typeof PullRequestService> {
    /** `/api/origins/<origin>/pull-requests` for a repo, plus its `workspaceId` query. */
    const base = async (repoId: string) => {
        const origin = await deps.resolveOriginId(required(repoId, 'repo_id'));
        return { path: `/api/origins/${encodeURIComponent(origin)}/pull-requests`, scope: `workspaceId=${encodeURIComponent(repoId)}` };
    };
    const get = <T>(pathname: string) => loopbackJson<T>(deps.getLocalBaseUrl(), pathname);
    const one = async (repoId: string, number: number, suffix = '', query = '') => {
        const b = await base(repoId);
        return `${b.path}/${positive(number)}${suffix}?${b.scope}${query}`;
    };

    return {
        async listPullRequests(req) {
            const b = await base(req.repoId);
            const size = Math.min(req.pageSize > 0 ? req.pageSize : 25, 100);
            const skip = Number.parseInt(req.pageToken || '0', 10) || 0;
            const filter = FILTER[req.filter] ?? 'open';
            // Providers list merged and closed together, and the route filters titles
            // after paging, so those filters read the newest 100 and page here.
            const local = req.query !== '' || filter === 'merged' || filter === 'closed';
            const q = new URLSearchParams({
                workspaceId: req.repoId, status: local && filter !== 'open' ? (filter === 'all' ? 'all' : 'closed') : filter,
                scope: req.mine ? 'mine' : 'all', top: String(local ? 100 : size + 1), skip: String(local ? 0 : skip),
            });
            if (req.refresh) {q.set('force', 'true');}
            const result = await get<{ pullRequests: PullRequestJson[] }>(`${b.path}?${q}`);
            let all = result.pullRequests.map(pr => toPullRequest(pr, false, req.repoId));
            if (filter === 'merged') {all = all.filter(pr => pr.state === PullRequestState.MERGED);}
            if (filter === 'closed') {all = all.filter(pr => pr.state === PullRequestState.CLOSED);}
            if (req.query) {
                const needle = req.query.toLowerCase();
                all = all.filter(pr => pr.title.toLowerCase().includes(needle));
            }
            const page = local ? all.slice(skip, skip + size + 1) : all;
            return {
                pullRequests: page.slice(0, size),
                nextPageToken: page.length > size ? String(skip + size) : '',
            };
        },

        async getPullRequest(req) {
            const pr = await get<PullRequestJson>(await one(req.repoId, req.number, '', req.refresh ? '&force=true' : ''));
            return { pullRequest: toPullRequest(pr, true, req.repoId) };
        },

        async listPullRequestCommits(req) {
            const result = await get<{ commits: CommitJson[] }>(await one(req.repoId, req.number, '/commits'));
            return {
                commits: result.commits.map((c): PullRequestCommit => ({
                    $typeName: 'coc.v1.PullRequestCommit', sha: c.id, shortSha: c.shortId ?? c.id.slice(0, 7),
                    subject: c.subject ?? (c.message ?? '').split('\n')[0], message: c.message ?? '',
                    author: person(c.author), authoredAt: ts(c.authoredAt), url: c.url ?? '',
                })),
            };
        },

        async listPullRequestChecks(req) {
            const result = await get<{ checks: CheckJson[] }>(await one(req.repoId, req.number, '/checks', req.refresh ? '&force=true' : ''));
            return { checks: result.checks.map(toCheck), state: checksState(result.checks.map(c => c.status)) };
        },

        async listReviewThreads(req) {
            const result = await get<{ threads: ThreadJson[] }>(await one(req.repoId, req.number, '/threads'));
            return { threads: result.threads.map(toThread) };
        },

        async getPullRequestDiff(req) {
            if (req.path) {
                const file = req.path.split('/').map(encodeURIComponent).join('/');
                const result = await get<{ diff?: string }>(await one(req.repoId, req.number, `/diff/files/${file}`));
                return { diff: result.diff ?? '' };
            }
            return { diff: await loopbackText(deps.getLocalBaseUrl(), await one(req.repoId, req.number, '/diff')) };
        },

        async setAutoMerge(req) {
            const b = await base(req.repoId);
            await loopbackJson(deps.getLocalBaseUrl(), `${b.path}/${positive(req.number)}/auto-merge`, 'POST', {
                workspaceId: req.repoId, enabled: req.enabled, ...(req.mergeMethod ? { mergeMethod: req.mergeMethod } : {}),
            });
            return {};
        },
    };
}

export function registerPullRequestService(router: ConnectRouter, deps: PullRequestServiceDeps): void {
    router.service(PullRequestService, createPullRequestService(deps));
}
