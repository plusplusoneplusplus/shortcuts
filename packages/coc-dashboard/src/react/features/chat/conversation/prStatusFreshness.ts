/**
 * prStatusFreshness — pure smart-polling logic for a chat's PR rows (AC-05).
 *
 * No React, no I/O — just the predicate that decides whether to keep
 * auto-polling, so it can be unit-tested independently of
 * {@link ./usePrChatStatusItems} (the async layer that drives the actual
 * `setInterval` + force-refresh fetches).
 *
 * The smart-polling rule (from the spec): poll ONLY while at least one PR is
 * non-terminal AND its checks are pending/running, its auto-merge is armed/queued,
 * or its reviewer approval is unresolved. Once every PR is terminal/settled the
 * predicate is false, so the hook stops polling.
 */
import type { PrCheckRow } from '../../pull-requests/pr-derived-data';
import { hasUnresolvedReviewerApproval } from '../../pull-requests/pr-utils';
import type { PrStatusCardItem } from './prStatusItem';
import { isTerminalPrStatus } from './prTerminalStatus';

/**
 * Smart-poll cadence while a PR is still settling (AC-05 [assumption ~45s]).
 * Exported so the hook and tests share one source of truth.
 */
export const PR_STATUS_POLL_INTERVAL_MS = 45_000;

/** A check that has not settled yet — its PR's state can still change. */
function isCheckInProgress(row: PrCheckRow): boolean {
    return row.status === 'pending' || row.status === 'running';
}

/** Auto-merge that is armed or queued — the PR is expected to merge soon. */
function isAutoMergePending(item: PrStatusCardItem): boolean {
    const autoMerge = item.pr?.autoMerge;
    return !!autoMerge && autoMerge.enabled && (autoMerge.state === 'armed' || autoMerge.state === 'queued');
}

/**
 * Whether a single card row is still "active": loaded (`ready`), non-terminal,
 * AND has checks pending/running, auto-merge armed/queued, or unresolved reviewer
 * approval. Terminal (merged/closed) rows and idle open rows are inactive, so they
 * do not keep the card polling.
 */
export function isPrItemActive(item: PrStatusCardItem): boolean {
    if (item.state !== 'ready' || !item.pr) return false;
    if (isTerminalPrStatus(item.pr.status)) return false;
    if (isAutoMergePending(item)) return true;
    if (item.checksState === 'ready' && (item.checks ?? []).some(isCheckInProgress)) return true;
    if (item.reviewersState === 'ready' && hasUnresolvedReviewerApproval(item.reviewers ?? [])) return true;
    return false;
}

/**
 * Smart-polling predicate (AC-05): true while ANY PR is still active (non-terminal
 * with pending/running checks or armed/queued auto-merge). Returns false when
 * every PR is terminal/settled, so the hook stops auto-polling.
 */
export function shouldPollPrStatusItems(items: readonly PrStatusCardItem[]): boolean {
    return items.some(isPrItemActive);
}
