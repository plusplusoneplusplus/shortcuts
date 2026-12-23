/**
 * The notes sync engine's native kernels.
 *
 * - Planners: the mirror copy's decisions and the reconcile's union merge,
 *   pure functions over inputs the engine has already read. Pinned by
 *   `rust/core/tests/fixtures/sync_mirror/golden.json`.
 * - Reconcile: the baseline and resolution markers, the reconcile
 *   predicates, the tree reads, the merge write-back and the commit messages.
 * - Conflicts: the textual merge, the AI prompt and the answer checks.
 * - Git: every command the mirror runs and how its answer is read
 *   ({@link runSyncGit}).
 *
 * - A whole sync in order: the lock, the copies, the merges and the push
 *   ({@link runNotesSync}).
 *
 * Reconcile, conflicts and git are pinned by
 * `rust/core/tests/fixtures/sync_reconcile/golden.json`, whole syncs by
 * `sync_run/golden.json`. The engine (`packages/coc/src/server/sync/`) keeps
 * the timer, the status object, the logger and the AI call. There is no
 * JavaScript fallback.
 *
 * These shapes alias `native-bindings.ts`, generated from the `#[napi]` items
 * in `rust/napi/src/notes_sync.rs`.
 */

import * as path from 'path';

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import type { NativeAddonStatus } from './types';

export type NativeSyncNameFolding = Bindings.SyncNameFolding;
export type NativeSyncTreeEntry = Bindings.SyncTreeEntry;
export type NativeSyncMirrorPlanInput = Bindings.SyncMirrorPlanInput;
export type NativeSyncTreeFile = Bindings.SyncTreeFile;

/** One mirror step; paths are root-relative, `/`-separated, `''` for the root. */
export type NativeSyncMirrorOp =
    | { kind: 'mkdir'; path: string }
    | { kind: 'remove'; path: string; recursive: boolean }
    | { kind: 'copy'; path: string; src: string; compare: boolean };

export type NativeSyncMergeOutcome =
    | 'identical'
    | 'addedFromLocal'
    | 'keptFromRemote'
    | 'combined'
    | 'keptBothBinary';

export interface NativeSyncMergeEntry {
    path: string;
    outcome: NativeSyncMergeOutcome;
    localVariantPath?: string;
}

export interface NativeSyncMergePlan {
    entries: NativeSyncMergeEntry[];
    counts: Record<NativeSyncMergeOutcome, number>;
    combined: string[];
    flagged: string[];
}

const FUNCTIONS = [
    'planSyncMirror',
    'planSyncUnionMerge',
    'syncReadReconcileMarker',
    'syncWriteReconcileMarker',
    'syncReadResolutionMarker',
    'syncWriteResolutionMarker',
    'syncIsUnrelatedHistoriesError',
    'syncShouldReconcile',
    'syncReconcileCommitMessage',
    'syncSummarizeMergePlan',
    'syncResolutionCommitMessage',
    'syncResolutionStrategyLabel',
    'syncBuildConflictBlob',
    'syncIsNotesTreeNonEmpty',
    'syncScanTree',
    'syncWriteMergePlan',
    'syncResolveConflictSimple',
    'syncConflictPrompt',
    'syncFinishAiResolution',
    'syncGitRun',
    'syncRunStart',
] as const;

/** The exact addon slice the notes sync capability requires. */
export type NativeNotesSyncAddon = { [K in (typeof FUNCTIONS)[number]]: (typeof Bindings)[K] };

function isNotesSyncAddon(addon: unknown): addon is NativeNotesSyncAddon {
    const candidate = addon as NativeNotesSyncAddon | null;
    return !!candidate && FUNCTIONS.every(name => typeof candidate[name] === 'function');
}

/**
 * Load the notes sync capability.
 *
 * Throws {@link NativeAddonLoadError} for a missing, unloadable, or
 * capability-stale binary.
 */
