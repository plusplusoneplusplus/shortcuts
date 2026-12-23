/**
 * Queue routing rules, in Rust (`rust/core/src/queue_ops/`), that were logic
 * in coc's `server/queue`: the request checks of `queue-ops.ts` with their
 * error texts, its history merge (in-memory rows, then persisted summaries
 * not seen yet; type and status filters, newest first, the limit), and
 * `MultiRepoQueueRouter`'s repo id <-> root path registry
 * ({@link NativeRepoIdPaths}).
 *
 * A rejected check throws {@link QueueOpInputError} with the HTTP status the
 * old route sent; coc turns it into its `QueueOpError`. `Date.parse` of a
 * pause deadline stays here, so V8 reads every date form as before. History
 * rows stay JavaScript objects: only their keys cross, and the caller gets
 * its own rows back.
 *
 * Pinned by `rust/core/tests/fixtures/queue_ops/golden.json`, recorded from
 * the pre-port TypeScript. There is no JavaScript fallback.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';

/** The exact addon slice this module requires. */
export interface NativeQueueOpsAddon {
    queueOpPauseScope: typeof Bindings.queueOpPauseScope;
    queueOpRequiredScope: typeof Bindings.queueOpRequiredScope;
    queueOpDurationHours: typeof Bindings.queueOpDurationHours;
    queueOpPauseUntil: typeof Bindings.queueOpPauseUntil;
    queueOpTaskDelay: typeof Bindings.queueOpTaskDelay;
    queueOpPauseMarker: typeof Bindings.queueOpPauseMarker;
    queueOpPosition: typeof Bindings.queueOpPosition;
    queueOpFailReason: typeof Bindings.queueOpFailReason;
    queueOpTypeFilter: typeof Bindings.queueOpTypeFilter;
    queueMergeHistory: typeof Bindings.queueMergeHistory;
    NativeRepoIdPathsHandle: typeof Bindings.NativeRepoIdPathsHandle;
}

const EXPORTS = [
    'queueOpPauseScope', 'queueOpRequiredScope', 'queueOpDurationHours', 'queueOpPauseUntil',
    'queueOpTaskDelay', 'queueOpPauseMarker', 'queueOpPosition', 'queueOpFailReason',
    'queueOpTypeFilter', 'queueMergeHistory', 'NativeRepoIdPathsHandle',
] as const;

let cached: NativeQueueOpsAddon | undefined;

