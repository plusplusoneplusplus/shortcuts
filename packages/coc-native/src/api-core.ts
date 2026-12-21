/**
 * The Connect API's decision logic from `rust/api-core` (`coc-api-core`),
 * which Verus proves correct for every input (CI: `.github/workflows/verus.yml`).
 * The server calls these instead of deciding in TypeScript.
 *
 * Chat delivery: where a follow-up goes (steer, buffer, or a new turn) and
 * which buffered message a finished turn starts.
 *
 * Change feed: the pending scopes of an `EventService.Watch` changes
 * subscription, which topics a round sends, and the pacing of feed-driven
 * Watch streams.
 *
 * Sandbox capacity: whether a sandbox may start (server and per-repo caps),
 * the preparation semaphore, and the disk reserve check.
 *
 * Paging and update masks: what a list RPC's `page_token` means, the page
 * size it serves, the window it cuts and the next token; whether an Update
 * RPC's `update_mask` is accepted and which paths it can't update.
 *
 * Chat status: what a chat a server restart left running or cancelling
 * becomes, and whether the restart resume continues it.
 *
 * Project order: the same rules as `coc-api`'s `moveProjectToPlace` and
 * `moveProjectToFront`, which the browser and the mock server still use.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import type { NativeAddonStatus } from './types';

/** The exact addon slice the API core capability requires. */
export interface NativeApiCoreAddon {
    moveProjectToPlace: typeof Bindings.moveProjectToPlace;
    moveProjectToFront: typeof Bindings.moveProjectToFront;
    routeFollowUp: typeof Bindings.routeFollowUp;
    nextPendingToDrain: typeof Bindings.nextPendingToDrain;
    NativeChangeScopes: typeof Bindings.NativeChangeScopes;
    changedFeedTopics: typeof Bindings.changedFeedTopics;
    watchStep: typeof Bindings.watchStep;
    sandboxAdmission: typeof Bindings.sandboxAdmission;
    takePrepareSlot: typeof Bindings.takePrepareSlot;
    releasePrepareSlot: typeof Bindings.releasePrepareSlot;
    sandboxFitsDisk: typeof Bindings.sandboxFitsDisk;
    pageOffset: typeof Bindings.pageOffset;
    pageSize: typeof Bindings.pageSize;
    pageWindow: typeof Bindings.pageWindow;
    continuePage: typeof Bindings.continuePage;
    updateMaskVerdict: typeof Bindings.updateMaskVerdict;
    chatRestartRecovery: typeof Bindings.chatRestartRecovery;
}

const FUNCTIONS = [
    'moveProjectToPlace', 'moveProjectToFront', 'routeFollowUp', 'nextPendingToDrain',
    'NativeChangeScopes', 'changedFeedTopics', 'watchStep',
    'sandboxAdmission', 'takePrepareSlot', 'releasePrepareSlot', 'sandboxFitsDisk',
    'pageOffset', 'pageSize', 'pageWindow', 'continuePage', 'updateMaskVerdict',
    'chatRestartRecovery',
] as const;

function isApiCoreAddon(addon: unknown): addon is NativeApiCoreAddon {
    const candidate = addon as NativeApiCoreAddon | null;
    return !!candidate && FUNCTIONS.every(name => typeof candidate[name] === 'function');
}

/**
 * Load the API core capability.
 *
 * Throws {@link NativeAddonLoadError} for a missing, unloadable, or
 * capability-stale binary.
 */
