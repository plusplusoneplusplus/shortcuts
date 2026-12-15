/**
 * A PR auto-fix repair turn: the CI-failure or merge-conflict prompt the PR
 * monitor writes into the owner chat. It is not the user's words, so the
 * transcript shows one short system row ("Auto-fix: merge conflict on #1623")
 * that opens to the full prompt.
 *
 * Recognised only by the structured `turnSource` the server stores
 * (`source: 'trigger'` with a `prAutoFix` object), never by the prompt text,
 * so a user who types the same words still gets a normal bubble.
 */

export interface PrAutoFixInfo {
    kind: 'ci' | 'conflict';
    prNumber: string;
    prUrl?: string;
    failingChecks?: number;
}

interface TurnSourceLike {
    source?: string;
    prAutoFix?: unknown;
}

/** The auto-fix marker of a trigger turn, or null for any other turn. */
export function readPrAutoFix(turnSource: TurnSourceLike | undefined): PrAutoFixInfo | null {
    if (turnSource?.source !== 'trigger') return null;
    const raw = turnSource.prAutoFix;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const fix = raw as Record<string, unknown>;
    if (fix.kind !== 'ci' && fix.kind !== 'conflict') return null;
    if (typeof fix.prNumber !== 'string' || !fix.prNumber.trim()) return null;
    const prUrl = typeof fix.prUrl === 'string' && /^https?:\/\//i.test(fix.prUrl) ? fix.prUrl : undefined;
    const failingChecks = fix.kind === 'ci' && typeof fix.failingChecks === 'number'
        && Number.isInteger(fix.failingChecks) && fix.failingChecks >= 0 ? fix.failingChecks : undefined;
    return {
        kind: fix.kind,
        prNumber: fix.prNumber.trim(),
        ...(prUrl ? { prUrl } : {}),
        ...(failingChecks !== undefined ? { failingChecks } : {}),
    };
}

/** "Auto-fix: merge conflict on", "Auto-fix: 2 failing checks on", or "Auto-fix: failing CI on" when the count is unknown. */
export function prAutoFixVerb(fix: PrAutoFixInfo): string {
    if (fix.kind === 'conflict') return 'Auto-fix: merge conflict on';
    const n = fix.failingChecks;
    if (n && n > 0) return `Auto-fix: ${n} failing ${n === 1 ? 'check' : 'checks'} on`;
    return 'Auto-fix: failing CI on';
}

/**
 * The whole row label, e.g. "Auto-fix: merge conflict on #1623". The native
 * search index holds this same text for the turn (coc-native
 * `store/search_index.rs`, `pr_auto_fix_text`); keep the two equal.
 */
export function prAutoFixLabel(fix: PrAutoFixInfo): string {
    return `${prAutoFixVerb(fix)} #${fix.prNumber}`;
}
