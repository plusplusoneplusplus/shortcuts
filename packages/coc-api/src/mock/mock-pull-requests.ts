import { clone, create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type ServiceImpl } from '@connectrpc/connect';
import {
    AutoMergeState, CheckSchema, CheckState, ChecksState, Mergeability, PullRequestFilter, PullRequestSchema,
    PullRequestService, PullRequestState, ReviewCommentSchema, ReviewEvent, ReviewThreadKind, ReviewThreadSchema, ReviewVote,
    RecentPullRequestSchema, ReviewProgressSchema,
    type Check, type PullRequest, type PullRequestChat, type PullRequestCommit, type RecentPullRequest, type ReviewProgress, type ReviewThread,
    type Person, type ReviewCommentPosition,
} from '../gen/coc/v1/pull_request_pb';
import {
    checkLogTailLines, validateCreateReviewComment, validateUpdateReviewThread, validateSubmitReview,
    validateUpdateReviewer, isResolvedThreadStatus, requestedThreadStatus,
} from '../pull-request-reviews';
import { mockPage, typescriptMockCore, type MockApiCore } from './mock-core';

/** One mock pull request with everything PullRequestService can read about it. */
export interface MockPullRequest {
    pullRequest: PullRequest;
    /** The signed-in user wrote or reviews it. */
    mine: boolean;
    commits: PullRequestCommit[];
    checks: Check[];
    threads: ReviewThread[];
    /** Unified diffs by path; '' = the whole pull request. */
    diffs: Record<string, string>;
    /** Check logs by check id; checks without one get a short made-up log. */
    logs?: Record<string, string[]>;
}

/** The signed-in mock user, who writes reviews and comments. */
const MOCK_ME = { id: 'u1', name: 'Mock User', login: 'mock-user' };

const MINUTE = 60_000;

