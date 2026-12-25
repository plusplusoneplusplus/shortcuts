/** Rules for `REVIEW.md` that a reviewer learns from the bugs it missed, and whether they help. */

import { useState } from 'react';
import { ReviewTestState, TestReviewState, type ReviewRuleTest, type ReviewTest } from '@plusplusoneplusplus/coc-api';
import { Button } from '../../ui';
import { nameOf, ScoreTable } from './ReviewTestResults';
import { tr } from '../../../i18n';

/** The server learns from at most this many missed pull requests. */
const MAX_LEARNED = 10;

/** The reviewers that missed enough to learn from some and be tested on the rest, the best first, with what that takes. */
function learners(test: ReviewTest) {
    const fixes = new Map<string, number>();
    for (const bug of test.cases?.bugs ?? []) { fixes.set(bug.cause!.commitSha, (fixes.get(bug.cause!.commitSha) ?? 0) + 1); }
    return test.scores.map((score, at) => {
        const done = test.reviews.filter(review => review.reviewer === at && review.state === TestReviewState.DONE);
        const missed = done.filter(review => review.caughtFixShas.length < (fixes.get(review.commitSha) ?? 0)).length;
        const learned = Math.min(MAX_LEARNED, Math.floor(missed / 2));
        // One more to write the rules.
        return { at, score, missed, reviews: done.length - learned + 1 };
    }).filter(one => one.missed >= 2).sort((a, b) => b.score.caughtBugs - a.score.caughtBugs);
}

export interface ReviewRulesProps {
    test: ReviewTest;
    ruleTest?: ReviewRuleTest;
    busy: 'rules' | 'pull-request' | 'other' | null;
    onStart: (reviewer: number) => void;
    onStop: () => void;
    onOpenPullRequest: (rules: string[]) => void;
}

export function ReviewRules({ test, ruleTest, busy, onStart, onStop, onOpenPullRequest }: ReviewRulesProps) {
    const choices = learners(test);
    const [picked, setPicked] = useState<number | null>(null);
    const chosen = choices.find(one => one.at === picked) ?? choices[0];
    if (!chosen && !ruleTest) { return null; }

    const running = ruleTest?.state === ReviewTestState.RUNNING;
    // A stopped one goes on with its own reviewer.
    const stoppedAt = ruleTest?.state === ReviewTestState.STOPPED
        ? test.scores.findIndex(score => nameOf(score.reviewer) === nameOf(ruleTest.before!.reviewer)) : -1;
    return (
        <section className="overflow-hidden rounded-lg border border-gray-200 bg-white dark:border-gray-700 dark:bg-gray-900" aria-label={tr('reviewTesting.rules')} data-testid="review-testing-rules">
            <div className="flex flex-wrap items-center gap-2 px-4 py-2">
                <h3 className="m-0 text-sm font-semibold">{tr('reviewTesting.rules')}</h3>
                <span className="min-w-0 flex-1 text-xs text-gray-500" role="status">
                    {ruleTest && ruleTest.state !== ReviewTestState.DONE ? (ruleTest.rules.length === 0 && running ? tr('reviewTesting.writingRules')
                        : tr('reviewTesting.progress', { done: ruleTest.doneReviews, count: ruleTest.totalReviews }))
                        : !running && chosen && tr('reviewTesting.cost', { count: chosen.reviews })}
                </span>
                {running && <Button variant="secondary" size="sm" disabled={busy !== null} onClick={onStop}>{tr('reviewTesting.stop')}</Button>}
                {stoppedAt >= 0 && <Button variant="secondary" size="sm" loading={busy === 'rules'} disabled={busy !== null} onClick={() => onStart(stoppedAt)}>{tr('reviewTesting.continue')}</Button>}
                {!running && stoppedAt < 0 && chosen && (
                    <>
                        {choices.length > 1 && (
                            <select
                                className="rounded-md border border-gray-300 bg-white px-1.5 py-0.5 text-xs dark:border-gray-600 dark:bg-gray-800"
                                aria-label={tr('reviewTesting.reviewer')}
                                value={chosen.at}
                                onChange={event => setPicked(Number(event.target.value))}
                            >
                                {choices.map(({ at, score }) => <option key={at} value={at}>{nameOf(score.reviewer)}</option>)}
                            </select>
                        )}
                        <Button variant={ruleTest ? 'secondary' : 'primary'} size="sm" loading={busy === 'rules'} disabled={busy !== null} onClick={() => onStart(chosen.at)} data-testid="review-testing-suggest">
                            {ruleTest ? tr('reviewTesting.suggestAgain') : tr('reviewTesting.suggestRules')}
                        </Button>
                    </>
                )}
            </div>
            {!ruleTest && <p className="m-0 border-t border-gray-200 px-4 py-3 text-gray-500 dark:border-gray-700">{tr('reviewTesting.rulesIntro')}</p>}
            {ruleTest?.error && (
                <p role="alert" className="m-0 break-words border-t border-gray-200 px-4 py-2 text-red-600 dark:border-gray-700 dark:text-red-400">{ruleTest.error}</p>
            )}
            {ruleTest && ruleTest.rules.length > 0 && (
                <RuleTestResult
                    // New rules start with fresh ticks.
                    key={ruleTest.rules.join('\n')}
                    ruleTest={ruleTest}
                    busy={busy}
                    onOpenPullRequest={onOpenPullRequest}
                />
            )}
        </section>
    );
}

