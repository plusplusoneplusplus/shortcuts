/**
 * Mock past bugs: every repo has the same three. A review test finishes one
 * review each time it is read. Error codes follow the real
 * server (`coc-native/rust/server/src/services/review_testing.rs`).
 */
import { clone, create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type ServiceImpl } from '@connectrpc/connect';
import {
    MergedPullRequestSchema, PastBugSchema, ReviewFindingSchema, ReviewRuleTestSchema, ReviewTestCasesSchema, ReviewTestSchema, ReviewTestState,
    ReviewerScoreSchema, TestReviewSchema, TestReviewState,
    type ReviewRuleTest, type ReviewTest, type ReviewTestCases, type ReviewTestingService,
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

/** Finishes the next review: every reviewer finds the first bug, and only the first one the others. */
function finishNext(test: ReviewTest) {
    const review = test.reviews.find(one => one.state === TestReviewState.PENDING);
    if (test.state !== ReviewTestState.RUNNING || !review) {return;}
    const bugs = test.cases!.bugs.filter(bug => bug.cause!.commitSha === review.commitSha);
    const caught = bugs.filter(bug => review.reviewer === 0 || bug === test.cases!.bugs[0]);
    review.state = TestReviewState.DONE;
    review.findings = caught.map(bug => create(ReviewFindingSchema, { path: 'src/app.ts', line: 12, isSerious: true, text: `Causes: ${bug.fix!.title}` }));
    review.caughtFixShas = caught.map(bug => bug.fix!.commitSha);
    const score = test.scores[review.reviewer];
    score.seconds = 90;
    score.bugs += bugs.length;
    score.caughtBugs += caught.length;
    score.cleanPullRequests += bugs.length ? 0 : 1;
    if (test.reviews.every(one => one.state === TestReviewState.DONE)) {test.state = ReviewTestState.DONE;}
}

/** The rules are there on the first read, and the reviews with them, which find every bug, on the next. */
function finishRules(ruleTest: ReviewRuleTest) {
    if (!ruleTest.rules.length) {
        ruleTest.rules = ['When data is cached, check what makes it old; otherwise users see names that are gone.'];
        return;
    }
    ruleTest.state = ReviewTestState.DONE;
    ruleTest.doneReviews = ruleTest.totalReviews;
    Object.assign(ruleTest.after!, { ...ruleTest.before!, caughtBugs: ruleTest.before!.bugs });
}

export function createMockReviewTestingService(): ServiceImpl<typeof ReviewTestingService> {
    const stored = new Map<string, ReviewTestCases>();
    const tests = new Map<string, ReviewTest>();
    const ruleTests = new Map<string, ReviewRuleTest>();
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
        startReviewTest: req => {
            wantRepo(req.repoId);
            if (!req.reviewers.length) {throw new ConnectError('Pick 1 to 6 reviewers', Code.InvalidArgument);}
            const cases = stored.get(req.repoId);
            if (!cases?.bugs.length) {throw new ConnectError('Pick the past bugs to test on first.', Code.FailedPrecondition);}
            if (tests.get(req.repoId)?.state === ReviewTestState.RUNNING) {throw new ConnectError('A review test of this repo is running.', Code.FailedPrecondition);}
            const commits = [...cases.bugs.map(bug => bug.cause!), ...cases.clean].map(one => one.commitSha);
            const test = create(ReviewTestSchema, {
                state: ReviewTestState.RUNNING, startedAt: timestampFromDate(new Date()), cases: clone(ReviewTestCasesSchema, cases),
                scores: req.reviewers.map(reviewer => create(ReviewerScoreSchema, { reviewer })),
                reviews: commits.flatMap(commitSha => req.reviewers.map((_, reviewer) =>
                    create(TestReviewSchema, { commitSha, reviewer, state: TestReviewState.PENDING }))),
            });
            tests.set(req.repoId, test);
            ruleTests.delete(req.repoId);
            return { test };
        },
        getReviewTest: req => {
            wantRepo(req.repoId);
            const test = tests.get(req.repoId);
            if (test) {finishNext(test);}
            const ruleTest = ruleTests.get(req.repoId);
            if (ruleTest?.state === ReviewTestState.RUNNING) {finishRules(ruleTest);}
            return { test, ruleTest };
        },
        stopReviewTest: req => {
            wantRepo(req.repoId);
            const test = tests.get(req.repoId);
            const ruleTest = ruleTests.get(req.repoId);
            for (const one of [test, ruleTest]) {
                if (one?.state === ReviewTestState.RUNNING) {one.state = ReviewTestState.STOPPED;}
            }
            return { test, ruleTest };
        },
        startReviewRuleTest: req => {
            wantRepo(req.repoId);
            const test = tests.get(req.repoId);
            const score = test?.scores[req.reviewer];
            if (!test || !score) {throw new ConnectError('Test the reviewers first.', Code.FailedPrecondition);}
            const missed = test.cases!.bugs.filter(bug => test.reviews.some(review => review.reviewer === req.reviewer
                && review.commitSha === bug.cause!.commitSha && review.state === TestReviewState.DONE && !review.caughtFixShas.length));
            if (missed.length < 2) {throw new ConnectError('Rules need at least two pull requests whose bug this reviewer missed.', Code.FailedPrecondition);}
            const learnedFrom = missed.filter((_, at) => at % 2 === 1);
            const ruleTest = create(ReviewRuleTestSchema, {
                state: ReviewTestState.RUNNING, learnedFrom, totalReviews: test.cases!.bugs.length - learnedFrom.length + test.cases!.clean.length,
                before: { ...score, $typeName: score.$typeName, bugs: score.bugs - learnedFrom.length }, after: { reviewer: score.reviewer },
            });
            ruleTests.set(req.repoId, ruleTest);
            return { ruleTest };
        },
        createReviewRulesPullRequest: req => {
            wantRepo(req.repoId);
            if (!req.rules.some(rule => rule.trim())) {throw new ConnectError('Pick 1 to 5 rules', Code.InvalidArgument);}
            const ruleTest = ruleTests.get(req.repoId);
            if (!ruleTest) {throw new ConnectError('Test rules first.', Code.FailedPrecondition);}
            ruleTest.pullRequestUrl = 'https://github.com/acme/app/pull/21';
            return { ruleTest };
        },
    };
}