export function loadNativeApiCore(): NativeApiCoreAddon {
    const addon = loadNativeAddon();
    if (isApiCoreAddon(addon)) return addon;
    const { binaryPath } = nativeAddonStatus();
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${binaryPath} loaded but does not export the API core capability.\n` +
            'The binary predates it — rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/** Whether the capability is usable, and why not. Never throws. */
export function nativeApiCoreStatus(): NativeAddonStatus {
    const status = nativeAddonStatus();
    if (!status.loaded) return status;
    if (isApiCoreAddon(loadNativeAddon())) return status;
    return {
        loaded: false,
        binaryPath: status.binaryPath,
        reason: `${status.binaryPath} does not export the API core capability`,
    };
}

/**
 * Move one id to `place` (from 0) in the full project order; the ids between
 * shift by one. A place past the end moves it last; an unknown id leaves the
 * order as is.
 */
export function moveProjectToPlace(current: readonly string[], id: string, place: number): string[] {
    return loadNativeApiCore().moveProjectToPlace([...current], id, Math.trunc(place));
}

/** Move one id to the front of the full project order (added when absent). */
export function moveProjectToFront(current: readonly string[], id: string): string[] {
    return loadNativeApiCore().moveProjectToFront([...current], id);
}

export type FollowUpFacts = Bindings.NativeFollowUpFacts;
export type FollowUpRoute = 'direct' | 'buffer' | 'steer' | 'enqueue';

/**
 * Where a follow-up message to a chat goes. Proved: a new turn never starts
 * while one is live for the chat or a compaction is pending, a steer only
 * joins a running turn in the same mode, and a review never jumps ahead of an
 * open question or buffered messages.
 */
export function routeFollowUp(facts: FollowUpFacts): FollowUpRoute {
    return loadNativeApiCore().routeFollowUp(facts) as FollowUpRoute;
}

/**
 * Which buffered message a finished turn starts: the index of the first that
 * is not obsolete (drop the obsolete ones before it), or undefined when none
 * remains or the chat was cancelled.
 */
export function nextPendingToDrain(obsolete: readonly boolean[], cancelled: boolean): number | undefined {
    return loadNativeApiCore().nextPendingToDrain([...obsolete], cancelled) ?? undefined;
}

/** The workspaces and items one topic changed in; empty = any (or none named). */
export interface ChangeScope {
    workspaceIds: string[];
    ids: string[];
}

/**
 * One changes subscription's pending scopes, per topic index. Proved: every
 * workspace and item signalled since the last {@link ChangeScopes.take} is
 * there once, and a signal naming none widens the topic to "any".
 */
export interface ChangeScopes {
    record(topic: number, workspaceId: string | undefined, ids: readonly string[] | undefined): void;
    take(topic: number): ChangeScope;
}

export function createChangeScopes(topics: number): ChangeScopes {
    const native = new (loadNativeApiCore().NativeChangeScopes)(topics);
    return {
        record: (topic, workspaceId, ids) => native.record(topic, workspaceId, ids ? [...ids] : undefined),
        take: topic => native.take(topic),
    };
}

/** The topic indexes whose version moved (`seen[i] !== versions[i]`), in order. Proved. */
export function changedFeedTopics(seen: readonly number[], versions: readonly number[]): number[] {
    return loadNativeApiCore().changedFeedTopics([...seen], [...versions]);
}

export type WatchStep = { kind: 'delay' | 'wait'; ms: number } | { kind: 'read' };

/**
 * The next step of a feed-driven Watch stream that last read at `readAt`.
 * Proved: never reads sooner than `minIntervalMs` after the last read; reads
 * once the topic moved or `resyncMs` passed; never waits past the resync or
 * `idleMs`. Without a feed it polls every `minIntervalMs`.
 */
export function watchStep(input: {
    now: number; readAt: number; minIntervalMs: number; resyncMs: number; idleMs: number; hasFeed: boolean; moved: boolean;
}): WatchStep {
    const step = loadNativeApiCore().watchStep(
        input.now, input.readAt, input.minIntervalMs, input.resyncMs, input.idleMs, input.hasFeed, input.moved,
    );
    return step.kind === 'read' ? { kind: 'read' } : { kind: step.kind as 'delay' | 'wait', ms: step.ms };
}

export type SandboxAdmission = { kind: 'admit' } | { kind: 'server-full' } | { kind: 'repo-full'; index: number };
export type PrepareSlotCounts = Bindings.NativePrepareSlots;
export type PrepareSlotStep = Bindings.NativePrepareSlotStep;

/**
 * The sandbox manager's capacity decisions, proved in coc-api-core (CoC's
 * `SandboxManager` takes its preparation slots here; admission and the disk
 * check go through `sandbox_manager`): a sandbox starts only below
 * the server cap and every requested repo's cap; never more preparations
 * than the cap run, and a freed slot goes to a waiter whenever there is one;
 * a checkout is admitted only when it leaves the reserve free.
 */
export const nativeSandboxCapacityRules = {
    admit(active: readonly (readonly string[])[], maxTotal: number, requested: readonly string[], limits: readonly number[]): SandboxAdmission {
        const r = loadNativeApiCore().sandboxAdmission(active.map(keys => [...keys]), maxTotal, [...requested], [...limits]);
        if (r.kind === 'repo-full') return { kind: 'repo-full', index: r.index ?? 0 };
        return { kind: r.kind as 'admit' | 'server-full' };
    },
    takeSlot(slots: PrepareSlotCounts, max: number, wait: boolean): PrepareSlotStep {
        return loadNativeApiCore().takePrepareSlot({ ...slots }, Math.max(1, Math.trunc(max)), wait);
    },
    releaseSlot(slots: PrepareSlotCounts, max: number): PrepareSlotStep {
        return loadNativeApiCore().releasePrepareSlot({ ...slots }, Math.max(1, Math.trunc(max)));
    },
    fitsDisk(free: number, held: number, bytes: number, reserve: number): boolean {
        return loadNativeApiCore().sandboxFitsDisk(free, held, bytes, reserve);
    },
};

/**
 * The offset a list RPC's `page_token` names: 0 for the empty token, the
 * number for 1 to 15 ASCII digits, undefined (a bad token) for anything else,
 * such as a sign, spaces or trailing junk. Proved.
 */
export function pageOffset(token: string): number | undefined {
    return loadNativeApiCore().pageOffset(token) ?? undefined;
}

/** The page size to serve: `requested`, `fallback` when it is 0, never above `max`. Proved. */
export function pageSize(requested: number, fallback: number, max: number): number {
    return loadNativeApiCore().pageSize(requested, fallback, max);
}

export type PageWindow = Bindings.NativePageWindow;

/**
 * The window of a `total`-item list from `offset` with at most `size` items
 * (at least 1), and the next page's token (empty on the last page). Proved:
 * the window stays in the list, is full unless it reaches the end, and the
 * next token is past the start and is where the next window starts.
 */
export function pageWindow(total: number, offset: number, size: number): PageWindow {
    return loadNativeApiCore().pageWindow(total, offset, size);
}

/**
 * The next page token after a store page that started at `offset` and
 * returned `returned` rows, when the store says more follow; empty when
 * paging ends (also when the page was empty, so paging always ends). Proved.
 */
export function continuePage(offset: number, returned: number, hasMore: boolean): string {
    return loadNativeApiCore().continuePage(offset, returned, hasMore);
}

/**
 * Whether an update mask is accepted given whether each path is updatable,
 * and the indices of the paths that aren't. Proved: accepted exactly when the
 * mask names a path and every path is updatable.
 */
export function updateMaskVerdict(known: readonly boolean[]): { accepted: boolean; unknown: number[] } {
    return loadNativeApiCore().updateMaskVerdict([...known]);
}

export interface ChatRecovery {
    status: 'queued' | 'completed' | 'failed' | 'cancelled';
    /** Schedule the restart "continue" resume for the chat. */
    resume: boolean;
}

/**
 * What a chat a server restart left `running` or `cancelling` becomes.
 * Proved: it never stays running or cancelling; an interrupted compaction
 * restores the finished status it saved (else completed); a stopping chat
 * ends cancelled; a chat a restored follow-up continues goes back to queued;
 * only a chat cut off mid-turn is failed and resumed, so a stopped or
 * continued chat never runs twice.
 */
export function chatRestartRecovery(input: {
    status: string; compacting: boolean; priorStatus?: string; followUpQueued: boolean;
}): ChatRecovery {
    const r = loadNativeApiCore().chatRestartRecovery(input.status, input.compacting, input.priorStatus ?? '', input.followUpQueued);
    return { status: r.status as ChatRecovery['status'], resume: r.resume };
}
