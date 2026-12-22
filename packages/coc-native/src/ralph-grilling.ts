/**
 * The Ralph grilling state, run natively (`rust/core/src/ralph/grilling.rs`):
 * the interview's `grilling.json` beside the session record, the synthesized
 * `## Goal` artifact under the workspace's managed `notes/Plans`, and the
 * admission, reconcile and projection decisions around them.
 *
 * Was coc `server/ralph/grilling-state.ts`; the store class and the text
 * helpers keep its names and shapes. coc keeps the queue admission glue
 * (locks, the process store, the payload) and calls the three operations
 * below. `resolveRalphExecutionOwner` was coc `server/ralph/ralph-execution-owner.ts`.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';

/** The slice of the addon this capability needs. */
export interface NativeRalphGrillingAddon {
    ralphGrillingIsValidGoal: typeof Bindings.ralphGrillingIsValidGoal;
    ralphGrillingGoalRevision: typeof Bindings.ralphGrillingGoalRevision;
    ralphGrillingExtractGoalSpec: typeof Bindings.ralphGrillingExtractGoalSpec;
    ralphGrillingGoalPath: typeof Bindings.ralphGrillingGoalPath;
    ralphGrillingRun: typeof Bindings.ralphGrillingRun;
}

const ADDON_FUNCTIONS: readonly (keyof NativeRalphGrillingAddon)[] = [
    'ralphGrillingIsValidGoal',
    'ralphGrillingGoalRevision',
    'ralphGrillingExtractGoalSpec',
    'ralphGrillingGoalPath',
    'ralphGrillingRun',
];

let cached: NativeRalphGrillingAddon | undefined;

/** Required capability; a missing or stale addon is a hard error. */
export function loadNativeRalphGrilling(): NativeRalphGrillingAddon {
    if (cached) return cached;
    const addon = loadNativeAddon() as Record<string, unknown> | null;
    if (addon && ADDON_FUNCTIONS.every(name => typeof addon[name] === 'function')) {
        return (cached = addon as unknown as NativeRalphGrillingAddon);
    }
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the Ralph grilling capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

export interface RalphGoalReadiness {
    path: string;
    revision: string;
    turnIndex: number;
}

export interface RalphGrillingState {
    workspaceId: string;
    sessionId: string;
    processId: string;
    goal?: RalphGoalReadiness;
    synthesisTurnIndex?: number;
    start?: {
        taskId: string;
        goalSpec: string;
        status: 'admitting' | 'admitted' | 'rejected';
        targetKey?: string;
        execution?: { workspaceId: string; sessionId: string; processId: string; remote: boolean };
    };
}

/** The process fields the reconcile and projection read. */
export interface RalphGrillingProcessView {
    id: string;
    status?: string;
    pendingAskUser?: unknown;
    conversationTurns?: ReadonlyArray<{
        role?: string;
        turnIndex?: number;
        content?: string;
        streaming?: boolean;
        displayOnly?: boolean;
    }>;
}

/** The metadata keys a projection sets over the process metadata. */
export interface RalphGrillingMetadataPatch {
    ralphGoal: RalphGoalReadiness | null;
    ralphApprovedGoalSpec?: string;
    ralphApprovedTargetKey?: string;
    goalFilePath?: string;
    ralphLaunchedSession?: {
        workspaceId: string;
        sessionId: string;
        executionProcessId: string;
        resultDelivery?: { status: 'unavailable' };
    };
}

const UNDEFINED = { $undefined: true };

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

/** Rethrows a tagged native failure as the error the TypeScript threw. */
function rethrow(err: unknown): never {
    const message = err instanceof Error ? err.message : String(err);
    const grilling = /^\[ralph-grilling:(json|zod)\] ([\s\S]*)$/.exec(message);
    if (grilling) {
        // JSON.parse throws the engine's own SyntaxError for the file text.
        if (grilling[1] === 'json') {
            JSON.parse(grilling[2]);
            throw new Error('Ralph grilling state is not valid JSON');
        }
        const error = new Error(grilling[2]) as Error & { issues?: unknown };
        error.name = 'ZodError';
        error.issues = JSON.parse(grilling[2]);
        throw error;
    }
    const store = /^\[ralph-store:([^\]]+)\] ([\s\S]*)$/.exec(message);
    if (!store) throw err;
    const [, tag, text] = store;
    if (tag === 'type') throw new TypeError(text);
    const error = new Error(text) as Error & { code?: string };
    if (tag.startsWith('fs:')) error.code = tag.slice(3);
    throw error;
}

async function run<T>(dataDir: string, op: Record<string, unknown>): Promise<T> {
    let raw: string;
    try {
        raw = await loadNativeRalphGrilling().ralphGrillingRun(dataDir, encode(op));
    } catch (err) {
        rethrow(err);
    }
    return restoreUndefined(JSON.parse(raw)) as T;
}

