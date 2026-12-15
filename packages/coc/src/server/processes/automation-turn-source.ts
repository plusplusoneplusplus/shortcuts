import type { PrAutoFixSource, TurnSource } from '@plusplusoneplusplus/forge';

/** A well-formed PR auto-fix marker, or undefined. Unknown fields are dropped. */
export function readPrAutoFixSource(value: unknown): PrAutoFixSource | undefined {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return;
    const raw = value as Record<string, unknown>;
    if (raw.kind !== 'ci' && raw.kind !== 'conflict') return;
    if (typeof raw.prNumber !== 'string' || !raw.prNumber.trim()) return;
    const prUrl = typeof raw.prUrl === 'string' && /^https?:\/\//i.test(raw.prUrl) ? raw.prUrl : undefined;
    const failingChecks = raw.kind === 'ci' && typeof raw.failingChecks === 'number'
        && Number.isInteger(raw.failingChecks) && raw.failingChecks >= 0 ? raw.failingChecks : undefined;
    return {
        kind: raw.kind,
        prNumber: raw.prNumber.trim(),
        ...(prUrl ? { prUrl } : {}),
        ...(failingChecks !== undefined ? { failingChecks } : {}),
    };
}

/** Project only trusted automation attribution from queued or buffered context. */
export function readAutomationTurnSource(context?: Record<string, unknown>): TurnSource | undefined {
    if (context?.source !== 'cron' && context?.source !== 'wakeup' && context?.source !== 'trigger') return;
    const prAutoFix = context.source === 'trigger' ? readPrAutoFixSource(context.prAutoFix) : undefined;
    return {
        source: context.source,
        ...(typeof context.cronId === 'string' ? { cronId: context.cronId } : {}),
        ...(typeof context.wakeupId === 'string' ? { wakeupId: context.wakeupId } : {}),
        ...(typeof context.triggerId === 'string' ? { triggerId: context.triggerId } : {}),
        ...(typeof context.deliveryId === 'string' ? { deliveryId: context.deliveryId } : {}),
        ...(prAutoFix ? { prAutoFix } : {}),
    };
}
