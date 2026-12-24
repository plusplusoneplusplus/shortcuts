/**
 * Queue persistence decisions, in Rust
 * (`rust/core/src/store/queue_persistence.rs`): the `queue_repo_paths`
 * table, how each queue change event is stored in `queue_tasks` and
 * `queue_repo_state`, and what a restart restores (pause states, queued
 * items and their compaction metadata, interrupted running tasks under the
 * restart policy, terminal-row cleanup). Was the logic of coc's
 * `server/queue/sqlite-queue-persistence.ts`; coc keeps the event
 * subscription and applies the plans to its queue managers.
 *
 * Synchronous on the database's writer connection, so calls join an
 * enclosing `NativeDatabase.transaction`. There is no JavaScript fallback.
 *
 * Pinned by `rust/core/tests/fixtures/queue_persistence/golden.json`,
 * recorded from the pre-port TypeScript.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import { observed } from './observe';
import type * as Bindings from './native-bindings';
import type { NativeQueueControlState } from './queue-store';
import { type NativeDatabase, nativeDatabaseHandle, withSqliteError } from './sqlite';

/** The exact addon slice this module requires. */
export interface NativeQueuePersistenceAddon {
    NativeQueuePersistenceHandle: typeof Bindings.NativeQueuePersistenceHandle;
    queueChangeKinds: typeof Bindings.queueChangeKinds;
}

let cached: NativeQueuePersistenceAddon | undefined;

