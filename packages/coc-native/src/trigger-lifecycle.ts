/**
 * coc's trigger lifecycle decisions, run natively
 * (`rust/core/src/triggers/lifecycle.rs` and `create.rs`): which triggers
 * are watched, the tick gates and route, PR writer admission across a PR's
 * monitors, the repair receipt's delivery states, completion and
 * stale-request release, terminal stops, sibling rechecks after a merge,
 * the PR watch status changes, the action executor's route, and creating a
 * PR watch (validation, defaults, reuse of the chat's monitor). Was the
 * decision half of coc's `server/triggers/` `trigger-manager`,
 * `trigger-ops`, `create-trigger-service`, `trigger-types` and
 * `queue-action-executor`.
 *
 * Triggers cross as JSON. A state change comes back as an ordered patch
 * that is assigned, in order, onto the caller's own object (the functions
 * below mutate it like the old code did), so the persisted key order stays
 * the same. Timers, store writes, events and provider calls stay in coc.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import { type NativeDatabase, nativeDatabaseHandle, withSqliteError } from './sqlite';

/** The slice of the addon this capability needs. */
export interface NativeTriggerLifecycleAddon {
    triggerIsExpired: typeof Bindings.triggerIsExpired;
    triggerIsWatched: typeof Bindings.triggerIsWatched;
    triggerHasPendingRepair: typeof Bindings.triggerHasPendingRepair;
    triggerPollInterval: typeof Bindings.triggerPollInterval;
    triggerTickGate: typeof Bindings.triggerTickGate;
    triggerEvaluatedGate: typeof Bindings.triggerEvaluatedGate;
    triggerTickRoute: typeof Bindings.triggerTickRoute;
    triggerNewRepairDelivery: typeof Bindings.triggerNewRepairDelivery;
    triggerClaimWriter: typeof Bindings.triggerClaimWriter;
    triggerBeginDelivery: typeof Bindings.triggerBeginDelivery;
    triggerDeliveryAdmitted: typeof Bindings.triggerDeliveryAdmitted;
    triggerDeliveryFailed: typeof Bindings.triggerDeliveryFailed;
    triggerCompleteAction: typeof Bindings.triggerCompleteAction;
    triggerStaleRepairCheck: typeof Bindings.triggerStaleRepairCheck;
    triggerReleaseStaleRepair: typeof Bindings.triggerReleaseStaleRepair;
    triggerTerminate: typeof Bindings.triggerTerminate;
    triggerSettledRechecks: typeof Bindings.triggerSettledRechecks;
    triggerReceiptId: typeof Bindings.triggerReceiptId;
    triggerSetStatus: typeof Bindings.triggerSetStatus;
    triggerRemove: typeof Bindings.triggerRemove;
    triggerActionRoute: typeof Bindings.triggerActionRoute;
    validateCreateTriggerBodyJson: typeof Bindings.validateCreateTriggerBodyJson;
    buildTriggerFromCreateRequestJson: typeof Bindings.buildTriggerFromCreateRequestJson;
    planTriggerMonitorReuse: typeof Bindings.planTriggerMonitorReuse;
    NativePrAutoRepairLedgerHandle: typeof Bindings.NativePrAutoRepairLedgerHandle;
}

const REQUIRED: readonly (keyof NativeTriggerLifecycleAddon)[] = [
    'triggerIsExpired', 'triggerIsWatched', 'triggerHasPendingRepair', 'triggerPollInterval', 'triggerTickGate', 'triggerEvaluatedGate',
    'triggerTickRoute', 'triggerNewRepairDelivery', 'triggerClaimWriter', 'triggerBeginDelivery',
    'triggerDeliveryAdmitted', 'triggerDeliveryFailed', 'triggerCompleteAction', 'triggerStaleRepairCheck',
    'triggerReleaseStaleRepair', 'triggerTerminate', 'triggerSettledRechecks', 'triggerReceiptId',
    'triggerSetStatus', 'triggerRemove', 'triggerActionRoute', 'validateCreateTriggerBodyJson',
    'buildTriggerFromCreateRequestJson', 'planTriggerMonitorReuse', 'NativePrAutoRepairLedgerHandle',
];

