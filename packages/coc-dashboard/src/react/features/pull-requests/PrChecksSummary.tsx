/**
 * The one place that turns a CI check status into a label, an icon and summary
 * counts, for the PR detail page, the composer's PR chips and link chips.
 */
import type { PrCheckRow, CheckStatus } from './pr-derived-data';
import { tr } from '../../../i18n';

/** Human label for a check status (shared with `PrChecksTable`). */
export function checkStatusLabel(status: CheckStatus): string {
    switch (status) {
        case 'success':   return tr('pullRequests.passed');
        case 'warning':   return tr('pullRequests.needsReview');
        case 'failure':   return tr('pullRequests.failed');
        case 'cancelled': return tr('pullRequests.cancelled');
        case 'skipped':   return tr('pullRequests.skipped');
        case 'pending':   return tr('pullRequests.pending');
        case 'running':   return tr('pullRequests.running');
        case 'unknown':   return tr('common.unknown');
    }
}

/** Compact status glyph for the per-check list (colored via `checkStatusClass`). */
const CHECK_STATUS_EMOJI: Record<CheckStatus, string> = {
    success:   '✓',
    warning:   '⚠',
    failure:   '✕',
    cancelled: '⊘',
    skipped:   '–',
    pending:   '○',
    running:   '●',
    unknown:   '?',
};

export function checkStatusEmoji(status: CheckStatus): string {
    return CHECK_STATUS_EMOJI[status];
}

/** Per-status counts for the checks summary. Lossless — `total` = sum of buckets. */
export interface CheckStatusSummary {
    total: number;
    passing: number;
    failing: number;
    pending: number;
    skipped: number;
    warning: number;
    cancelled: number;
    unknown: number;
}

/** The summary bucket a check status is tallied into. */
export type CheckSummaryBucket = Exclude<keyof CheckStatusSummary, 'total'>;

/**
 * Maps one check status onto its summary bucket. `running` folds into `pending` (both "in progress"). This is the
 * single status → bucket mapping: {@link summarizeCheckRows} counts with it, and the popover's category filter
 * selects with it, so counts and filtered lists can never diverge.
 */
export function checkSummaryBucket(status: CheckStatus): CheckSummaryBucket {
    switch (status) {
        case 'success':   return 'passing';
        case 'failure':   return 'failing';
        case 'pending':
        case 'running':   return 'pending';
        case 'skipped':   return 'skipped';
        case 'warning':   return 'warning';
        case 'cancelled': return 'cancelled';
        case 'unknown':   return 'unknown';
    }
}

/**
 * Tallies check rows into the summary buckets (AC-03 — passing / failing / pending / skipped counts, plus warning /
 * cancelled / unknown so the total is lossless), via {@link checkSummaryBucket}.
 */
export function summarizeCheckRows(rows: readonly PrCheckRow[]): CheckStatusSummary {
    const summary: CheckStatusSummary = {
        total: rows.length,
        passing: 0,
        failing: 0,
        pending: 0,
        skipped: 0,
        warning: 0,
        cancelled: 0,
        unknown: 0,
    };
    for (const row of rows) {
        summary[checkSummaryBucket(row.status)] += 1;
    }
    return summary;
}
