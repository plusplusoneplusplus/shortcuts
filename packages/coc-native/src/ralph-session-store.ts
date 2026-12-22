/**
 * The Ralph session store, run natively (`rust/core/src/ralph/session_store.rs`):
 * the file-backed journal of one Ralph session under
 * `<dataDir>/repos/<workspaceId>/ralph-sessions/<sessionId>/`:
 *
 *   progress.md   — append-only Markdown journal, AI-writable
 *   context.md    — living agent-owned context map
 *   session.json  — the session record (atomic write-temp + rename)
 *
 * Was coc `server/ralph/ralph-session-store.ts`; this class keeps its names
 * and shapes. Each operation runs off the Node thread; operations on one
 * session are serialised natively. `updateSessionRecord` still takes a
 * JavaScript mutator: it reads, mutates here, then writes natively.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import type {
    ParsedProgressSection,
    RalphExitSignal,
    RalphFinalCheckRecord,
    RalphHumanInput,
    RalphInputRequest,
    RalphPendingInput,
    RalphSessionRecord,
    RalphSubmitRecord,
    RalphTerminalReason,
} from './ralph';
import { parseProgressSections } from './ralph';

/** The slice of the addon this capability needs. */
export interface NativeRalphSessionStoreAddon {
    ralphSessionPaths: typeof Bindings.ralphSessionPaths;
    ralphSessionStoreRun: typeof Bindings.ralphSessionStoreRun;
}

const ADDON_FUNCTIONS: readonly (keyof NativeRalphSessionStoreAddon)[] = [
    'ralphSessionPaths',
    'ralphSessionStoreRun',
];

let cached: NativeRalphSessionStoreAddon | undefined;

/** Required capability; a missing or stale addon is a hard error. */
export function loadNativeRalphSessionStore(): NativeRalphSessionStoreAddon {
    if (cached) return cached;
    const addon = loadNativeAddon() as Record<string, unknown> | null;
    if (addon && ADDON_FUNCTIONS.every(name => typeof addon[name] === 'function')) {
        return (cached = addon as unknown as NativeRalphSessionStoreAddon);
    }
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the Ralph session store capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

const UNDEFINED = { $undefined: true };

/** JSON text with `undefined` object values kept as `{"$undefined":true}`. */
function encode(value: unknown): string {
    return JSON.stringify(value, function (this: unknown, _key, v) {
        return v === undefined && !Array.isArray(this) ? UNDEFINED : v;
    });
}

function restoreUndefined(value: unknown): unknown {
    if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i++) value[i] = restoreUndefined(value[i]);
        return value;
    }
    if (value && typeof value === 'object') {
        const record = value as Record<string, unknown>;
        const keys = Object.keys(record);
        if (keys.length === 1 && record['$undefined'] === true) return undefined;
        for (const key of keys) record[key] = restoreUndefined(record[key]);
    }
    return value;
}

/** Rethrows a tagged native failure as the error the TypeScript store threw. */
function rethrow(err: unknown): never {
    const message = err instanceof Error ? err.message : String(err);
    const match = /^\[ralph-store:([^\]]+)\] ([\s\S]*)$/.exec(message);
    if (!match) throw err;
    const [, tag, text] = match;
    if (tag === 'type') throw new TypeError(text);
    const error = new Error(text) as Error & { statusCode?: number; code?: string };
    if (/^\d+$/.test(tag)) error.statusCode = Number(tag);
    else if (tag.startsWith('fs:')) error.code = tag.slice(3);
    throw error;
}

/**
 * Module-level session-change listeners, keyed by dataDir.
 *
 * RalphSessionStore instances are constructed ad hoc at every call site, so
 * there is no single construction seam to inject a callback. The server
 * registers one listener per dataDir at startup (task-group registry sync);
 * every store instance for that dataDir notifies it after a successful
 * session-record write. Listener errors are swallowed — registry sync must
 * never break session persistence.
 */
const sessionChangeListeners = new Map<string, (record: RalphSessionRecord) => void>();

export function registerRalphSessionChangeListener(
    dataDir: string,
    listener: (record: RalphSessionRecord) => void,
): void {
    sessionChangeListeners.set(dataDir, listener);
}

