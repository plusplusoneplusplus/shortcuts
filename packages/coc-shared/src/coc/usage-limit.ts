import type { UsageLimitRetryState } from './generated-helper-types';
export type { UsageLimitRetryState } from './generated-helper-types';
import { USAGE_LIMIT_RETRY_WAKEUP_PREFIX, USAGE_LIMIT_RETRY_METADATA_KEY } from './generated-helper-types';
export { USAGE_LIMIT_RETRY_WAKEUP_PREFIX, USAGE_LIMIT_RETRY_METADATA_KEY } from './generated-helper-types';
/**
 * Usage-limit failures: recognising them and reading when they reset.
 *
 * Shared by the server (auto-retry after the limit resets) and the dashboard
 * (highlighting "Restart with another provider"), so both agree on what a
 * usage-limit failure is. A missed pattern only means no auto-retry and no
 * highlight; nothing is ever blocked on it.
 */

import type { ProviderQuotaResult } from './contracts/admin';

export type UsageLimitResetSource = 'error' | 'quota' | 'backoff';

/** The pending retry recorded on a chat's metadata, if any. */
export function readUsageLimitRetryState(metadata: Record<string, unknown> | undefined | null): UsageLimitRetryState | undefined {
    const raw = metadata?.[USAGE_LIMIT_RETRY_METADATA_KEY];
    if (!raw || typeof raw !== 'object') return undefined;
    const state = raw as Partial<UsageLimitRetryState>;
    return typeof state.wakeupId === 'string' && typeof state.firesAt === 'string' ? state as UsageLimitRetryState : undefined;
}

/**
 * When CoC retries a chat that stopped on a usage limit (ISO), or `undefined`
 * when the chat is not waiting for one. A chat waits only while its last run
 * failed, a retry is planned, and the provider named an end to the limit; a
 * cancelled retry or a limit with no known end needs the user. Every list and
 * listing derives its "Waiting" status from this one rule.
 */
export function usageLimitWaitAt(
    status: string | undefined,
    retry: { firesAt?: unknown; resetsAt?: unknown } | undefined | null,
): string | undefined {
    if (status !== 'failed' || typeof retry?.firesAt !== 'string' || !retry.resetsAt) return undefined;
    return Number.isFinite(Date.parse(retry.firesAt)) ? retry.firesAt : undefined;
}