function isLifecycleAddon(addon: unknown): addon is NativeTriggerLifecycleAddon {
    const candidate = addon as Record<string, unknown> | null;
    return !!candidate && REQUIRED.every(name => typeof candidate[name] === 'function');
}

let cached: NativeTriggerLifecycleAddon | undefined;

/** Required trigger lifecycle capability; a missing or stale addon is a hard error. */
export function loadNativeTriggerLifecycle(): NativeTriggerLifecycleAddon {
    if (cached) return cached;
    const addon = loadNativeAddon();
    if (isLifecycleAddon(addon)) return (cached = addon);
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the trigger lifecycle capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

const native = (): NativeTriggerLifecycleAddon => loadNativeTriggerLifecycle();

// ============================================================================
// Constants (the Rust module's; trigger creation and the evaluator enforce them)
// ============================================================================

/** Default TTL for triggers (3 days), mirroring crons. */
export const DEFAULT_TRIGGER_TTL_MS = 3 * 24 * 60 * 60 * 1000;
/** Default CI-failure poll cadence (~60s). */
export const DEFAULT_CI_POLL_INTERVAL_MS = 60_000;
/** Minimum allowed poll cadence (10s), mirroring the cron minimum. */
export const MIN_POLL_INTERVAL_MS = 10_000;
/** Max active triggers per server (enforced on insert by the trigger store). */
export const MAX_ACTIVE_TRIGGERS = 50;
/** Max auto-fix attempts fired per PR head SHA before the monitor stops and tells the human. */
export const MAX_CI_FIX_ATTEMPTS = 10;
/** Longest a CI repair waits for the head's other checks after the first new failure. */
export const CI_FAILURE_SETTLE_MAX_WAIT_MS = 20 * 60_000;
/** Workflow runs re-run for CI infrastructure failures per head SHA (one each). */
export const MAX_INFRA_RERUNS_PER_HEAD = 2;
/** Conflict repairs per PR/head/base. */
export const MAX_CONFLICT_FIX_ATTEMPTS = 10;
/** Conflict repairs across a PR's monitors; bounds repair/push chains. */
export const MAX_CONFLICT_FIX_TOTAL = 10;
/** After a monitored PR merges, its origin's other monitored PRs are re-checked this soon. */
export const BASE_MOVED_RECHECK_MS = 15_000;

// ============================================================================
// Patches
// ============================================================================

/** One ordered assignment; `value` is JSON text, absent for `undefined`. */
export type TriggerPatchOp = Bindings.NativeTriggerPatchOp;

/** Assign each value onto `target` in order (keeps existing keys' slots, like the old assignments). */
export function applyTriggerPatch(target: object, patch: readonly TriggerPatchOp[] | null | undefined): void {
    for (const op of patch ?? []) {
        let owner = target as Record<string, unknown>;
        for (const key of op.path.slice(0, -1)) owner = owner[key] as Record<string, unknown>;
        owner[op.path[op.path.length - 1]] = op.value == null ? undefined : JSON.parse(op.value);
    }
}

const json = (value: unknown): string => JSON.stringify(value);

/** Native errors that stand for JavaScript's `RangeError` on an invalid date. */
function rethrowDate<T>(run: () => T): T {
    try {
        return run();
    } catch (error) {
        if (error instanceof Error && error.message === 'Invalid time value') throw new RangeError(error.message);
        throw error;
    }
}

// ============================================================================
// Watching and ticks
// ============================================================================

/** Whether a trigger's TTL has elapsed; never-expiring triggers never do. */
export function isTriggerExpired(trigger: { expiresAt: string | null }, nowMs: number): boolean {
    return native().triggerIsExpired(trigger.expiresAt, nowMs);
}

/** Whether the manager keeps a timer for the trigger (an unbound CI monitor that is active or owes a repair delivery). */
export function isTriggerWatched(trigger: object): boolean {
    return native().triggerIsWatched(json(trigger));
}

/** Whether the trigger keeps polling: active, or paused with a repair receipt still to deliver. */
export function triggerKeepsPolling(trigger: { status: string }): boolean {
    return trigger.status === 'active' || native().triggerHasPendingRepair(json(trigger));
}

/** The trigger's poll cadence in ms. */
export function triggerPollIntervalMs(trigger: object): number {
    return native().triggerPollInterval(json(trigger)) ?? (undefined as unknown as number);
}

/** Before evaluating a tick: `expire` means the TTL elapsed. */
export function triggerTickGate(trigger: object, manualCi: boolean, nowMs: number): 'skip' | 'expire' | 'evaluate' {
    return native().triggerTickGate(json(trigger), manualCi, nowMs) as 'skip' | 'expire' | 'evaluate';
}

/** After evaluating, against the re-read trigger: `stale` when it was edited meanwhile. */
export function triggerEvaluatedGate(current: object | null, revision: number, manualCi: boolean): 'skip' | 'stale' | 'continue' {
    return native().triggerEvaluatedGate(current ? json(current) : undefined, revision, manualCi) as 'skip' | 'stale' | 'continue';
}

export interface TriggerTickRoute {
    route: 'deliverPending' | 'releaseStale' | 'wait' | 'fire' | 'suppress' | 'observe';
    deliveryId?: string;
    reason?: string;
    /** Thrown by a manual repair. */
    error?: string;
}

/** What a tick does with the evaluator's outcome (`seenHead` is the outcome event's `attemptSha`). */
export function triggerTickRoute(current: object, fire: boolean, seenHead: string | undefined, manualCi: boolean): TriggerTickRoute {
    const route = native().triggerTickRoute(json(current), fire, seenHead, manualCi);
    return {
        route: route.route as TriggerTickRoute['route'],
        ...(route.deliveryId != null ? { deliveryId: route.deliveryId } : {}),
        ...(route.reason != null ? { reason: route.reason } : {}),
        ...(route.error != null ? { error: route.error } : {}),
    };
}

/** A fresh durable repair receipt (`{ id, prompt, state: 'pending', attempts: 0, prAutoFix?, headSha? }`). */
export function newTriggerRepairDelivery<R>(prompt: string, prAutoFix: object | undefined, attemptSha: string | undefined): R {
    return JSON.parse(native().triggerNewRepairDelivery(prompt, prAutoFix ? json(prAutoFix) : undefined, attemptSha)) as R;
}

/**
 * Writer admission inside the store transaction: one repair writer per PR
 * across monitors, and the conflict repair budget. Undefined when claimed,
 * else the blocker shown as the monitor's repair status.
 */
export function claimTriggerWriter(args: {
    id: string;
    latest: object | null;
    expected: { status: string; revision: number; lastTickAt: string | null };
    event: object;
    repairKind?: string;
    all: readonly object[];
}): string | undefined {
    return native().triggerClaimWriter(
        args.id,
        args.latest ? json(args.latest) : undefined,
        { status: args.expected.status, revision: args.expected.revision, lastTickAt: args.expected.lastTickAt ?? undefined },
        json(args.event),
        args.repairKind,
        args.all.map(json),
    ) ?? undefined;
}

// ============================================================================
// Repair delivery, completion, stale requests
// ============================================================================

/** Before one delivery attempt; applies `exhausted` (blocked) or `attempt` (counted) to `trigger`. */
export function beginTriggerDelivery(trigger: object, nowMs: number): 'skip' | 'exhausted' | 'attempt' {
    const start = native().triggerBeginDelivery(json(trigger), nowMs);
    applyTriggerPatch(trigger, start.patch);
    return start.kind as 'skip' | 'exhausted' | 'attempt';
}

/** The re-read trigger's receipt was admitted: applies it; `disarm` when its paused watch ends. */
export function admitTriggerDelivery(current: object, receiptId: string): { disarm: boolean } | undefined {
    const admitted = native().triggerDeliveryAdmitted(json(current), receiptId);
    if (!admitted) return undefined;
    applyTriggerPatch(current, admitted.patch);
    return { disarm: admitted.disarm };
}

/** Delivering the re-read trigger's receipt failed: applies the backoff or block; true when it applied. */
export function failTriggerDelivery(current: object, receiptId: string, attempts: number, nowMs: number): boolean {
    const patch = native().triggerDeliveryFailed(json(current), receiptId, attempts, nowMs);
    applyTriggerPatch(current, patch);
    return !!patch;
}

/** An in-flight action finished: applies the release; false when nothing changes. */
export function completeTriggerAction(trigger: object, success: boolean, deliveryId?: string): boolean {
    const patch = native().triggerCompleteAction(json(trigger), success, deliveryId);
    applyTriggerPatch(trigger, patch);
    return !!patch;
}

/** Why a waiting repair request no longer applies; `readPr` asks for the PR's state and head first. */
export function triggerStaleRepairCheck(
    trigger: object | null,
    deliveryId: string,
    canRead: boolean,
    pr?: { prStatus: string; headSha?: string },
): { kind: 'current' | 'stale' | 'readPr'; reason?: string } {
    const check = native().triggerStaleRepairCheck(trigger ? json(trigger) : undefined, deliveryId, canRead,
        pr ? { prStatus: pr.prStatus, headSha: pr.headSha } : undefined);
    return { kind: check.kind as 'current' | 'stale' | 'readPr', ...(check.reason != null ? { reason: check.reason } : {}) };
}

/** Drop an outdated request that never ran: applies the release; false when the receipt is not this one. */
export function releaseStaleTriggerRepair(trigger: object, deliveryId: string, reason: string): boolean {
    const patch = native().triggerReleaseStaleRepair(json(trigger), deliveryId, reason);
    applyTriggerPatch(trigger, patch);
    return !!patch;
}

/** Terminal stop: applies it and returns the change event type. */
export function terminateTrigger(
    trigger: object,
    status: 'disarmed' | 'expired',
    reason: string,
    outcome?: string,
): 'trigger-expired' | 'trigger-disarmed' {
    const stop = native().triggerTerminate(json(trigger), status, reason, outcome);
    applyTriggerPatch(trigger, stop.patch);
    return stop.emit as 'trigger-expired' | 'trigger-disarmed';
}

/** After a monitored PR merged: the active monitors of its origin to re-check soon, in `all`'s order. */
export function triggerSettledRechecks(trigger: object, merged: boolean, all: readonly object[], nowMs: number): { id: string; nextTickAt: string }[] {
    return native().triggerSettledRechecks(json(trigger), merged, all.map(json), nowMs)
        .map(recheck => ({ id: recheck.id, nextTickAt: recheck.nextTickAt }));
}

/** The once-per-key receipt id of an owner note (`pr-repair-notice`) or heads-up (`pr-conflict-steer`). */
export function triggerReceiptId(prefix: 'pr-repair-notice' | 'pr-conflict-steer', triggerId: string, key: string): string {
    return native().triggerReceiptId(prefix, triggerId, key);
}

// ============================================================================
// PR watch operations and the action executor
// ============================================================================

/**
 * Pause, resume or stop a watch: applies the change and says whether to
 * arm or disarm its timer, which event to emit, and the message for a
 * watch that expired instead of resuming.
 */
export function changeTriggerStatus(
    trigger: object,
    target: 'active' | 'paused' | 'disarmed',
    nowMs: number,
): { arm: boolean; emit: 'trigger-updated' | 'trigger-expired' | 'trigger-paused' | 'trigger-disarmed'; error?: string } {
    const change = rethrowDate(() => native().triggerSetStatus(json(trigger), target, nowMs));
    applyTriggerPatch(trigger, change.patch);
    return {
        arm: change.arm,
        emit: change.emit as 'trigger-updated' | 'trigger-expired' | 'trigger-paused' | 'trigger-disarmed',
        ...(change.error != null ? { error: change.error } : {}),
    };
}

/** Delete a watch: applies the stop; `keep` when a fix in flight keeps its row until it lands. */
export function removeTrigger(trigger: object): { keep: boolean } {
    const removal = native().triggerRemove(json(trigger));
    applyTriggerPatch(trigger, removal.patch);
    return { keep: removal.keep };
}

/** How the action executor delivers: verify the PR owner first, then throw `error`, or admit durably. */
export function triggerActionRoute(trigger: object, hasDurableAdmission: boolean): { ownerCheck: boolean; error?: string; durable: boolean } {
    const route = native().triggerActionRoute(json(trigger), hasDurableAdmission);
    return { ownerCheck: route.ownerCheck, ...(route.error != null ? { error: route.error } : {}), durable: route.durable };
}

// ============================================================================
// Creating a PR watch
// ============================================================================

/** JSON of a request body; non-finite numbers keep their `typeof` and `String()`. */
function bodyJson(body: Record<string, unknown>): string {
    return JSON.stringify(body, (_key, value: unknown) =>
        typeof value === 'number' && !Number.isFinite(value) ? { __jsNumber: String(value) } : value);
}

export interface CreateTriggerValidation {
    valid: boolean;
    error?: string;
}

/**
 * Validate a create-trigger request: only the `condition-monitor` /
 * `ci-failure` event and the `send-message` action are accepted.
 */
export function validateCreateTriggerBody(body: Record<string, unknown>): CreateTriggerValidation {
    const error = native().validateCreateTriggerBodyJson(bodyJson(body));
    return error == null ? { valid: true } : { valid: false, error };
}

/**
 * The trigger record a validated create request builds: server-owned id,
 * status, timestamps, TTL, suppression guard and first tick.
 */
export function buildTriggerFromCreateRequest<T = Record<string, unknown>>(
    workspaceId: string,
    body: Record<string, unknown>,
    now: () => number = Date.now,
): T {
    return JSON.parse(rethrowDate(() => native().buildTriggerFromCreateRequestJson(workspaceId, bodyJson(body), now()))) as T;
}

export interface TriggerMonitorReuse {
    /** Index into the triggers passed in. */
    index: number;
    /** Thrown (409) instead of reusing it. */
    error?: string;
    /** Resume and/or widen it to conflicts (apply with {@link applyTriggerPatch}), then re-arm and emit. */
    update?: TriggerPatchOp[];
    /** The update widens the scope to conflicts. */
    upgrade: boolean;
}

/** The chat's live CI monitor for the candidate's PR among the workspace's triggers, and what reusing it changes. */
export function planTriggerMonitorReuse(candidate: object, existing: readonly object[], nowMs: number, watch: boolean): TriggerMonitorReuse | undefined {
    const plan = native().planTriggerMonitorReuse(json(candidate), existing.map(json), nowMs, watch);
    if (!plan) return undefined;
    return {
        index: plan.index,
        upgrade: plan.upgrade,
        ...(plan.error != null ? { error: plan.error } : {}),
        ...(plan.update != null ? { update: plan.update } : {}),
    };
}

/**
 * Remembers which (origin, PR, task) a project thread's PR monitor was
 * auto-armed for (`pr_auto_repair_armed`), so a person's opt-out sticks.
 * The table creates itself.
 */
export class NativePrAutoRepairLedger {
    private readonly handle: Bindings.NativePrAutoRepairLedgerHandle;

    public constructor(database: NativeDatabase) {
        const databaseHandle = nativeDatabaseHandle(database);
        this.handle = withSqliteError(() => new (native().NativePrAutoRepairLedgerHandle)(databaseHandle));
    }

    public has(originId: string, prId: string, taskId: string): boolean {
        return withSqliteError(() => this.handle.has(originId, prId, taskId));
    }

    public record(originId: string, prId: string, taskId: string, armedAt = new Date().toISOString()): void {
        withSqliteError(() => this.handle.record(originId, prId, taskId, armedAt));
    }
}
