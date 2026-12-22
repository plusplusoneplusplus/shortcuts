/**
 * autoPullStatusView — presentation helpers for the server-owned auto-pull schedule.
 *
 * The server owns the auto-pull timer, so the client never computes *when* the next pull happens; it only renders the
 * `{ nextRunAt, lastRunAt, outcome }` the read API reports. These helpers are kept free of React so the wording and
 * the rounding rules can be unit-tested directly.
 */

import { timestampDate, type Timestamp } from '@bufbuild/protobuf/wkt';
import type { AutoPullStatus } from '@plusplusoneplusplus/coc-api';
import type { GitAutoPullOutcome } from '@plusplusoneplusplus/coc-shared/coc';
import { locale } from '../../../i18n';
import { tr } from '../../../i18n';

/** The fields of GitService's `AutoPullStatus` these helpers read. */
export type AutoPullStatusView = Partial<Pick<AutoPullStatus, 'enabled' | 'outcome' | 'message' | 'lastRunAt' | 'nextRunAt'>>;

/** Human wording per terminal outcome, matching the server's AUTO_PULL_MESSAGES intent. */
const OUTCOME_LABELS: Record<GitAutoPullOutcome, string> = {
    'success': 'pulled',
    'failed': 'failed',
    'failed-conflict': tr('git.rolledBackWouldConflict'),
    'skipped-dirty': tr('git.skippedUncommittedChanges'),
    'skipped-precheck-error': tr('git.skippedCouldNotCheckTheWorking'),
    'skipped-in-flight': tr('git.skippedAPullWasAlreadyRunning'),
    'skipped-in-progress': tr('git.skippedRebaseMergeOrCherryPick'),
};

/**
 * Short label for a scheduled instant, e.g. `in 4m` / `in 2h` / `due`. Returns undefined when nothing is scheduled,
 * so callers can omit the row rather than render a placeholder.
 */
export function formatTimeUntil(nextRunAt: Timestamp | undefined, nowMs: number): string | undefined {
    if (!nextRunAt) return undefined;
    const dueMs = timestampDate(nextRunAt).getTime();
    const remainingMs = dueMs - nowMs;
    // A tick that is due (or overdue) reads as "due" rather than a negative count:
    // the server may be mid-pull, and a countdown running backwards is noise.
    if (remainingMs <= 0) return 'due';
    const minutes = Math.ceil(remainingMs / 60_000);
    if (minutes < 60) return tr('git.inMinutesM', { minutes });
    const hours = Math.ceil(minutes / 60);
    if (hours < 24) return tr('git.inHoursH', { hours });
    return tr('git.inHoursD', { hours: Math.ceil(hours / 24) });
}

/**
 * One-line description of the last run, e.g. `skipped — uncommitted changes`. Undefined when the repo has never run.
 */
export function describeLastRun(status: AutoPullStatusView | undefined): string | undefined {
    if (!status?.outcome) return undefined;
    return OUTCOME_LABELS[status.outcome as GitAutoPullOutcome] ?? status.outcome;
}

/** Full detail for the title attribute: the outcome plus the server's message. */
export function describeLastRunDetail(status: AutoPullStatusView | undefined): string | undefined {
    const label = describeLastRun(status);
    if (!label) return undefined;
    const when = status?.lastRunAt ? timestampDate(status.lastRunAt).toLocaleString(locale) : undefined;
    return [when, label, status?.message].filter(Boolean).join(' — ');
}