export function unregisterRalphSessionChangeListener(dataDir: string): void {
    sessionChangeListeners.delete(dataDir);
}

export interface RalphSessionStoreOptions {
    dataDir: string;
}

export interface RalphSessionFile {
    name: string;
    content: string;
}

export interface InitSessionInput {
    phase?: 'grilling' | 'executing';
    originalGoal: string;
    maxIterations: number;
    startedAt?: string;
    /**
     * HEAD SHA of the workspace checkout at creation time. Only applied when
     * the record is first created — initSession is a no-op for existing
     * records, so continue/resume/new-loop can never overwrite it.
     */
    baselineSha?: string;
}

export interface AppendProgressInput {
    iteration: number;
    signal: RalphExitSignal;
    timestamp?: string;
    body: string;
}

/** The session-record update after one Ralph iteration (`recordIterationOutcome`). */
export interface RecordIterationOutcomeInput {
    iteration: number;
    maxIterations: number;
    signal: RalphExitSignal;
    taskId: string;
    processId: string;
    /** True when the loop will continue with another iteration. */
    shouldContinue: boolean;
    /** Explicit terminal reason from the decision layer. */
    terminalReason?: RalphTerminalReason;
    /** Goal text used to seed `session.json` if it does not yet exist. */
    originalGoal?: string;
    /** Defaults to `new Date().toISOString()`. */
    nowIso?: string;
    /** HEAD SHA after the iteration; omitted when unknown. */
    headSha?: string;
}

export class RalphSessionStore {
    constructor(private readonly options: RalphSessionStoreOptions) {}

    private async run<T>(op: Record<string, unknown>, notify = false): Promise<T> {
        let json: string;
        try {
            json = await loadNativeRalphSessionStore().ralphSessionStoreRun(
                this.options.dataDir,
                encode(op),
                new Date().toISOString(),
            );
        } catch (err) {
            rethrow(err);
        }
        const value = restoreUndefined(JSON.parse(json)) as T;
        if (notify && value) this.notifySessionChanged(value as unknown as RalphSessionRecord);
        return value;
    }

    private notifySessionChanged(record: RalphSessionRecord): void {
        try {
            sessionChangeListeners.get(this.options.dataDir)?.(record);
        } catch {
            // Registry sync must never break session persistence.
        }
    }

    private paths(workspaceId: string, sessionId: string): Bindings.RalphSessionPaths {
        return loadNativeRalphSessionStore().ralphSessionPaths(this.options.dataDir, workspaceId, sessionId);
    }

    getSessionDir(workspaceId: string, sessionId: string): string {
        return this.paths(workspaceId, sessionId).sessionDir;
    }

    getProgressPath(workspaceId: string, sessionId: string): string {
        return this.paths(workspaceId, sessionId).progressPath;
    }

    getContextPath(workspaceId: string, sessionId: string): string {
        return this.paths(workspaceId, sessionId).contextPath;
    }

    getSessionRecordPath(workspaceId: string, sessionId: string): string {
        return this.paths(workspaceId, sessionId).recordPath;
    }

    /**
     * Idempotent. Creates the session directory and seeds `session.json`
     * (and an empty `progress.md` header) if they do not already exist.
     */
    async initSession(workspaceId: string, sessionId: string, init: InitSessionInput): Promise<void> {
        await this.run({ op: 'initSession', ws: workspaceId, sid: sessionId, init }, true);
    }

    /** Append a `## Iteration N — SIGNAL — TIMESTAMP` block to `progress.md`. */
    async appendProgressSection(workspaceId: string, sessionId: string, section: AppendProgressInput): Promise<void> {
        await this.run({ op: 'appendProgressSection', ws: workspaceId, sid: sessionId, section });
    }

    async readProgress(workspaceId: string, sessionId: string): Promise<string> {
        return this.run({ op: 'readProgress', ws: workspaceId, sid: sessionId });
    }

    async readContext(workspaceId: string, sessionId: string): Promise<string> {
        return this.run({ op: 'readContext', ws: workspaceId, sid: sessionId });
    }