/** Throws {@link NativeAddonLoadError} for a missing, unloadable or capability-stale binary. */
export function loadNativeQueueOps(): NativeQueueOpsAddon {
    if (cached) {return cached;}
    const addon = loadNativeAddon() as Record<string, unknown> | null;
    if (addon && EXPORTS.every(name => typeof addon[name] === 'function')) {
        cached = addon as unknown as NativeQueueOpsAddon;
        return cached;
    }
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the queue ops capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/** A queue request a check refused: the status and text of the old REST answer. */
export class QueueOpInputError extends Error {
    constructor(readonly status: 400, message: string) {
        super(message);
        this.name = 'QueueOpInputError';
    }
}

export type QueueOpScope = 'all' | 'autopilot';

/** `String(value)`, or `''` for a value without one (a null-prototype object). */
function text(value: unknown): string {
    try {
        return String(value);
    } catch {
        return '';
    }
}

function input(value: unknown): Bindings.QueueOpInput {
    return {
        kind: value === null ? 'null' : typeof value,
        ...(typeof value === 'number' ? { number: value } : {}),
        text: text(value),
    };
}

function unwrap<T extends { error?: Bindings.QueueOpRejection | null }>(answer: T): T {
    if (answer.error) {throw new QueueOpInputError(answer.error.status as 400, answer.error.message);}
    return answer;
}

/** `'all'`, `'autopilot'`, or `undefined` when absent. */
export function queueOpPauseScope(value: unknown): QueueOpScope | undefined {
    return (unwrap(loadNativeQueueOps().queueOpPauseScope(input(value))).value ?? undefined) as QueueOpScope | undefined;
}

/** A scope that must be given. */
export function queueOpRequiredScope(value: unknown): QueueOpScope {
    return unwrap(loadNativeQueueOps().queueOpRequiredScope(input(value))).value as QueueOpScope;
}

/** Hours in (0, 24], or `undefined` when absent. */
export function queueOpDurationHours(value: unknown): number | undefined {
    return unwrap(loadNativeQueueOps().queueOpDurationHours(input(value))).value ?? undefined;
}

export interface QueueOpPauseInput {
    durationHours?: unknown;
    /** Epoch ms or a date string. */
    until?: unknown;
}

/** When a pause ends (epoch ms); `undefined` for a manual pause. */
export function queueOpPauseUntil(options: QueueOpPauseInput | undefined, now = Date.now()): number | undefined {
    const until = options?.until;
    const parsed = until !== undefined && typeof until !== 'number' ? Date.parse(String(until)) : NaN;
    return unwrap(loadNativeQueueOps().queueOpPauseUntil(input(options?.durationHours), input(until), parsed, now)).value ?? undefined;
}

/** A cooldown change: its scope and minutes (`null` clears it). */
export function queueOpTaskDelay(request: { scope?: unknown; delayMinutes?: unknown }): { scope: QueueOpScope; delayMinutes: number | null } {
    const answer = unwrap(loadNativeQueueOps().queueOpTaskDelay(input(request.scope), input(request.delayMinutes)));
    return { scope: answer.scope as QueueOpScope, delayMinutes: answer.delayMinutes ?? null };
}

/** A pause marker request after its checks (`afterIndex` -1 when not a number). */
export function queueOpPauseMarker(request: { afterIndex?: unknown; durationHours?: unknown; scope?: unknown }): {
    afterIndex: number; durationHours: number | undefined; scope: QueueOpScope | undefined;
} {
    const answer = unwrap(loadNativeQueueOps().queueOpPauseMarker(input(request.afterIndex), input(request.durationHours), input(request.scope)));
    return {
        afterIndex: answer.afterIndex as number,
        durationHours: answer.durationHours ?? undefined,
        scope: (answer.scope ?? undefined) as QueueOpScope | undefined,
    };
}

/** A queue position: a whole number, 0 or more. */
export function queueOpPosition(value: unknown): number {
    return unwrap(loadNativeQueueOps().queueOpPosition(input(value))).value as number;
}

/** The trimmed fail reason, or the default one. */
export function queueOpFailReason(value: unknown): string {
    return loadNativeQueueOps().queueOpFailReason(input(value));
}

/** A valid task type filter, or `undefined` for none. */
export function queueOpTypeFilter(value: unknown): string | undefined {
    return unwrap(loadNativeQueueOps().queueOpTypeFilter(input(value))).value ?? undefined;
}

export interface QueueHistoryMergeQuery {
    /** A type `queueOpTypeFilter` accepted. */
    type?: string;
    status?: string[];
    limit?: number;
}

function time(value: unknown): number | undefined {
    return value === null || value === undefined ? undefined : Number(value);
}

function rowKey(row: Record<string, unknown>): Bindings.QueueHistoryRowKey {
    return {
        ...(typeof row.id === 'string' ? { id: row.id } : {}),
        ...(typeof row.type === 'string' ? { type: row.type } : {}),
        status: String(row.status),
        ...(time(row.completedAt) !== undefined ? { completedAt: time(row.completedAt) } : {}),
        ...(time(row.createdAt) !== undefined ? { createdAt: time(row.createdAt) } : {}),
    };
}

/**
 * The queue history: `memory` rows (they hold tasks cancelled before they
 * ran), then `persisted` rows whose id no earlier row has; filtered by type
 * and status, newest first (`completedAt ?? createdAt ?? 0`), cut to the
 * limit (at most 200). Answers the caller's own row objects.
 */
export function mergeQueueHistory<T extends Record<string, unknown>>(memory: T[], persisted: T[], query: QueueHistoryMergeQuery = {}): T[] {
    const indices = loadNativeQueueOps().queueMergeHistory(memory.map(rowKey), persisted.map(rowKey), {
        ...(query.type ? { type: query.type } : {}),
        ...(query.status ? { status: query.status } : {}),
        ...(typeof query.limit === 'number' ? { limit: query.limit } : {}),
    });
    return indices.map(i => (i < memory.length ? memory[i] : persisted[i - memory.length]));
}

export interface QueueRepoMove {
    previous: string;
    next: string;
}

/**
 * A queue router's repo id <-> root path registry. Paths resolve as Node's
 * `path.resolve` against `process.cwd()`; a path under a registered root
 * belongs to the longest such root.
 */
export class NativeRepoIdPaths {
    private readonly handle: Bindings.NativeRepoIdPathsHandle;
    private readonly win32 = process.platform === 'win32';

    public constructor() {
        this.handle = new (loadNativeQueueOps().NativeRepoIdPathsHandle)();
    }

    /** The resolved root registered for `repoId`. */
    public pathFor(repoId: string): string | undefined {
        return this.handle.pathFor(repoId) ?? undefined;
    }

    /** The repo id registered at exactly `rootPath`. */
    public idAt(rootPath: string): string | undefined {
        return this.handle.idAt(this.win32, process.cwd(), rootPath) ?? undefined;
    }

    /** The repo id of `rootPath` or the longest registered root it is under, else the resolved path. */
    public idFor(rootPath: string): string {
        return this.handle.idFor(this.win32, process.cwd(), rootPath);
    }

    /**
     * Registers `repoId` at `rootPath`. When the id was at another path,
     * `beforeMove` runs first; if it throws, nothing changes. Answers the move.
     */
    public register(repoId: string, rootPath: string, beforeMove?: (move: QueueRepoMove) => void): QueueRepoMove | undefined {
        const cwd = process.cwd();
        const planned = this.handle.plannedMove(this.win32, cwd, repoId, rootPath);
        if (planned) {beforeMove?.(planned);}
        return this.handle.register(this.win32, cwd, repoId, rootPath) ?? undefined;
    }

    public clear(): void {
        this.handle.clear();
    }
}