function view(process: RalphGrillingProcessView) {
    return {
        id: process.id,
        status: process.status,
        pendingAskUser: !!process.pendingAskUser,
        conversationTurns: process.conversationTurns?.map(turn => ({
            role: turn.role, turnIndex: turn.turnIndex, content: turn.content,
            streaming: turn.streaming, displayOnly: turn.displayOnly,
        })),
    };
}

/** Separate from the execution journal's completion receipt and iteration state. */
export class RalphGrillingStore {
    constructor(private readonly dataDir: string) {}

    goalPath(workspaceId: string, sessionId: string): string {
        try {
            return loadNativeRalphGrilling().ralphGrillingGoalPath(this.dataDir, workspaceId, sessionId);
        } catch (err) {
            rethrow(err);
        }
    }

    async read(workspaceId: string, sessionId: string): Promise<RalphGrillingState | undefined> {
        return run(this.dataDir, { op: 'read', ws: workspaceId, sid: sessionId });
    }

    async write(state: RalphGrillingState): Promise<void> {
        await run(this.dataDir, { op: 'write', state });
    }

    async validatedGoal(state: RalphGrillingState): Promise<string | undefined> {
        return run(this.dataDir, { op: 'validatedGoal', state });
    }
}

export function isValidRalphGoal(text: string): boolean {
    return loadNativeRalphGrilling().ralphGrillingIsValidGoal(text);
}

export function goalRevision(text: string): string {
    return loadNativeRalphGrilling().ralphGrillingGoalRevision(text);
}

/** The final `## Goal` spec in a grilling reply (fenced or bare), or undefined while it is still asking. */
export function extractGoalSpecFromGrillingResponse(responseText: string | undefined): string | undefined {
    return loadNativeRalphGrilling().ralphGrillingExtractGoalSpec(responseText) ?? undefined;
}

/**
 * The session half of queue admission: identity, ownership and Start
 * checks. `fresh` asks the caller to create the session record and the
 * state; `directive` is the line the interview prompt must carry.
 */
export async function admitRalphGrilling(dataDir: string, input: {
    workspaceId: string;
    sessionId: string;
    processId: string;
}): Promise<{ fresh: boolean; directive: string }> {
    return run(dataDir, { op: 'admit', ws: input.workspaceId, sid: input.sessionId, processId: input.processId });
}

/**
 * Persists only a finished synthesis, never an interview turn or pending
 * question. `patch` (null: no update) is the metadata the caller spreads
 * over the process metadata.
 */
export async function reconcileRalphGrillingGoal(dataDir: string, input: {
    workspaceId: string;
    sessionId: string;
    process: RalphGrillingProcessView;
}): Promise<{ state: RalphGrillingState | undefined; patch: { ralphGoal: RalphGoalReadiness | null; goalFilePath?: string } | null }> {
    return run(dataDir, { op: 'reconcile', ws: input.workspaceId, sid: input.sessionId, process: view(input.process) });
}

/** Read-only projection: the metadata keys to set, or undefined to leave the process as it is. */
export async function projectRalphGrillingState(dataDir: string, input: {
    workspaceId: string;
    sessionId: string;
    process: RalphGrillingProcessView;
}): Promise<RalphGrillingMetadataPatch | undefined> {
    const patch = await run<RalphGrillingMetadataPatch | null>(dataDir, {
        op: 'project', ws: input.workspaceId, sid: input.sessionId, process: view(input.process),
    });
    return patch ?? undefined;
}

/** The actual local (workspace, session) owning a tracked Ralph delegation's execution. */
export interface RalphExecutionOwner {
    workspaceId: string;
    sessionId: string;
}

/**
 * Resolves the durable execution owner for a delegated child that carries a
 * Ralph `sessionId`. An accepted grill can admit the goal under a different
 * local owner (same-server cross-workspace) — the grilling store's `start.execution`
 * pointer, when present, is authoritative over the child's recorded identity.
 * Returns `undefined` when the resolved owner is remote: remote execution keeps
 * the explicit "unavailable" boundary rather than being treated as a local owner.
 *
 * Callers are responsible for skipping child identities with a `serverId`
 * (cross-server origin) before calling this — it only disambiguates same-server
 * cross-workspace execution pointers, not cross-server routing.
 */
export async function resolveRalphExecutionOwner(
    dataDir: string | undefined,
    child: { workspaceId: string; sessionId?: string },
): Promise<RalphExecutionOwner | undefined> {
    if (!child.sessionId) return undefined;
    if (!dataDir) return { workspaceId: child.workspaceId, sessionId: child.sessionId };
    return run(dataDir, { op: 'executionOwner', ws: child.workspaceId, sid: child.sessionId });
}