    async readSessionFiles(workspaceId: string, sessionId: string): Promise<RalphSessionFile[]> {
        return this.run({ op: 'readSessionFiles', ws: workspaceId, sid: sessionId });
    }

    /** List all session IDs persisted for a workspace (directory names). */
    async listSessionIds(workspaceId: string): Promise<string[]> {
        return this.run({ op: 'listSessionIds', ws: workspaceId, sid: '' });
    }

    /** The record (iterations without `loopIndex` read as loop 1), or null when missing or unreadable. */
    async readSessionRecord(workspaceId: string, sessionId: string): Promise<RalphSessionRecord | null> {
        return this.run({ op: 'readSessionRecord', ws: workspaceId, sid: sessionId });
    }

    /** Load → mutate → atomic-write rename. Returns the final record. */
    async updateSessionRecord(
        workspaceId: string,
        sessionId: string,
        mutator: (rec: RalphSessionRecord | null) => RalphSessionRecord,
    ): Promise<RalphSessionRecord> {
        const current = await this.run<RalphSessionRecord | null>({
            op: 'readSessionRecord', ws: workspaceId, sid: sessionId, ensureDir: true,
        });
        const next = mutator(current);
        if (next === undefined) {
            throw new TypeError('The "data" argument must be of type string or an instance of Buffer, TypedArray, or DataView. Received undefined');
        }
        await this.run({ op: 'writeSessionRecord', ws: workspaceId, sid: sessionId, record: next });
        this.notifySessionChanged(next);
        return next;
    }

    /** Persist the first whole-session outcome before publishing its terminal event. */
    async recordCompletion(
        workspaceId: string,
        sessionId: string,
        completion: NonNullable<RalphSessionRecord['completion']>,
    ): Promise<RalphSessionRecord> {
        return this.run({ op: 'recordCompletion', ws: workspaceId, sid: sessionId, completion }, true);
    }

    /** Has the journal file's mtime advanced past the given threshold? */
    async progressMtimeAfter(workspaceId: string, sessionId: string, thresholdMs: number): Promise<boolean> {
        return this.run({ op: 'progressMtimeAfter', ws: workspaceId, sid: sessionId, thresholdMs });
    }

    static parseProgressSections(progressMd: string): ParsedProgressSection[] {
        return parseProgressSections(progressMd);
    }

    /**
     * Park the session on a RALPH_NEEDS_INPUT question batch: phase becomes
     * `awaiting-input` and the request is persisted in `session.json`. No
     * terminal reason is set. Throws if the session does not exist.
     */
    async setPendingInput(workspaceId: string, sessionId: string, pending: RalphPendingInput): Promise<RalphSessionRecord> {
        return this.run({ op: 'setPendingInput', ws: workspaceId, sid: sessionId, pending }, true);
    }

    /**
     * Resume an `awaiting-input` session with the user's answers. Returns
     * null (and writes nothing) when the session is missing or not awaiting
     * input — callers map that to 404/409.
     */
    async resolvePendingInput(workspaceId: string, sessionId: string, input: RalphHumanInput): Promise<RalphSessionRecord | null> {
        return this.run({ op: 'resolvePendingInput', ws: workspaceId, sid: sessionId, input }, true);
    }

    /**
     * End an `awaiting-input` session at the user's request (`USER_STOPPED`).
     * Returns null (and writes nothing) when the session is missing or not
     * awaiting input.
     */
    async stopAwaitingSession(workspaceId: string, sessionId: string, nowIso?: string): Promise<RalphSessionRecord | null> {
        return this.run({ op: 'stopAwaitingSession', ws: workspaceId, sid: sessionId, nowIso }, true);
    }

    /** Append a `## Human input — <ts>` section to `progress.md`. */
    async appendHumanInputSection(
        workspaceId: string,
        sessionId: string,
        input: RalphHumanInput,
        request?: RalphInputRequest,
    ): Promise<void> {
        await this.run({ op: 'appendHumanInputSection', ws: workspaceId, sid: sessionId, input, request });
    }