export function defaultMockPullRequests(now: Date = new Date()): Record<string, MockPullRequest[]> {
    const at = (minutesAgo: number) => timestampFromDate(new Date(now.getTime() - minutesAgo * MINUTE));
    const me = { id: 'u1', name: 'Mock User', login: 'mock-user' };
    const other = { id: 'u2', name: 'Other Dev', login: 'other-dev' };
    const fileDiff = '--- a/packages/coc-api/src/index.ts\n+++ b/packages/coc-api/src/index.ts\n@@ -1,2 +1,2 @@\n export * from \'./client\';\n-export const API_VERSION = 5;\n+export const API_VERSION = 6;\n';
    // PR 1312: one file of each kind, so a Changes view can be tried on every case.
    const changesFiles: Record<string, string> = {
        'packages/coc-api/src/search.ts': [
            'diff --git a/packages/coc-api/src/search.ts b/packages/coc-api/src/search.ts',
            'index 1a2b3c4..5d6e7f8 100644',
            '--- a/packages/coc-api/src/search.ts',
            '+++ b/packages/coc-api/src/search.ts',
            '@@ -10,6 +10,8 @@ export function snippetOf(text: string, query: string): Snippet {',
            '     const lower = text.toLowerCase();',
            '     const at = lower.indexOf(query.toLowerCase());',
            '-    if (at < 0) {return { text: text.slice(0, 80), highlights: [] };}',
            '+    if (at < 0) {',
            '+        return { text: text.slice(0, SNIPPET_LENGTH), highlights: [] };',
            '+    }',
            '     const start = Math.max(0, at - 20);',
            '     return { text: text.slice(start, start + 80), highlights: [{ start: at - start, length: query.length }] };',
            ' }',
            '',
        ].join('\n'),
        'packages/coc-api/src/schedules.ts': [
            'diff --git a/packages/coc-api/src/schedules.ts b/packages/coc-api/src/schedules.ts',
            'new file mode 100644',
            'index 0000000..9a8b7c6',
            '--- /dev/null',
            '+++ b/packages/coc-api/src/schedules.ts',
            '@@ -0,0 +1,5 @@',
            "+/** Next run of a schedule, or undefined when it is paused. */",
            '+export function nextRun(schedule: { paused: boolean; next?: Date }): Date | undefined {',
            '+    if (schedule.paused) {return undefined;}',
            '+    return schedule.next;',
            '+}',
            '',
        ].join('\n'),
        'packages/coc-api/src/legacy-badges.ts': [
            'diff --git a/packages/coc-api/src/legacy-badges.ts b/packages/coc-api/src/legacy-badges.ts',
            'deleted file mode 100644',
            'index 4c5d6e7..0000000',
            '--- a/packages/coc-api/src/legacy-badges.ts',
            '+++ /dev/null',
            '@@ -1,3 +0,0 @@',
            '-export function badgeOf(state: string): string {',
            "-    return state === 'open' ? 'Open' : 'Closed';",
            '-}',
            '',
        ].join('\n'),
        'packages/coc-api/src/pr-badges.ts': [
            'diff --git a/packages/coc-api/src/badges.ts b/packages/coc-api/src/pr-badges.ts',
            'similarity index 88%',
            'rename from packages/coc-api/src/badges.ts',
            'rename to packages/coc-api/src/pr-badges.ts',
            'index 2b3c4d5..6e7f8a9 100644',
            '--- a/packages/coc-api/src/badges.ts',
            '+++ b/packages/coc-api/src/pr-badges.ts',
            '@@ -1,4 +1,4 @@',
            "-/** Badge text for a chat's pull requests. */",
            "+/** Badge text for a chat's pull request chips. */",
            ' export function prBadge(count: number): string {',
            "     return count === 1 ? '1 PR' : `${count} PRs`;",
            ' }',
            '',
        ].join('\n'),
        'docs/images/schedules.png': [
            'diff --git a/docs/images/schedules.png b/docs/images/schedules.png',
            'new file mode 100644',
            'index 0000000..3f4e5d6',
            'Binary files /dev/null and b/docs/images/schedules.png differ',
            '',
        ].join('\n'),
    };
    const changesDiffs = { '': Object.values(changesFiles).join(''), ...changesFiles };
    const pr = (number: number, title: string, state: PullRequestState, checks: ChecksState, minutesAgo: number, author = me) => create(PullRequestSchema, {
        number, title, state, checks, url: `https://github.com/example/shortcuts/pull/${number}`, repo: 'example/shortcuts', repoId: 'repo-shortcuts',
        author, sourceBranch: `feature/${number}`, targetBranch: 'main', createdAt: at(minutesAgo), updatedAt: at(minutesAgo / 2),
        description: `## ${title}\n\nMock pull request.`, headSha: `${number}`.padEnd(40, 'a'), baseSha: 'b'.repeat(40),
        mergeability: state === PullRequestState.OPEN ? Mergeability.MERGEABLE : Mergeability.UNSPECIFIED,
        autoMerge: { state: AutoMergeState.OFF },
        reviewers: [{ person: other, vote: ReviewVote.APPROVED, required: true }],
    });
    return {
        'repo-shortcuts': [
            {
                pullRequest: pr(1316, 'coc-api: pull requests over Connect', PullRequestState.OPEN, ChecksState.PENDING, 20),
                mine: true,
                commits: [{ sha: 'c'.repeat(40), shortSha: 'ccccccc', subject: 'coc-api: PullRequestService', message: 'coc-api: PullRequestService\n\nLists, details, checks.', author: me, authoredAt: at(25), url: '' } as PullRequestCommit],
                checks: [
                    create(CheckSchema, { id: 'ck1', name: 'Linux tests', group: 'CI', state: CheckState.SUCCESS, startedAt: at(18), completedAt: at(10) }),
                    create(CheckSchema, { id: 'ck2', name: 'Windows tests', group: 'CI', state: CheckState.RUNNING, startedAt: at(18) }),
                ],
                threads: [create(ReviewThreadSchema, {
                    id: 't1', path: 'packages/coc-api/src/index.ts', startLine: 2, endLine: 2,
                    comments: [{ id: 'c1', author: other, body: 'Bump looks right.', createdAt: at(5), url: '' }],
                })],
                diffs: { '': fileDiff, 'packages/coc-api/src/index.ts': fileDiff },
            },
            {
                pullRequest: pr(1310, 'Fix the Windows path join', PullRequestState.OPEN, ChecksState.FAILING, 300, other),
                mine: false, commits: [], checks: [create(CheckSchema, { id: 'ck3', name: 'Windows tests', state: CheckState.FAILURE, url: 'https://github.com/example/shortcuts/actions/runs/3/job/3' })], threads: [], diffs: {},
                logs: { ck3: [
                    'Run npm run test:run -w packages/coc',
                    ' RUN  v3.2.4 D:/a/shortcuts/shortcuts/packages/coc',
                    ' ✓ test/server/paths.test.ts (12 tests) 41ms',
                    ' ❯ test/server/path-join.test.ts (3 tests | 1 failed) 18ms',
                    '   × joins a drive root and a relative path',
                    "     → expected 'C:\\\\repo' to be 'C:\\repo'",
                    ' Test Files  1 failed | 1 passed (2)',
                    '      Tests  1 failed | 14 passed (15)',
                    '##[error]Process completed with exit code 1.',
                ] },
            },
            // The PRs the mock chats show as badges (fixtures.ts), so every badge opens.
            {
                pullRequest: (() => {
                    const p = pr(1312, 'coc-api: chat search, PR badges and schedules', PullRequestState.OPEN, ChecksState.FAILING, 90);
                    p.description = [
                        '## coc-api: chat search, PR badges and schedules', '',
                        '- Chat search answers plain-text snippets with highlight ranges, shared by the mock and the real server.',
                        '- Snippets fall back to the first `SNIPPET_LENGTH` characters when the query is not found.',
                        '- New `nextRun` helper in `schedules.ts` for the Scheduled page.',
                        '- PR badges move from `badges.ts` to `pr-badges.ts`; the unused `legacy-badges.ts` is deleted.',
                        '- Docs: a screenshot of the schedules list.',
                    ].join('\n');
                    return p;
                })(),
                mine: true,
                commits: [{ sha: 'd'.repeat(40), shortSha: 'ddddddd', subject: 'coc-api: chat search, PR badges and schedules', message: 'coc-api: chat search, PR badges and schedules', author: me, authoredAt: at(95), url: '' } as PullRequestCommit],
                checks: [
                    create(CheckSchema, { id: 'ck12-lint', name: 'Lint', group: 'CI', state: CheckState.SUCCESS, startedAt: at(85), completedAt: at(83), url: 'https://github.com/example/shortcuts/actions/runs/12/job/1' }),
                    create(CheckSchema, { id: 'ck12-build', name: 'Build', group: 'CI', state: CheckState.SUCCESS, startedAt: at(85), completedAt: at(78), url: 'https://github.com/example/shortcuts/actions/runs/12/job/2' }),
                    create(CheckSchema, { id: 'ck12-linux', name: 'Linux tests', group: 'CI', state: CheckState.SUCCESS, startedAt: at(78), completedAt: at(66), url: 'https://github.com/example/shortcuts/actions/runs/12/job/3' }),
                    create(CheckSchema, { id: 'ck12-mac', name: 'macOS tests', group: 'CI', state: CheckState.SKIPPED, description: 'No macOS runner for draft-tier CI', url: 'https://github.com/example/shortcuts/actions/runs/12/job/4' }),
                    create(CheckSchema, { id: 'ck12-windows', name: 'Windows tests', group: 'CI', state: CheckState.FAILURE, startedAt: at(78), completedAt: at(61), description: '1 test failed', url: 'https://github.com/example/shortcuts/actions/runs/12/job/5' }),
                ],
                threads: [
                    create(ReviewThreadSchema, {
                        id: 't12-1', path: 'packages/coc-api/src/search.ts', startLine: 2, endLine: 2, status: 'active', createdAt: at(40),
                        comments: [{ id: 'c12-1', author: other, body: 'Is `lower` needed here, or can we compare case-insensitively in `indexOf`?', createdAt: at(40), url: '' }],
                    }),
                    create(ReviewThreadSchema, {
                        id: 't12-2', path: 'packages/coc-api/src/search.ts', startLine: 13, endLine: 13, status: 'active', createdAt: at(35),
                        comments: [
                            { id: 'c12-2', author: other, body: 'This still slices 80 characters; should it use `SNIPPET_LENGTH` too?', createdAt: at(35), url: '' },
                            { id: 'c12-3', author: me, body: 'Good catch, will fix.', createdAt: at(30), url: '' },
                        ],
                    }),
                    create(ReviewThreadSchema, {
                        id: 'review-12', kind: ReviewThreadKind.REVIEW_SUMMARY, status: 'active', createdAt: at(34),
                        comments: [{ id: 'review-12', author: other, body: 'Nice cleanup. Two questions inline on search.ts before this goes in.', createdAt: at(34), url: '' }],
                    }),
                    create(ReviewThreadSchema, {
                        id: 'comment-12', kind: ReviewThreadKind.COMMENT, status: 'active', createdAt: at(32),
                        comments: [{ id: 'comment-12', author: me, body: 'Windows failure is the CRLF snippet test; fixing next.', createdAt: at(32), url: '' }],
                    }),
                    create(ReviewThreadSchema, {
                        id: 't12-3', path: 'packages/coc-api/src/schedules.ts', startLine: 3, endLine: 3, resolved: true, status: 'resolved', createdAt: at(50),
                        comments: [
                            { id: 'c12-4', author: other, body: 'Should a paused schedule return `null` instead?', createdAt: at(50), url: '' },
                            { id: 'c12-5', author: me, body: 'Kept `undefined` to match the other helpers.', createdAt: at(45), url: '' },
                        ],
                    }),
                ],
                diffs: changesDiffs,
                logs: { 'ck12-windows': [
                    'Run npm run test:run -w packages/coc-api',
                    '',
                    ' RUN  v4.1.10 D:/a/shortcuts/shortcuts/packages/coc-api',
                    '',
                    ' ✓ test/schedules.test.ts (4 tests) 9ms',
                    ' ✓ test/pr-badges.test.ts (3 tests) 6ms',
                    ' ❯ test/search.test.ts (11 tests | 1 failed) 31ms',
                    '   × snippet falls back to SNIPPET_LENGTH when the query is missing',
                    "     → expected 'Line one\\r\\nLine two' to be 'Line one\\nLine two'",
                    '',
                    ' FAIL  test/search.test.ts > snippet falls back to SNIPPET_LENGTH when the query is missing',
                    'AssertionError: expected \'Line one\\r\\nLine two\' to be \'Line one\\nLine two\'',
                    ' ❯ test/search.test.ts:58:41',
                    '',
                    ' Test Files  1 failed | 2 passed (3)',
                    '      Tests  1 failed | 17 passed (18)',
                    '   Duration  1.42s',
                    '',
                    '##[error]Process completed with exit code 1.',
                ] },
            },
            {
                pullRequest: pr(1306, 'ci: cache the native build', PullRequestState.OPEN, ChecksState.FAILING, 400),
                mine: true, commits: [], checks: [create(CheckSchema, { id: 'ck4', name: 'Native build', state: CheckState.FAILURE })], threads: [], diffs: {},
            },
            { pullRequest: pr(1290, 'Fix the login bug', PullRequestState.MERGED, ChecksState.UNSPECIFIED, 3000), mine: true, commits: [], checks: [], threads: [], diffs: {} },
            {
                pullRequest: pr(1300, 'ci: split the test jobs', PullRequestState.MERGED, ChecksState.UNSPECIFIED, 2000),
                mine: true, commits: [], checks: [], threads: [], diffs: {},
            },
        ],
    };
}

