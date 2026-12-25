/**
 * What the rest of the server uses of the pull request watches. coc-server
 * keeps their clocks, reads the pull requests and decides
 * (`rust/server/src/pr_watches.rs` in coc-native, reached by
 * `front-pr-watches.ts`); a Node server without one watches nothing.
 */

import { getLogger, LogCategory } from '@plusplusoneplusplus/coc-core';
import { triggerStaleRepairCheck } from '@plusplusoneplusplus/coc-native';
import type { PrAutoFixSource } from '@plusplusoneplusplus/forge';
import { needsRustServer } from '../shared/needs-rust-server';
import type { TriggerStore } from './trigger-store';
import type { Trigger, TriggerAction, TriggerChangeEvent } from './trigger-types';

/**
 * Delivers a trigger's action. The default implementation enqueues a follow-up
 * via the `TaskQueueManager`; completion is reported back asynchronously
 * through {@link TriggerWatches.onActionComplete}.
 */
export interface ActionExecutor {
    execute(trigger: Trigger, action: TriggerAction, prompt: string, prAutoFix?: PrAutoFixSource): Promise<void>;
}

export type TriggerEventEmit = (event: TriggerChangeEvent) => void;

export interface TriggerWatchesDeps {
    store: TriggerStore;
    actionExecutor: ActionExecutor;
    emit?: TriggerEventEmit;
    /**
     * Post a display-only note in the trigger's owner chat, once per receipt.
     * Resolves true when delivered, false when deferred (chat busy).
     */
    notify?: (trigger: Trigger, receiptId: string, text: string) => Promise<boolean>;
    /**
     * Read a ci-failure trigger's PR state and head now. Lets a fix request that
     * waited (buffered behind a running turn) be dropped when it no longer
     * applies. Absent: waiting requests are always delivered.
     */
    readPrHead?: (trigger: Trigger) => Promise<{ prStatus: string; headSha?: string }>;
    /**
     * Steer `text` into the owner chat's running turn, once per receipt.
     * Resolves true when the running turn took it (or already had it), false
     * when no turn is running or it could not join.
     */
    steer?: (trigger: Trigger, receiptId: string, text: string) => Promise<boolean>;
    /**
     * The PR of a ci-failure monitor merged or closed. Lets the owner thread
     * continue now instead of at its own next poll. Best effort.
     */
    onPrSettled?: (trigger: Trigger, settled: { status: 'merged' | 'closed'; prNumber: string }) => Promise<void> | void;
}

export interface TriggerWatches {
    armAll(): void;
    arm(trigger: Trigger): void;
    disarm(triggerId: string): void;
    shutdownAll(): void;
    onActionComplete(triggerId: string, success: boolean, deliveryId?: string): Promise<void> | void;
    findStaleRepairReason(triggerId: string, deliveryId: string): Promise<string | undefined>;
    releaseStaleRepair(triggerId: string, deliveryId: string, reason: string): Promise<void> | void;
    repairNow(triggerId: string): Promise<void>;
}

/**
 * Why a CI fix request that is about to run no longer applies, or
 * undefined when it still does. Outdated: the PR merged or closed, its
 * monitor was turned off, or a newer commit was pushed after the failure
 * was seen (that push's CI is judged on its own). Read-only; a provider
 * read failure counts as still current, since dropping a real fix is worse
 * than running one late.
 */
export async function findStaleRepairReason(
    deps: Pick<TriggerWatchesDeps, 'store' | 'readPrHead'>, triggerId: string, deliveryId: string,
): Promise<string | undefined> {
    const trigger = deps.store.getById(triggerId);
    let check = triggerStaleRepairCheck(trigger, deliveryId, !!deps.readPrHead);
    if (check.kind === 'readPr' && trigger && deps.readPrHead) {
        let pr: { prStatus: string; headSha?: string };
        try {
            pr = await deps.readPrHead(trigger);
        } catch (err) {
            getLogger().debug(LogCategory.AI, `[PrWatches] Could not re-check PR for ${triggerId}; delivering the fix request: ${err instanceof Error ? err.message : String(err)}`);
            return undefined;
        }
        check = triggerStaleRepairCheck(trigger, deliveryId, true, pr);
    }
    return check.kind === 'stale' ? check.reason : undefined;
}

const refusal = () => needsRustServer('Pull request watches need');

/** The watches of a Node server without coc-server: a new one is refused, and the stored ones wait. */
export function createMissingTriggerWatches(deps: Pick<TriggerWatchesDeps, 'store' | 'readPrHead'>): TriggerWatches {
    return {
        armAll() {
            const waiting = deps.store.getActive().length;
            if (waiting > 0) {getLogger().warn(LogCategory.AI, `[PrWatches] ${waiting} pull request watch(es) are not running. ${refusal().rawMessage}`);}
        },
        arm() { throw refusal(); },
        disarm() {},
        shutdownAll() {},
        onActionComplete() {},
        findStaleRepairReason: (triggerId, deliveryId) => findStaleRepairReason(deps, triggerId, deliveryId),
        releaseStaleRepair() {},
        async repairNow() { throw refusal(); },
    };
}