/** Retry clock in the viewer's time zone, including the day unless it is today. */
export function formatUsageLimitRetryTime(firesAt: number, now: number): string {
    const date = new Date(firesAt);
    return new Date(now).toDateString() === date.toDateString()
        ? date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
        : date.toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

/** The words before the time in the server's limit messages (Rust: `limit_notice` and `rate_limit_message`). */
const LIMIT_TIME = /(usage limit and retries at |request limit for this account is used up until )(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ)/g;

/** A server's limit message with its UTC time shown in the viewer's time zone. */
export function localLimitTimes(text: string, now: number = Date.now()): string {
    return text.replace(LIMIT_TIME, (_, before: string, at: string) => before + formatUsageLimitRetryTime(Date.parse(at), now));
}

const USAGE_LIMIT_PATTERNS: readonly RegExp[] = [
    // Codex: "You've hit your usage limit. Upgrade to Pro … or try again in 2 days."
    /hit your usage limit/i,
    /usage[_ ]limit[_ ]reached/i,
    // Claude: "Claude AI usage limit reached", "5-hour limit reached", "You've hit your limit".
    /usage limit reached/i,
    /\b\d+-hour limit reached/i,
    /\bweekly limit reached/i,
    /you've hit your limit/i,
    /credit balance is too low/i,
    // Copilot: premium request allowance / quota exhaustion.
    /premium request(s)? (allowance|limit|quota)/i,
    /quota (exceeded|exhausted)/i,
    /exceeded your (current )?quota/i,
    /insufficient[_ ]quota/i,
    // Generic rate limiting.
    /rate[_ ]limit(ed|[_ ]exceeded|[_ ]error)?/i,
    /too many requests/i,
];

/** True when a failed turn's error reads like a provider usage or rate limit. */
export function isUsageLimitError(error: string | null | undefined): boolean {
    if (!error) return false;
    return USAGE_LIMIT_PATTERNS.some(pattern => pattern.test(error));
}

const DURATION_UNITS_MS: Record<string, number> = {
    second: 1000,
    sec: 1000,
    minute: 60_000,
    min: 60_000,
    hour: 3_600_000,
    hr: 3_600_000,
    day: 86_400_000,
};

function parseDurationMs(text: string): number | undefined {
    let total = 0;
    let matched = false;
    const re = /(\d+(?:\.\d+)?)\s*(second|sec|minute|min|hour|hr|day)s?\b/gi;
    for (const m of text.matchAll(re)) {
        total += Number(m[1]) * DURATION_UNITS_MS[m[2].toLowerCase()];
        matched = true;
    }
    return matched && total > 0 ? total : undefined;
}

/**
 * Read the reset time (epoch ms) a usage-limit error states, or `undefined`
 * when it gives none. Handles relative waits ("Retry after 30 seconds",
 * "try again in 2 days 3 hours"), a trailing epoch ("…limit reached|1765000000")
 * and ISO timestamps. Wall-clock phrasings without a date or zone ("resets
 * 3pm") are ignored; the provider quota fills those in.
 */
export function parseUsageLimitResetAt(error: string | null | undefined, now: number = Date.now()): number | undefined {
    if (!error) return undefined;

    const retryAfter = /retry[- ]after:?\s*(\d{1,8})\s*(?:s|sec|secs|seconds?)?\b/i.exec(error);
    if (retryAfter) return now + Number(retryAfter[1]) * 1000;

    const epoch = /limit reached\s*\|\s*(\d{10,13})\b/i.exec(error);
    if (epoch) {
        const value = Number(epoch[1]);
        return value < 10_000_000_000 ? value * 1000 : value;
    }

    const iso = /\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))\b/.exec(error);
    if (iso) {
        const parsed = Date.parse(iso[1]);
        if (Number.isFinite(parsed)) return parsed;
    }

    // Codex: "try again at Oct 1st, 2026 9:00 AM" (local time of this machine).
    const tryAgainAt = /try again at ([A-Z][a-z]{2,8} \d{1,2})(?:st|nd|rd|th)?,? (\d{4}),? (\d{1,2}:\d{2}(?::\d{2})?\s*[AP]M)/i.exec(error);
    if (tryAgainAt) {
        const parsed = Date.parse(`${tryAgainAt[1]}, ${tryAgainAt[2]} ${tryAgainAt[3]}`);
        if (Number.isFinite(parsed)) return parsed;
    }

    const tryAgainIn =/(?:try again|retry|resets?)\s+in\s+([^.;\n]+)/i.exec(error);
    if (tryAgainIn) {
        const duration = parseDurationMs(tryAgainIn[1]);
        if (duration !== undefined) return now + duration;
    }

    return undefined;
}

/**
 * The latest future reset among a provider's exhausted quota windows, as epoch
 * ms, or `undefined` when no exhausted window states a future reset. When
 * several windows are exhausted the chat can only resume once all of them
 * reset, hence the latest one.
 */
export function getExhaustedQuotaResetAt(
    provider: ProviderQuotaResult | undefined,
    now: number = Date.now(),
): number | undefined {
    let latest: number | undefined;
    for (const quotaType of provider?.quotaTypes ?? []) {
        if (quotaType.isUnlimitedEntitlement || quotaType.usageAllowedWithExhaustedQuota) continue;
        if (quotaType.remainingPercentage === undefined || quotaType.remainingPercentage > 0) continue;
        const reset = quotaType.resetDate ? Date.parse(quotaType.resetDate) : NaN;
        if (!Number.isFinite(reset) || reset <= now) continue;
        if (latest === undefined || reset > latest) latest = reset;
    }
    return latest;
}
