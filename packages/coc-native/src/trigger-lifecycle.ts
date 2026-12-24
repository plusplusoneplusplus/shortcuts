/**
 * coc's half of the pull request watches, decided natively
 * (`rust/core/src/triggers/lifecycle.rs` and `create.rs`): creating a watch
 * (validation, defaults, reuse of the chat's monitor), its status changes,
 * how a fix reaches its chat, and whether a waiting fix still applies.
 * coc-server keeps the clocks and decides each look at a pull request with the
 * rest of those modules.
 *
 * Triggers cross as JSON. A state change comes back as an ordered patch
 * that is assigned, in order, onto the caller's own object, so the persisted
 * key order stays the same. Store writes and events stay in coc.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import { type NativeDatabase, nativeDatabaseHandle, withSqliteError } from './sqlite';

/** The slice of the addon this capability needs. */
export interface NativeTriggerLifecycleAddon {
    triggerStaleRepairCheck: typeof Bindings.triggerStaleRepairCheck;
    triggerSetStatus: typeof Bindings.triggerSetStatus;
    triggerRemove: typeof Bindings.triggerRemove;
    triggerActionRoute: typeof Bindings.triggerActionRoute;
    validateCreateTriggerBodyJson: typeof Bindings.validateCreateTriggerBodyJson;
    buildTriggerFromCreateRequestJson: typeof Bindings.buildTriggerFromCreateRequestJson;
    planTriggerMonitorReuse: typeof Bindings.planTriggerMonitorReuse;
    NativePrAutoRepairLedgerHandle: typeof Bindings.NativePrAutoRepairLedgerHandle;
}

const REQUIRED: readonly (keyof NativeTriggerLifecycleAddon)[] = [
    'triggerStaleRepairCheck', 'triggerSetStatus', 'triggerRemove', 'triggerActionRoute', 'validateCreateTriggerBodyJson',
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

/** Max active triggers per server (enforced on insert by the trigger store). */
export const MAX_ACTIVE_TRIGGERS = 50;
// ============================================================================
// Patches
// ============================================================================

/** One ordered assignment; `value` is JSON text, absent for `undefined`. */
export type TriggerPatchOp = Bindings.NativeTriggerPatchOp;

/** Assign each value onto `target` in order (keeps existing keys' slots, like assignments). */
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
// A waiting fix
// ============================================================================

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