const SUMMARY_ONLY: (keyof PullRequest)[] = ['description', 'reviewers', 'mergeability', 'autoMerge', 'headSha', 'baseSha'];

function combined(checks: Check[]): ChecksState {
    if (checks.length === 0) {return ChecksState.UNSPECIFIED;}
    if (checks.some(c => c.state === CheckState.FAILURE)) {return ChecksState.FAILING;}
    if (checks.some(c => c.state === CheckState.PENDING || c.state === CheckState.RUNNING)) {return ChecksState.PENDING;}
    return ChecksState.PASSING;
}

export function createMockPullRequestService(repos: Record<string, MockPullRequest[]>, core: MockApiCore = typescriptMockCore): ServiceImpl<typeof PullRequestService> {
    const list = (repoId: string) => {
        const found = repos[repoId];
        if (!found) {throw new ConnectError(`repo ${repoId} not found`, Code.NotFound);}
        return found;
    };
    const one = (repoId: string, number: number) => {
        const found = list(repoId).find(p => p.pullRequest.number === number);
        if (!found) {throw new ConnectError(`pull request ${number} not found`, Code.NotFound);}
        return found;
    };
    const wanted: Record<PullRequestFilter, PullRequestState[] | undefined> = {
        [PullRequestFilter.UNSPECIFIED]: [PullRequestState.OPEN, PullRequestState.DRAFT],
        [PullRequestFilter.OPEN]: [PullRequestState.OPEN, PullRequestState.DRAFT],
        [PullRequestFilter.MERGED]: [PullRequestState.MERGED],
        [PullRequestFilter.CLOSED]: [PullRequestState.CLOSED],
        [PullRequestFilter.ALL]: undefined,
    };
    // Local state: chat bindings, review progress and recently opened, per repo.
    const chats = new Map<string, PullRequestChat[]>([
        // PR 1312 is the one the "Move the API to Protobuf" thread opened, so clients can ask that chat about it.
        ['repo-shortcuts', [{ $typeName: 'coc.v1.PullRequestChat', number: 1312, chatId: 'chat-coc-api', createdAt: timestampFromDate(new Date(Date.now() - 90 * MINUTE)) }]],
    ]);
    const progress = new Map<string, ReviewProgress>();
    const recent = new Map<string, RecentPullRequest[]>();
    const positive = (number: number) => {
        if (!(number > 0)) {throw new ConnectError('number is required', Code.InvalidArgument);}
        return number;
    };
    // Fixture threads without a kind are discussions: they take replies and resolve.
    for (const p of Object.values(repos).flat()) {
        for (const t of p.threads) {
            if (t.kind === ReviewThreadKind.UNSPECIFIED || t.kind === ReviewThreadKind.DISCUSSION) {
                t.kind = ReviewThreadKind.DISCUSSION;
                t.canReply = true;
                t.canResolve = true;
            }
        }
    }
    let seq = 0;
    const person = (): Person => ({ $typeName: 'coc.v1.Person', ...MOCK_ME, avatarUrl: '' });
    const newComment = (body: string) => create(ReviewCommentSchema, {
        id: `mc${++seq}`, author: person(), body, createdAt: timestampFromDate(new Date()), url: '',
    });
    // GitHub's rules: line comments are discussions; a review body or a general comment takes no replies.
    const newThread = (body: string, position?: ReviewCommentPosition, kind = position ? ReviewThreadKind.DISCUSSION : ReviewThreadKind.COMMENT): ReviewThread => create(ReviewThreadSchema, {
        id: `mt${++seq}`, comments: [newComment(body)], resolved: false, status: 'active', createdAt: timestampFromDate(new Date()),
        kind, canReply: kind === ReviewThreadKind.DISCUSSION, canResolve: kind === ReviewThreadKind.DISCUSSION,
        path: position?.path ?? '', startLine: position ? position.startLine || position.endLine : 0, endLine: position?.endLine ?? 0,
        onOldSide: position?.onOldSide ?? false,
    });
    const thread = (repoId: string, number: number, id: string, what: 'reply to' | 'resolve') => {
        const found = one(repoId, number).threads.find(t => t.id === id);
        if (!found) {throw new ConnectError(`review thread ${id} not found`, Code.NotFound);}
        if (!(what === 'reply to' ? found.canReply : found.canResolve)) {
            throw new ConnectError(`can't ${what} review thread ${id}: only line comment threads take replies and resolve`, Code.FailedPrecondition);
        }
        return found;
    };
    return {
        listPullRequests(req) {
            const states = wanted[req.filter];
            const all = list(req.repoId)
                .filter(p => !states || states.includes(p.pullRequest.state))
                .filter(p => !req.mine || p.mine)
                .filter(p => !req.query || p.pullRequest.title.toLowerCase().includes(req.query.toLowerCase()))
                .map(p => {
                    const summary = clone(PullRequestSchema, p.pullRequest);
                    const empty = create(PullRequestSchema);
                    for (const key of SUMMARY_ONLY) {(summary as unknown as Record<string, unknown>)[key] = empty[key];}
                    return summary;
                });
            const { items, next } = mockPage(core, all, req.pageToken, Math.min(req.pageSize > 0 ? req.pageSize : 25, 100));
            return { pullRequests: items, nextPageToken: next };
        },
        getPullRequest(req) {
            const pullRequest = clone(PullRequestSchema, one(req.repoId, req.number).pullRequest);
            pullRequest.viewerIsAuthor = pullRequest.author?.login === MOCK_ME.login;
            for (const r of pullRequest.reviewers) {r.isViewer = r.person?.id === MOCK_ME.id;}
            return { pullRequest };
        },
        listCommitPullRequests(req) {
            if (!req.sha) {throw new ConnectError('sha is required', Code.InvalidArgument);}
            const found = list(req.repoId).filter(p => p.pullRequest.headSha === req.sha || p.commits.some(c => c.sha === req.sha));
            return { pullRequests: found.map(p => clone(PullRequestSchema, p.pullRequest)) };
        },
                listPullRequestCommits(req) {
            return { commits: one(req.repoId, req.number).commits };
        },
        listPullRequestChecks(req) {
            const checks = one(req.repoId, req.number).checks;
            return { checks, state: combined(checks) };
        },
        listReviewers(req) {
            const reviewers = one(req.repoId, req.number).pullRequest.reviewers;
            for (const r of reviewers) {r.isViewer = r.person?.id === MOCK_ME.id;}
            return { reviewers };
        },
        listReviewThreads(req) {
            const ms = (t: ReviewThread) => (t.createdAt ? Number(t.createdAt.seconds) * 1000 + t.createdAt.nanos / 1e6 : 0);
            return { threads: [...one(req.repoId, req.number).threads].sort((a, b) => ms(a) - ms(b)) };
        },
        getPullRequestDiff(req) {
            const pr = one(req.repoId, req.number);
            const diff = pr.diffs[req.path] ?? '';
            if (req.sides) {
                if (!req.path) {throw new ConnectError('path is required with sides', Code.InvalidArgument);}
                const fileName = req.path.split('/').pop() ?? req.path;
                const binary = /^Binary files /m.test(diff);
                const added = /^new file mode/m.test(diff);
                const deleted = /^deleted file mode/m.test(diff);
                // Hunk body lines only: skip the git headers (diff --git, index, ---/+++ and friends).
                const body = diff.split('\n').filter(l => /^[-+ ]/.test(l) && !l.startsWith('--- ') && !l.startsWith('+++ '));
                const side = (prefix: string, ref: string, exists: boolean) => ({
                    $typeName: 'coc.v1.PullRequestFileSide' as const, ref, exists: diff !== '' && exists,
                    content: binary || !exists ? '' : body.filter(l => l.startsWith(prefix) || l.startsWith(' ')).map(l => l.slice(1)).join('\n'),
                });
                return {
                    diff: '', fullContextUnavailable: false, fullContextUnavailableReason: '',
                    sides: { $typeName: 'coc.v1.PullRequestFileSides', path: req.path, fileName, language: '', base: side('-', pr.pullRequest.baseSha, !added), head: side('+', pr.pullRequest.headSha, !deleted), binary, tooLarge: false },
                };
            }
            return { diff };
        },
        submitReview(req) {
            validateSubmitReview(req);
            const found = one(req.repoId, req.number);
            for (const c of req.comments) {found.threads.push(newThread(c.body, c.position));}
            if (req.body.trim()) {found.threads.push(newThread(req.body, undefined, ReviewThreadKind.REVIEW_SUMMARY));}
            const vote = req.event === ReviewEvent.APPROVE ? ReviewVote.APPROVED
                : req.event === ReviewEvent.REQUEST_CHANGES ? ReviewVote.REJECTED
                : req.event === ReviewEvent.APPROVE_WITH_SUGGESTIONS ? ReviewVote.APPROVED_WITH_SUGGESTIONS
                : req.event === ReviewEvent.REJECT ? ReviewVote.REJECTED
                : req.event === ReviewEvent.RESET_VOTE ? ReviewVote.NONE : undefined;
            if (vote !== undefined) {
                const reviewers = found.pullRequest.reviewers.filter(r => r.person?.id !== MOCK_ME.id);
                reviewers.push({ $typeName: 'coc.v1.Reviewer', person: person(), vote, required: false, isViewer: true });
                found.pullRequest.reviewers = reviewers;
            }
            const reviewId = `review-${++seq}`;
            return { reviewId, url: `${found.pullRequest.url}#pullrequestreview-${seq}` };
        },
        createReviewComment(req) {
            validateCreateReviewComment(req);
            if (req.parentId) {
                const comment = newComment(req.body);
                thread(req.repoId, req.number, req.parentId, 'reply to').comments.push(comment);
                return { comment };
            }
            const created = newThread(req.body, req.position);
            one(req.repoId, req.number).threads.push(created);
            return { comment: created.comments[0], thread: created };
        },
        updateReviewThread(req) {
            validateUpdateReviewThread(req);
            const t = thread(req.repoId, req.number, req.thread!.id, 'resolve');
            const status = requestedThreadStatus(req);
            t.resolved = isResolvedThreadStatus(status);
            t.status = status;
            return {};
        },
        updateReviewer(req) {
            validateUpdateReviewer(req);
            const p = one(req.repoId, req.number).pullRequest;
            const reviewer = p.reviewers.find(r => r.person?.id === req.reviewerId);
            if (!reviewer) {throw new ConnectError(`${req.reviewerId} is not a reviewer of pull request ${req.number}`, Code.NotFound);}
            reviewer.required = req.required;
            return { reviewer };
        },
        getCheckLog(req) {
            const tail = checkLogTailLines(req);
            const found = one(req.repoId, req.number);
            const check = found.checks.find(c => c.id === req.checkId);
            if (!check) {throw new ConnectError(`check ${req.checkId} not found`, Code.NotFound);}
            if (check.state === CheckState.PENDING) {throw new ConnectError(`${check.name} has not started, so it has no log yet`, Code.FailedPrecondition);}
            const lines = found.logs?.[check.id] ?? (check.state === CheckState.FAILURE
                ? [`Run ${check.name}`, 'Error: something went wrong', '##[error]Process completed with exit code 1.']
                : [`Run ${check.name}`, 'All good.']);
            return { lines: lines.slice(Math.max(0, lines.length - tail)), totalLines: lines.length, step: check.name, url: check.url };
        },
        mergePullRequest(req) {
            const p = one(req.repoId, positive(req.number)).pullRequest;
            if (p.state === PullRequestState.DRAFT) {throw new ConnectError(`pull request ${req.number} is a draft`, Code.FailedPrecondition);}
            if (p.state !== PullRequestState.OPEN) {throw new ConnectError(`pull request ${req.number} is not open`, Code.FailedPrecondition);}
            if (p.mergeability === Mergeability.CONFLICTING) {throw new ConnectError(`pull request ${req.number} has conflicts`, Code.FailedPrecondition);}
            if (p.mergeability === Mergeability.BLOCKED) {throw new ConnectError(`pull request ${req.number} is blocked by checks or reviews`, Code.FailedPrecondition);}
            if (req.expectedHeadSha && req.expectedHeadSha !== p.headSha) {
                throw new ConnectError(`pull request ${req.number} head moved to ${p.headSha}`, Code.FailedPrecondition);
            }
            const now = timestampFromDate(new Date());
            p.state = PullRequestState.MERGED;
            p.mergedAt = now;
            p.updatedAt = now;
            p.mergeability = Mergeability.UNSPECIFIED;
            p.autoMerge = { $typeName: 'coc.v1.AutoMerge', state: AutoMergeState.OFF, mergeMethod: '', blockedReason: '' };
            const mergeCommitSha = `${p.number}`.padEnd(40, 'm');
            return { state: PullRequestState.MERGED, mergeCommitSha };
        },
        setAutoMerge(req) {
            const p = one(req.repoId, req.number).pullRequest;
            if (p.state !== PullRequestState.OPEN && p.state !== PullRequestState.DRAFT) {
                throw new ConnectError(`pull request ${req.number} is not open`, Code.FailedPrecondition);
            }
            p.autoMerge = { $typeName: 'coc.v1.AutoMerge', state: req.enabled ? AutoMergeState.ARMED : AutoMergeState.OFF, mergeMethod: req.enabled ? req.mergeMethod : '', blockedReason: '' };
            return {};
        },
        listPullRequestChats(req) {
            list(req.repoId);
            return {
                chats: (chats.get(req.repoId) ?? [])
                    .filter(c => (!req.chatId || c.chatId === req.chatId) && (!req.number || c.number === req.number)),
            };
        },
        updatePullRequestChat(req) {
            list(req.repoId);
            const number = positive(req.number);
            const all = chats.get(req.repoId) ?? [];
            const bound = all.find(c => c.number === number);
            if (req.archiveBoundChat && req.chatId) {throw new ConnectError('archive_bound_chat unbinds; leave chat_id empty', Code.InvalidArgument);}
            const rest = all.filter(c => c.number !== number);
            if (req.chatId) {rest.push({ $typeName: 'coc.v1.PullRequestChat', number, chatId: req.chatId, createdAt: timestampFromDate(new Date()) });}
            chats.set(req.repoId, rest);
            return { archivedChatId: req.archiveBoundChat ? bound?.chatId ?? '' : '' };
        },
        getReviewProgress(req) {
            list(req.repoId);
            if (!req.headSha) {throw new ConnectError('head_sha is required', Code.InvalidArgument);}
            return { progress: progress.get(`${req.repoId}|${positive(req.number)}|${req.headSha}`)
                ?? create(ReviewProgressSchema, { repoId: req.repoId, number: req.number, headSha: req.headSha }) };
        },
        updateReviewProgress(req) {
            const p = req.progress;
            if (!p?.headSha) {throw new ConnectError('progress.head_sha is required', Code.InvalidArgument);}
            list(p.repoId);
            const stored = create(ReviewProgressSchema, { ...p, number: positive(p.number), updatedAt: timestampFromDate(new Date()) });
            progress.set(`${p.repoId}|${p.number}|${p.headSha}`, stored);
            return { progress: stored };
        },
        listRecentPullRequests(req) {
            list(req.repoId);
            return { pullRequests: recent.get(req.repoId) ?? [] };
        },
        updateRecentPullRequests(req) {
            list(req.repoId);
            const all = recent.get(req.repoId) ?? [];
            if (req.change.case === 'add') {
                const add = req.change.value;
                const number = positive(add.number);
                recent.set(req.repoId, [
                    create(RecentPullRequestSchema, { ...add, repoId: req.repoId, number, openedAt: timestampFromDate(new Date()) }),
                    ...all.filter(r => r.number !== number),
                ].slice(0, 20));
            } else if (req.change.case === 'remove') {
                recent.set(req.repoId, all.filter(r => r.number !== req.change.value));
            } else {
                throw new ConnectError('add or remove is required', Code.InvalidArgument);
            }
            return { pullRequests: recent.get(req.repoId) ?? [] };
        },
    };
}