function verdict({ before, after }: ReviewRuleTest): string {
    if (after!.isClearlyBest) { return tr('reviewTesting.rulesHelp'); }
    if (before!.isClearlyBest) { return tr('reviewTesting.rulesHurt'); }
    return tr('reviewTesting.rulesUnclear');
}

function RuleTestResult({ ruleTest, busy, onOpenPullRequest }: { ruleTest: ReviewRuleTest } & Pick<ReviewRulesProps, 'busy' | 'onOpenPullRequest'>) {
    const [rules, setRules] = useState(() => ruleTest.rules.map(text => ({ text, isPicked: true })));
    const change = (at: number, to: Partial<(typeof rules)[number]>) => setRules(before => before.map((rule, one) => (one === at ? { ...rule, ...to } : rule)));
    const wanted = rules.filter(rule => rule.isPicked && rule.text.trim()).map(rule => rule.text);
    const isDone = ruleTest.state === ReviewTestState.DONE;
    return (
        <>
            <ul className="m-0 list-none divide-y divide-gray-200 border-t border-gray-200 p-0 dark:divide-gray-700 dark:border-gray-700">
                {rules.map((rule, at) => (
                    <li key={at} className="flex items-start gap-3 px-4 py-2" data-testid="review-testing-rule">
                        <input type="checkbox" className="mt-1.5" checked={rule.isPicked} onChange={() => change(at, { isPicked: !rule.isPicked })} aria-label={rule.text} />
                        <textarea
                            className="min-w-0 flex-1 resize-none rounded border border-transparent bg-transparent px-1 py-0.5 [field-sizing:content] hover:border-gray-300 focus:border-blue-500 focus:outline-none dark:hover:border-gray-600"
                            rows={2}
                            value={rule.text}
                            aria-label={tr('reviewTesting.editRule')}
                            onChange={event => change(at, { text: event.target.value })}
                        />
                    </li>
                ))}
            </ul>
            <div className="border-t border-gray-200 dark:border-gray-700">
                <ScoreTable rows={[
                    { name: tr('reviewTesting.withoutRules'), score: ruleTest.before! },
                    { name: tr('reviewTesting.withRules'), score: ruleTest.after! },
                ]} />
            </div>
            {isDone && (
                <div className="flex flex-wrap items-center gap-2 border-t border-gray-200 px-4 py-2 dark:border-gray-700">
                    <span className="min-w-0 flex-1 text-gray-600 dark:text-gray-300" data-testid="review-testing-rules-verdict">{verdict(ruleTest)}</span>
                    {ruleTest.pullRequestUrl
                        ? <a className="font-semibold text-[#5b4bdb] hover:underline dark:text-[#9d92f5]" href={ruleTest.pullRequestUrl} target="_blank" rel="noreferrer">{tr('reviewTesting.viewPullRequest')}</a>
                        : (
                            <Button size="sm" loading={busy === 'pull-request'} disabled={busy !== null || !wanted.length} onClick={() => onOpenPullRequest(wanted)} data-testid="review-testing-open-rules">
                                {tr('reviewTesting.addRules')}
                            </Button>
                        )}
                </div>
            )}
        </>
    );
}