export function loadNativeNotesSync(): NativeNotesSyncAddon {
    const addon = loadNativeAddon();
    if (isNotesSyncAddon(addon)) return addon;
    const { binaryPath } = nativeAddonStatus();
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${binaryPath} loaded but does not export the notes sync capability.\n` +
            'The binary predates it — rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/** Whether the capability is usable, and why not. Never throws. */
export function nativeNotesSyncStatus(): NativeAddonStatus {
    const status = nativeAddonStatus();
    if (!status.loaded) return status;
    if (isNotesSyncAddon(loadNativeAddon())) return status;
    return {
        loaded: false,
        binaryPath: status.binaryPath,
        reason: `${status.binaryPath} does not export the notes sync capability`,
    };
}

/** Plan a mirror copy of one tree snapshot over another. */
export function planSyncMirror(input: NativeSyncMirrorPlanInput): NativeSyncMirrorOp[] {
    return loadNativeNotesSync().planSyncMirror(input) as NativeSyncMirrorOp[];
}

/** Plan the reconcile's union merge of two trees keyed by POSIX path. */
export function planSyncUnionMerge(
    local: ReadonlyMap<string, Buffer>,
    remote: ReadonlyMap<string, Buffer>,
): NativeSyncMergePlan {
    const files = (tree: ReadonlyMap<string, Buffer>): NativeSyncTreeFile[] =>
        [...tree].map(([path, bytes]) => ({ path, bytes }));
    const plan = loadNativeNotesSync().planSyncUnionMerge(files(local), files(remote));
    return {
        entries: plan.entries.map(e => {
            const entry: NativeSyncMergeEntry = { path: e.path, outcome: e.outcome as NativeSyncMergeOutcome };
            if (e.localVariantPath !== undefined && e.localVariantPath !== null) {
                entry.localVariantPath = e.localVariantPath;
            }
            return entry;
        }),
        counts: { ...plan.counts },
        combined: plan.combined,
        flagged: plan.flagged,
    };
}

// ── Reconcile ───────────────────────────────────────────────────────────────

/** Reconcile marker filename, inside the sync repo's `.git` (never committed). */
export const SYNC_RECONCILE_MARKER_NAME = 'coc-reconciled.json';

/** Current reconcile marker schema version. */
export const SYNC_RECONCILE_MARKER_VERSION = 1;

/** Last-resolution marker filename, inside the sync repo's `.git`. */
export const SYNC_RESOLUTION_MARKER_NAME = 'coc-last-resolution.json';

/** Conflict-marker label for the side that came from this device. */
export const SYNC_LOCAL_CONFLICT_LABEL = 'local (this device)';

/** Conflict-marker label for the side that was already on the remote. */
export const SYNC_REMOTE_CONFLICT_LABEL = 'remote';

/** A binary both sides changed, and where this device's version was parked. */
export interface NativeSyncFlaggedBinary {
    path: string;
    localVariantPath: string;
}

/** What the union merge did, in the terms the user is told it in. */
export interface NativeSyncReconcileSummary {
    counts: Record<NativeSyncMergeOutcome, number>;
    /** How many notes the merged tree holds in total. */
    total: number;
    combined: string[];
    flagged: NativeSyncFlaggedBinary[];
    /** Tag holding the remote's pre-merge state, or null when nothing was pushed. */
    backupTag: string | null;
}

/** The merge summary plus where it landed — what a status consumer renders. */
export interface NativeSyncReconcileReport extends NativeSyncReconcileSummary {
    mergedCommit: string;
    reconciledAt: string;
}

/**
 * The baseline record: its presence retires reconcile and unlocks
 * steady-state mirror deletes.
 */
export interface NativeSyncReconcileMarker {
    version: number;
    mergedCommit: string;
    reconciledAt: string;
    /** What the union merge did, when a merge established the baseline. */
    report?: NativeSyncReconcileSummary;
}

/** How a conflicted note was resolved in a steady-state tick. */
export type NativeSyncResolutionStrategy = 'ai' | 'simple' | 'keptRemoteFallback';

export interface NativeSyncResolvedFile {
    path: string;
    strategy: NativeSyncResolutionStrategy;
}

/** What a steady-state tick's auto-merge did. */
export interface NativeSyncResolutionReport {
    resolvedAt: string;
    files: NativeSyncResolvedFile[];
    commit: string;
}

/** Absolute path of the reconcile marker for a sync repo. */
export function syncReconcileMarkerPath(syncRepoDir: string): string {
    return path.join(syncRepoDir, '.git', SYNC_RECONCILE_MARKER_NAME);
}

/** Absolute path of the last-resolution marker for a sync repo. */
export function syncResolutionMarkerPath(syncRepoDir: string): string {
    return path.join(syncRepoDir, '.git', SYNC_RESOLUTION_MARKER_NAME);
}

/**
 * Read the reconcile marker, or null when reconcile has not (verifiably) run.
 * Missing, unreadable, malformed and wrong-shaped all read as null; an
 * unusable report drops on its own and keeps the baseline.
 */
export async function readSyncReconcileMarker(syncRepoDir: string): Promise<NativeSyncReconcileMarker | null> {
    // JSON text, so the stored report's lists keep their keys and order.
    const text = await loadNativeNotesSync().syncReadReconcileMarker(syncRepoDir);
    return text == null ? null : (JSON.parse(text) as NativeSyncReconcileMarker);
}

/** Persist the reconcile marker (temp file + rename). */
export async function writeSyncReconcileMarker(syncRepoDir: string, marker: NativeSyncReconcileMarker): Promise<void> {
    const { report } = marker;
    await loadNativeNotesSync().syncWriteReconcileMarker(syncRepoDir, {
        ...marker,
        report: report && { ...report, backupTag: report.backupTag ?? undefined },
    });
}

/** Read the last-resolution marker, or null when absent or untrustworthy. */
export async function readSyncResolutionMarker(syncRepoDir: string): Promise<NativeSyncResolutionReport | null> {
    const report = await loadNativeNotesSync().syncReadResolutionMarker(syncRepoDir);
    if (report == null) return null;
    return {
        resolvedAt: report.resolvedAt,
        files: report.files.map(f => ({ path: f.path, strategy: f.strategy as NativeSyncResolutionStrategy })),
        commit: report.commit,
    };
}

/** Persist the last-resolution marker (temp file + rename). */
export async function writeSyncResolutionMarker(syncRepoDir: string, report: NativeSyncResolutionReport): Promise<void> {
    await loadNativeNotesSync().syncWriteResolutionMarker(syncRepoDir, report);
}

/** Whether a failed `git pull` is git declining to merge unrelated histories. */
export function isUnrelatedHistoriesError(message: string): boolean {
    return loadNativeNotesSync().syncIsUnrelatedHistoriesError(message);
}

/** Whether a tick enters reconcile: no marker, local notes, and a remote with commits. */
export function shouldReconcileSync(opts: {
    markerPresent: boolean;
    localTreeNonEmpty: boolean;
    remoteHasCommits: boolean;
}): boolean {
    return loadNativeNotesSync().syncShouldReconcile(opts.markerPresent, opts.localTreeNonEmpty, opts.remoteHasCommits);
}

/** Whether `dir` holds at least one syncable entry at any depth. */
export async function isNotesTreeNonEmpty(dir: string, ignore?: ReadonlySet<string>): Promise<boolean> {
    return loadNativeNotesSync().syncIsNotesTreeNonEmpty(dir, ignore ? [...ignore] : []);
}

/**
 * Every regular file under `dir`, keyed by `/`-separated relative path.
 * Ignored names are skipped at every depth; a missing directory is empty.
 */
export async function scanSyncTree(dir: string, ignore?: ReadonlySet<string>): Promise<Map<string, Buffer>> {
    const files = await loadNativeNotesSync().syncScanTree(dir, ignore ? [...ignore] : []);
    return new Map(files.map(f => [f.path, f.bytes]));
}

/** The message for the reconcile's single squashed commit. */
export function syncReconcileCommitMessage(opts: {
    localCount: number;
    remoteCount: number;
    plan: NativeSyncMergePlan;
}): string {
    return loadNativeNotesSync().syncReconcileCommitMessage(opts.localCount, opts.remoteCount, opts.plan);
}

/** Boil a plan down to what gets reported. */
export function summarizeSyncMergePlan(plan: NativeSyncMergePlan, backupTag: string | null): NativeSyncReconcileSummary {
    const s = loadNativeNotesSync().syncSummarizeMergePlan(plan, backupTag ?? undefined);
    return {
        counts: {
            identical: s.counts.identical,
            addedFromLocal: s.counts.addedFromLocal,
            keptFromRemote: s.counts.keptFromRemote,
            combined: s.counts.combined,
            keptBothBinary: s.counts.keptBothBinary,
        },
        total: s.total,
        combined: s.combined,
        flagged: s.flagged.map(f => ({ path: f.path, localVariantPath: f.localVariantPath })),
        backupTag: s.backupTag ?? null,
    };
}

/** The full report a marker carries, or null when no merge established it. */
export function syncReconcileReport(marker: NativeSyncReconcileMarker | null): NativeSyncReconcileReport | null {
    if (!marker?.report) return null;
    return { ...marker.report, mergedCommit: marker.mergedCommit, reconciledAt: marker.reconciledAt };
}

/** How a strategy reads in the commit body and the UI. */
export function syncResolutionStrategyLabel(strategy: NativeSyncResolutionStrategy): string {
    return loadNativeNotesSync().syncResolutionStrategyLabel(strategy);
}

/** The message for a steady-state resolution commit. */
export function syncResolutionCommitMessage(files: readonly NativeSyncResolvedFile[]): string {
    return loadNativeNotesSync().syncResolutionCommitMessage([...files]);
}

/** Wrap two versions of a text in add/add markers: local ours, remote theirs. */
export function buildSyncConflictBlob(localText: string, remoteText: string): string {
    return loadNativeNotesSync().syncBuildConflictBlob(localText, remoteText);
}

/** Resolves an add/add conflict blob into final file content. Must not throw. */
export type NativeSyncConflictResolver = (filePath: string, conflictBlob: string) => Promise<string>;

export interface ApplySyncMergePlanOptions {
    /** Directory the merged tree is written into (the sync repo working tree). */
    destDir: string;
    plan: NativeSyncMergePlan;
    local: ReadonlyMap<string, Buffer>;
    remote: ReadonlyMap<string, Buffer>;
    /** Called once per `combined` path, in plan order. */
    resolveText: NativeSyncConflictResolver;
}

/**
 * Write a plan's merged tree into `destDir`: every entry materialized, files
 * already right left alone, nothing deleted. Returns the paths written,
 * sorted.
 *
 * The `combined` texts are resolved first, in plan order. A resolver that
 * throws still gets the entries before its path written, as the old
 * interleaved loop did, and the error is rethrown.
 */
export async function applySyncMergePlan(opts: ApplySyncMergePlanOptions): Promise<{ written: string[] }> {
    const { destDir, plan, local, remote, resolveText } = opts;
    const resolved: Bindings.SyncResolvedText[] = [];
    let end = plan.entries.length;
    let failure: { error: unknown } | null = null;
    for (const [index, entry] of plan.entries.entries()) {
        if (entry.outcome !== 'combined') continue;
        const blob = buildSyncConflictBlob(local.get(entry.path)!.toString('utf8'), remote.get(entry.path)!.toString('utf8'));
        try {
            resolved.push({ path: entry.path, text: await resolveText(entry.path, blob) });
        } catch (error) {
            failure = { error };
            end = index;
            break;
        }
    }
    const files = (tree: ReadonlyMap<string, Buffer>): NativeSyncTreeFile[] =>
        [...tree].map(([p, bytes]) => ({ path: p, bytes }));
    const written = await loadNativeNotesSync().syncWriteMergePlan(
        destDir,
        plan.entries.slice(0, end).map(e => ({ path: e.path, outcome: e.outcome, localVariantPath: e.localVariantPath })),
        files(local),
        files(remote),
        resolved,
    );
    if (failure) throw failure.error;
    return { written };
}

// ── Conflicts ───────────────────────────────────────────────────────────────

/** Keep both sides of every conflict region, deduplicating identical ones. */
export function resolveSyncConflictSimple(content: string): string {
    return loadNativeNotesSync().syncResolveConflictSimple(content);
}

/** What an AI invoker answers; the shape of forge's `AIInvokerResult`. */
export interface NativeSyncAiResult {
    success: boolean;
    response?: string;
    error?: string;
}

/**
 * Resolve merge conflicts with AI: send the conflict prompt, and accept a
 * non-blank answer free of conflict markers (code fences stripped).
 *
 * @throws the invoker's rejection, its error, or why the answer was refused
 */
export async function resolveSyncConflictWithAI(
    invoke: (prompt: string) => Promise<NativeSyncAiResult>,
    fileName: string,
    content: string,
): Promise<string> {
    const native = loadNativeNotesSync();
    const result = await invoke(native.syncConflictPrompt(fileName, content));
    const checked = native.syncFinishAiResolution(
        !!result.success,
        typeof result.response === 'string' ? result.response : undefined,
        typeof result.error === 'string' ? result.error : undefined,
    );
    if (checked.error != null) throw new Error(checked.error);
    return checked.resolved ?? '';
}

// ── Git ─────────────────────────────────────────────────────────────────────

export type NativeSyncGitOp = Bindings.SyncGitOp;
export type NativeSyncGitAnswer = Bindings.SyncGitAnswer;

/**
 * Run one git operation in the sync mirror at `dir`: the commands the old
 * `SyncGitRepository` method ran, on the repository's `execGitAsync` route
 * (120 s and 10 MiB per command), with its rules for reading git's answer.
 * Rejects with `git <args> failed: <stderr>`.
 */
export function runSyncGit(dir: string, op: NativeSyncGitOp): Promise<NativeSyncGitAnswer> {
    return loadNativeNotesSync().syncGitRun(dir, op);
}

// ── A whole sync ────────────────────────────────────────────────────────────

export type NativeNotesSyncOptions = Omit<Bindings.SyncRunOptions, 'hasAi'>;

/** The `SyncStatus` fields a sync changes. */
export interface NativeNotesSyncStatus {
    inProgress: boolean;
    lastSyncTime: string | null;
    lastError: string | null;
    reconcileInProgress: boolean;
    reconcileReport: NativeSyncReconcileReport | null;
    pushPending: boolean;
    lastPushError: string | null;
    lastResolution: NativeSyncResolutionReport | null;
}

export interface NativeNotesSyncHandlers {
    log(level: 'info' | 'warn' | 'error', message: string): void;
    /** Called with the fields that changed, as they change. */
    status(changes: Partial<NativeNotesSyncStatus>): void;
    /** Resolves conflicts with AI; without it both sides are kept. */
    resolve?: (prompt: string) => Promise<NativeSyncAiResult>;
}

/**
 * Sync a notes folder with its Git remote once. A sync that fails ends with
 * `lastError` set, and one whose mirror is locked by another process is
 * skipped with a warning; the promise rejects only when the native side is
 * missing or stops unexpectedly.
 */
export async function runNotesSync(options: NativeNotesSyncOptions, handlers: NativeNotesSyncHandlers): Promise<void> {
    const { resolve } = handlers;
    const run = await loadNativeNotesSync().syncRunStart({ ...options, hasAi: !!resolve });
    for (;;) {
        const step = await run.next();
        if (step.kind === 'done') return;
        if (step.kind === 'log') {
            handlers.log(step.level as 'info' | 'warn' | 'error', step.message ?? '');
        } else if (step.kind === 'status') {
            handlers.status(JSON.parse(step.status ?? '{}') as Partial<NativeNotesSyncStatus>);
        } else if (step.kind === 'resolve') {
            run.answer(await askResolver(resolve, step.prompt ?? ''));
        }
    }
}

async function askResolver(resolve: NativeNotesSyncHandlers['resolve'], prompt: string): Promise<Bindings.SyncRunAnswer> {
    try {
        if (!resolve) throw new Error('no AI resolver');
        const result = await resolve(prompt);
        return {
            success: !!result.success,
            response: typeof result.response === 'string' ? result.response : undefined,
            error: typeof result.error === 'string' ? result.error : undefined,
        };
    } catch (err) {
        return { success: false, thrown: String(err) };
    }
}
