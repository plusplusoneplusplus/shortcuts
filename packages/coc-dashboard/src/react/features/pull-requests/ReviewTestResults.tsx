/** How the reviewers did in a review test, and what each said about every pull request. */

import type { ReactNode } from 'react';
import { ReviewTestState, TestReviewState, type ReviewTest, type ReviewerScore, type TestedReviewer } from '@plusplusoneplusplus/coc-api';
import { PROVIDER_LABELS } from '../../shared/providerVisuals';
import { formatDuration } from '../../utils/format';
import { Button } from '../../ui';
import { locale, tr } from '../../../i18n';

export const nameOf = (reviewer?: TestedReviewer) =>
    [PROVIDER_LABELS[reviewer!.provider as keyof typeof PROVIDER_LABELS] ?? reviewer!.provider, reviewer!.model].filter(Boolean).join(' · ');

/** One number for how many false alarms a pull request brings. */
function alarmsPer(score: ReviewerScore): string {
    return score.cleanPullRequests ? (score.falseAlarms / score.cleanPullRequests).toLocaleString(locale, { maximumFractionDigits: 1 }) : '–';
}

/** Who is best, or that nobody clearly is. */
function verdict(test: ReviewTest): string | null {
    if (test.scores.length < 2 || test.state === ReviewTestState.RUNNING) return null;
    const best = test.scores.find(score => score.isClearlyBest);
    return best ? tr('reviewTesting.best', { name: nameOf(best.reviewer) }) : tr('reviewTesting.tooClose');
}

/** One row for each way of reviewing. */
export function ScoreTable({ rows }: { rows: Array<{ name: string; score: ReviewerScore }> }) {
    const cell = 'px-4 py-2 text-right tabular-nums';
    return (
        <table className="w-full border-collapse">
            <thead className="text-xs text-gray-500">
                <tr>
                    <th className="px-4 py-2 text-left font-normal">{tr('reviewTesting.reviewer')}</th>
                    <th className={`${cell} font-normal`}>{tr('reviewTesting.caught')}</th>
                    <th className={`${cell} font-normal`} title={tr('reviewTesting.falseAlarmsHint')}>{tr('reviewTesting.falseAlarms')}</th>
                    <th className={`${cell} font-normal`}>{tr('reviewTesting.time')}</th>
                </tr>
            </thead>
            <tbody>
                {rows.map(({ name, score }) => (
                    <tr key={name} className={`border-t border-gray-200 dark:border-gray-700 ${score.isClearlyBest ? 'bg-[#5b4bdb]/10 font-semibold' : ''}`} data-testid="review-testing-score">
                        <td className="px-4 py-2">{name}</td>
                        <td className={cell}>{score.bugs ? tr('reviewTesting.ofBugs', { caught: score.caughtBugs, bugs: score.bugs }) : '–'}</td>
                        <td className={cell}>{alarmsPer(score)}</td>
                        <td className={cell}>{score.seconds ? formatDuration(score.seconds * 1000) : '–'}</td>
                    </tr>
                ))}
            </tbody>
        </table>
    );
}

export interface ReviewTestResultsProps {
    test: ReviewTest;
    /** A pull request's number that opens it. */
    link: (number: number) => ReactNode;
    busy: boolean;
    onStop: () => void;
    onContinue: () => void;
}

export function ReviewTestResults({ test, link, busy, onStop, onContinue }: ReviewTestResultsProps) {
    const done = test.reviews.filter(review => review.state === TestReviewState.DONE).length;
    const failed = test.reviews.find(review => review.state === TestReviewState.FAILED);
    const conclusion = verdict(test);
    const bugs = test.cases?.bugs ?? [];
    const reviewed = [
        ...bugs.map(bug => ({ key: bug.fix!.commitSha, change: bug.cause!, fix: bug.fix })),
        ...(test.cases?.clean ?? []).map(change => ({ key: change.commitSha, change, fix: undefined })),
    ];

    return (
        <section className="overflow-hidden rounded-lg border border-gray-200 bg-white dark:border-gray-700 dark:bg-gray-900" aria-label={tr('reviewTesting.results')} data-testid="review-testing-results">
            <ScoreTable rows={test.scores.map(score => ({ name: nameOf(score.reviewer), score }))} />
            <div className="flex flex-wrap items-center gap-2 border-t border-gray-200 px-4 py-2 dark:border-gray-700">
                <span className="min-w-0 flex-1 text-gray-600 dark:text-gray-300" role="status" data-testid="review-testing-verdict">
                    {test.state === ReviewTestState.DONE ? conclusion : tr('reviewTesting.progress', { done, count: test.reviews.length })}
                </span>
                {test.state === ReviewTestState.RUNNING && <Button variant="secondary" size="sm" disabled={busy} onClick={onStop}>{tr('reviewTesting.stop')}</Button>}
                {test.state === ReviewTestState.STOPPED && <Button variant="secondary" size="sm" disabled={busy} onClick={onContinue}>{tr('reviewTesting.continue')}</Button>}
            </div>
            {failed && (
                <p role="alert" className="m-0 break-words border-t border-gray-200 px-4 py-2 text-red-600 dark:border-gray-700 dark:text-red-400">
                    {tr('reviewTesting.failed', { name: nameOf(test.scores[failed.reviewer].reviewer), error: failed.error })}
                </p>
            )}
            {reviewed.map(({ key, change, fix }) => {
                const answers = test.reviews.filter(review => review.commitSha === change.commitSha && review.state === TestReviewState.DONE);
                if (!answers.length) return null;
                const caughtBy = answers.filter(review => fix && review.caughtFixShas.includes(fix.commitSha)).map(review => nameOf(test.scores[review.reviewer].reviewer));
                return (
                    <details key={key} className="border-t border-gray-200 px-4 py-2 dark:border-gray-700" data-testid="review-testing-change">
                        <summary className="cursor-pointer break-words">
                            {link(change.number)} {change.title}
                            <span className="block pl-4 text-xs text-gray-500 dark:text-gray-400">
                                {!fix ? tr('reviewTesting.noKnownBug')
                                    : caughtBy.length ? tr('reviewTesting.caughtBy', { names: caughtBy.join(', '), fix: fix.title })
                                        : tr('reviewTesting.missed', { fix: fix.title })}
                            </span>
                        </summary>
                        {answers.map(review => (
                            <div key={review.reviewer} className="mt-2 pl-4">
                                <div className="text-xs font-semibold">{nameOf(test.scores[review.reviewer].reviewer)}</div>
                                {review.findings.length === 0 && <div className="text-gray-500">{tr('reviewTesting.noFindings')}</div>}
                                <ul className="m-0 list-disc pl-4">
                                    {review.findings.map((finding, at) => (
                                        <li key={at} className="break-words">
                                            <code className="text-xs">{finding.path}{finding.line ? `:${finding.line}` : ''}</code> {finding.text}
                                        </li>
                                    ))}
                                </ul>
                            </div>
                        ))}
                    </details>
                );
            })}
        </section>
    );
}
