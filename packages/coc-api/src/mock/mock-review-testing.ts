/**
 * Mock past bugs: every repo has the same three. Error codes follow the real
 * server (`coc-native/rust/server/src/services/review_testing.rs`).
 */
import { create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type ServiceImpl } from '@connectrpc/connect';
import {
    MergedPullRequestSchema, PastBugSchema, ReviewTestCasesSchema,
    type ReviewTestCases, type ReviewTestingService,
} from '../gen/coc/v1/review_testing_pb';

const merged = (number: number, title: string) => create(MergedPullRequestSchema, {
    number, title,
    commitSha: number.toString(16).padStart(40, 'c'), baseSha: number.toString(16).padStart(40, 'b'),
    mergedAt: timestampFromDate(new Date(Date.UTC(2026, 0, number))),
});

const BUGS = [
    { cause: merged(12, 'Add search to the sidebar'), fix: merged(19, 'Fix search missing archived chats'), confidence: 1 },
    { cause: merged(9, 'Retry failed uploads'), fix: merged(15, 'Fix uploads sent twice'), confidence: 0.8 },
    { cause: merged(4, 'Cache the repo list'), fix: merged(7, 'Fix stale repo names'), confidence: 0.65 },
].map(bug => create(PastBugSchema, bug));
const CLEAN = [merged(11, 'Show the branch in the title'), merged(8, 'Remember the last tab'), merged(3, 'Add keyboard shortcuts')];

const wantRepo = (repoId: string) => {
    if (!repoId) {throw new ConnectError('repo_id is required', Code.InvalidArgument);}
};

export function createMockReviewTestingService(): ServiceImpl<typeof ReviewTestingService> {
    const stored = new Map<string, ReviewTestCases>();
    return {
        listPastBugs: req => {
            wantRepo(req.repoId);
            const from = Number(req.pageToken || 0);
            const to = Math.min(BUGS.length, from + (req.pageSize || 20));
            return {
                bugs: BUGS.slice(from, to), nextPageToken: to < BUGS.length ? String(to) : '',
                checkedFixes: to, totalFixes: BUGS.length,
            };
        },
        getReviewTestCases: req => {
            wantRepo(req.repoId);
            return { cases: stored.get(req.repoId) ?? create(ReviewTestCasesSchema) };
        },
        setReviewTestCases: req => {
            wantRepo(req.repoId);
            const bugs = [...new Set(req.fixCommitShas)].map(sha => {
                const bug = BUGS.find(one => one.fix!.commitSha === sha);
                if (!bug) {throw new ConnectError(`${sha} fixes no known bug`, Code.InvalidArgument);}
                return bug;
            });
            const cases = create(ReviewTestCasesSchema, { bugs, clean: CLEAN.slice(0, bugs.length) });
            stored.set(req.repoId, cases);
            return { cases };
        },
    };
}