    /**
     * Set an existing session's iteration cap to an absolute value; leaves
     * phase and terminal markers alone. Throws if the session does not exist.
     */
    async setMaxIterations(workspaceId: string, sessionId: string, value: number, nowIso?: string): Promise<RalphSessionRecord> {
        return this.run({ op: 'setMaxIterations', ws: workspaceId, sid: sessionId, value, nowIso }, true);
    }

    /** Append a "Max iterations changed at <ts> — <old> -> <new>" line to `progress.md`. */
    async appendMaxIterationsMarker(
        workspaceId: string,
        sessionId: string,
        previousMax: number,
        newMax: number,
        nowIso?: string,
    ): Promise<void> {
        await this.run({ op: 'appendMaxIterationsMarker', ws: workspaceId, sid: sessionId, previousMax, newMax, nowIso });
    }

    /**
     * Extend an existing session's iteration cap and reset it to `executing`.
     * Throws if the session does not exist.
     */
    async extendSession(workspaceId: string, sessionId: string, addBy: number, nowIso?: string): Promise<RalphSessionRecord> {
        return this.run({ op: 'extendSession', ws: workspaceId, sid: sessionId, addBy, nowIso }, true);
    }

    /**
     * Start a new loop inside a session that completed with `RALPH_COMPLETE`
     * and append its banner to `progress.md`. Throws with `statusCode: 404`
     * when the session is missing, `409` when it is not eligible.
     */
    async startNewLoop(
        workspaceId: string,
        sessionId: string,
        newGoal: string,
        additionalIterations: number,
        nowIso?: string,
    ): Promise<RalphSessionRecord> {
        return this.run({
            op: 'startNewLoop', ws: workspaceId, sid: sessionId, goal: newGoal, additionalIterations, nowIso,
        }, true);
    }

    /** Append a "Loop continued at <ts> — extending to <newMax>" banner (idempotent on the last 1 KB). */
    async appendContinuationMarker(workspaceId: string, sessionId: string, newMax: number, nowIso?: string): Promise<void> {
        await this.run({ op: 'appendContinuationMarker', ws: workspaceId, sid: sessionId, newMax, nowIso });
    }

    /** Append a "Session resumed at <ts> — picking up from iteration <N>" banner (idempotent). */
    async appendResumeMarker(workspaceId: string, sessionId: string, lastIteration: number, nowIso?: string): Promise<void> {
        await this.run({ op: 'appendResumeMarker', ws: workspaceId, sid: sessionId, lastIteration, nowIso });
    }

    /** Append a final-check section (raw Markdown, trimmed) to `progress.md`. */
    async appendFinalCheckSection(workspaceId: string, sessionId: string, content: string): Promise<void> {
        await this.run({ op: 'appendFinalCheckSection', ws: workspaceId, sid: sessionId, content });
    }

    /** Add or update a `RalphFinalCheckRecord` in `session.json`. */
    async upsertFinalCheckRecord(
        workspaceId: string,
        sessionId: string,
        checkIndex: number,
        partial: Partial<RalphFinalCheckRecord> & Pick<RalphFinalCheckRecord, 'status'>,
    ): Promise<RalphSessionRecord> {
        return this.run({ op: 'upsertFinalCheckRecord', ws: workspaceId, sid: sessionId, checkIndex, partial }, true);
    }

    /** Add or update a `RalphSubmitRecord` in `session.json`. */
    async upsertSubmitRecord(
        workspaceId: string,
        sessionId: string,
        submitIndex: number,
        partial: Partial<RalphSubmitRecord> & Pick<RalphSubmitRecord, 'status'>,
    ): Promise<RalphSessionRecord> {
        return this.run({ op: 'upsertSubmitRecord', ws: workspaceId, sid: sessionId, submitIndex, partial }, true);
    }

    /**
     * Record one finished iteration in `session.json`: phase (`executing`
     * while continuing, `awaiting-input` on RALPH_NEEDS_INPUT, else
     * `complete` with a terminal reason) and its `iterations[]` entry.
     */
    async recordIterationOutcome(
        workspaceId: string,
        sessionId: string,
        input: RecordIterationOutcomeInput,
    ): Promise<RalphSessionRecord> {
        return this.run({ op: 'recordIterationOutcome', ws: workspaceId, sid: sessionId, input }, true);
    }
}