/** Throws {@link NativeAddonLoadError} for a missing, unloadable or capability-stale binary. */
export function loadNativeQueuePersistence(): NativeQueuePersistenceAddon {
    if (cached) return cached;
    const addon = loadNativeAddon() as Partial<NativeQueuePersistenceAddon> | null;
    if (typeof addon?.NativeQueuePersistenceHandle === 'function' && typeof addon.queueChangeKinds === 'function') {
        cached = addon as NativeQueuePersistenceAddon;
        return cached;
    }
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the queue persistence capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/** The queue manager state a change event persists. */
export type QueueChangeKind = 'items' | 'control' | 'gate' | 'repo' | 'none';

let kinds: Map<string, QueueChangeKind> | undefined;

/** Which queue manager state a change event of this type persists. */
export function queueChangeKind(eventType: string): QueueChangeKind {
    kinds ??= new Map(loadNativeQueuePersistence().queueChangeKinds()
        .map(entry => [entry.eventType, entry.kind as QueueChangeKind]));
    return kinds.get(eventType) ?? 'none';
}

/** The queue manager's state a change of {@link queueChangeKind} needs. */
export interface QueueChangeSnapshot {
    /** False when the repo has no queue manager. */
    hasManager: boolean;
    /** `queueManager.getQueueItems()` (kind `items`). */
    items?: readonly unknown[];
    /** The manager's control state (kind `control`). */
    control?: NativeQueueControlState;
    /** `getRepoGate(repoId)` (kind `gate`). */
    gate?: unknown;
    /** `isRepoPaused(repoId)` and `getPauseReason(repoId)` (kind `repo`). */
    repoPaused?: boolean;
    pauseReason?: unknown;
}

/** One repo's stored pause state to put back on its queue manager. */
export interface QueueRepoControlRestore {
    repoId: string;
    rootPath: string;
    /** Whether the manager needs any of the state below. */
    apply: boolean;
    /** `pauseRepo(repoId, pauseReason)`. */
    pauseRepo: boolean;
    pauseReason?: unknown;
    /** `pause(queuePausedUntil)`. */
    queuePauseActive: boolean;
    queuePausedUntil?: number;
    /** `pauseAutopilot(autopilotPausedUntil)`. */
    autopilotPauseActive: boolean;
    autopilotPausedUntil?: number;
    taskDelayMinutes?: number;
    autopilotTaskDelayMinutes?: number;
    /** `restoreRepoGate(repoId, prGate)`. */
    prGate?: unknown;
    /** Store this control state once an expired pause was dropped. */
    expiredFix?: NativeQueueControlState;
}

/** Restored rows of one repo, in first-appearance order. */
export interface QueueRestoreGroup<T> {
    repoId: string;
    /** Absent when `queue_repo_paths` has no root for the repo: skip it. */
    rootPath?: string;
    count: number;
    items: T[];
}

/** What restart does with one interrupted running task. */
export type QueueRunningRestore =
    | { action: 'compaction-failed' | 'need-retention' | 'settled' }
    | { action: 'requeue'; chat: boolean; processId?: string; historyCutoffTurnIndex?: number };

function group<T>(native: Bindings.NativeQueueRestoreGroup): QueueRestoreGroup<T> {
    return {
        repoId: native.repoId,
        ...(native.rootPath != null ? { rootPath: native.rootPath } : {}),
        count: native.count,
        items: JSON.parse(native.itemsJson) as T[],
    };
}

function optional(value: number | null | undefined): number | undefined {
    return value ?? undefined;
}

function control(state: NativeQueueControlState): NativeQueueControlState {
    return {
        queuePaused: state.queuePaused,
        queuePausedUntil: optional(state.queuePausedUntil),
        autopilotPaused: state.autopilotPaused,
        autopilotPausedUntil: optional(state.autopilotPausedUntil),
        taskDelayMinutes: optional(state.taskDelayMinutes),
        autopilotTaskDelayMinutes: optional(state.autopilotTaskDelayMinutes),
    };
}

/** The queue persistence state of one shared database. */
export class NativeQueuePersistence {
    private readonly handle: Bindings.NativeQueuePersistenceHandle;

    /** Creates `queue_repo_paths` when missing. */
    public constructor(database: NativeDatabase) {
        const databaseHandle = nativeDatabaseHandle(database);
        this.handle = observed(
            withSqliteError(() => new (loadNativeQueuePersistence().NativeQueuePersistenceHandle)(databaseHandle)),
            'queue',
        );
    }

    /** A repo was re-rooted: store and remember its root path. */
    public repoPathChanged(repoId: string, rootPath: string): void {
        withSqliteError(() => this.handle.repoPathChanged(repoId, rootPath));
    }

    /** Persist one queue change event, with the repo's root path, in one transaction. */
    public handleChange(repoId: string, rootPath: string, event: object, snapshot: QueueChangeSnapshot): void {
        withSqliteError(() => this.handle.handleChange(repoId, rootPath, JSON.stringify(event), {
            hasManager: snapshot.hasManager,
            itemsJson: snapshot.items === undefined ? undefined : JSON.stringify(snapshot.items),
            control: snapshot.control,
            gateJson: snapshot.gate === undefined ? undefined : JSON.stringify(snapshot.gate),
            repoPaused: snapshot.repoPaused,
            pauseReasonJson: snapshot.pauseReason === undefined ? undefined : JSON.stringify(snapshot.pauseReason),
        }));
    }

    /** Every stored repo path, now remembered, in table order. */
    public loadRepoPaths(): Array<{ repoId: string; rootPath: string }> {
        return withSqliteError(() => this.handle.loadRepoPaths());
    }

    /** The pause state of every repo with a known root, as of `now`. */
    public repoControlPlans(now: number): QueueRepoControlRestore[] {
        return withSqliteError(() => this.handle.repoControlPlans(now)).map(plan => ({
            repoId: plan.repoId,
            rootPath: plan.rootPath,
            apply: plan.apply,
            pauseRepo: plan.pauseRepo,
            pauseReason: plan.pauseReasonJson != null ? JSON.parse(plan.pauseReasonJson) : undefined,
            queuePauseActive: plan.queuePauseActive,
            queuePausedUntil: optional(plan.queuePausedUntil),
            autopilotPauseActive: plan.autopilotPauseActive,
            autopilotPausedUntil: optional(plan.autopilotPausedUntil),
            taskDelayMinutes: optional(plan.taskDelayMinutes),
            autopilotTaskDelayMinutes: optional(plan.autopilotTaskDelayMinutes),
            prGate: plan.prGateJson != null ? JSON.parse(plan.prGateJson) : undefined,
            expiredFix: plan.expiredFix ? control(plan.expiredFix) : undefined,
        }));
    }

    /** Queued items by repo; queued compactions of known repos are marked queued on their process. */
    public queuedGroups<T>(): QueueRestoreGroup<T>[] {
        return withSqliteError(() => this.handle.queuedGroups()).map(native => group<T>(native));
    }

    /** Tasks that were running, by repo. */
    public runningGroups<T>(): QueueRestoreGroup<T>[] {
        return withSqliteError(() => this.handle.runningGroups()).map(native => group<T>(native));
    }

    /**
     * Decide (and for a settle or failed compaction, write) what restart does
     * with one running task. Answers `need-retention`, having written nothing,
     * until `retained` says whether a remote request keeps its terminal row.
     */
    public planRunningRestore(task: object, repoId: string, policy: string, retained: boolean | undefined, now: number): QueueRunningRestore {
        const plan = withSqliteError(() => this.handle.planRunningRestore(JSON.stringify(task), repoId, policy, retained, now));
        if (plan.action !== 'requeue') return { action: plan.action as 'compaction-failed' | 'need-retention' | 'settled' };
        return {
            action: 'requeue',
            chat: plan.chat === true,
            ...(plan.processId != null ? { processId: plan.processId } : {}),
            ...(plan.historyCutoffTurnIndex != null ? { historyCutoffTurnIndex: plan.historyCutoffTurnIndex } : {}),
        };
    }

    /** The workspaces of the stored terminal tasks, in first-appearance order. */
    public terminalWorkspaces(): string[] {
        return withSqliteError(() => this.handle.terminalWorkspaces());
    }

    /** Delete terminal tasks no remote request retains; a workspace missing from `retained` keeps all. */
    public cleanTerminalTasks(retained: ReadonlyMap<string, ReadonlySet<string>>): number {
        const entries = [...retained].map(([workspaceId, ids]) => ({ workspaceId, taskIds: [...ids] }));
        return withSqliteError(() => this.handle.cleanTerminalTasks(entries));
    }
}
