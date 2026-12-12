/**
 * Session memory of the last loaded PR status row data, so reopening a chat (or
 * switching back to it) paints the composer PR banner at once from what was
 * shown last, then refreshes it silently. Only display data is kept; fetch
 * state lives in the hook. Bounded so a long session cannot grow it forever.
 */
import type { PrStatusCardItem, PrStatusCardPr } from './PrStatusCard';
import type { PrCheckRow } from '../../pull-requests/pr-derived-data';
import type { Reviewer } from '../../pull-requests/pr-utils';

export interface CachedPrStatusRow {
    pr: PrStatusCardPr;
    number: number;
    createdAt?: string | number;
    checks?: PrCheckRow[];
    reviewers?: Reviewer[];
}

const MAX_ROWS = 200;
const rows = new Map<string, CachedPrStatusRow>();

/** Cache key: the server the chat lives on, the PR's repository, and the PR. */
export function prStatusRowCacheKey(repoId: string, workspaceId: string | undefined, associationKey: string): string {
    return `${repoId}|${workspaceId ?? ''}|${associationKey}`;
}

export function readPrStatusRow(key: string): CachedPrStatusRow | undefined {
    return rows.get(key);
}

/** Merges a patch into the row. A row without detail (`pr`) is never stored. */
export function rememberPrStatusRow(key: string, patch: Partial<CachedPrStatusRow>): void {
    const previous = rows.get(key);
    const pr = patch.pr ?? previous?.pr;
    if (!pr) return;
    rows.delete(key);
    rows.set(key, { ...previous, ...patch, pr, number: patch.number ?? previous?.number ?? pr.number ?? 0 });
    while (rows.size > MAX_ROWS) {
        const oldest = rows.keys().next().value;
        if (oldest === undefined) break;
        rows.delete(oldest);
    }
}

/** Applies a cached row to a freshly seeded loading item. */
export function applyCachedPrStatusRow(item: PrStatusCardItem, cached: CachedPrStatusRow | undefined): PrStatusCardItem {
    if (!cached) return item;
    return {
        ...item,
        state: 'ready',
        pr: cached.pr,
        number: cached.pr.number ?? cached.number ?? item.number,
        createdAt: cached.createdAt,
        ...(cached.checks ? { checksState: 'ready' as const, checks: cached.checks } : {}),
        ...(cached.reviewers ? { reviewersState: 'ready' as const, reviewers: cached.reviewers } : {}),
    };
}

/** Test seam: forget every remembered row. */
export function clearPrStatusRowCache(): void {
    rows.clear();
}
