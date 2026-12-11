/**
 * Persistence for PR diff classification results in the SQLite `documents`
 * table. One `pr-classifications` record per (storage scope, pr, headSha), and
 * a `pr-classification-pending` marker while a classification task is in
 * flight. The workspace id is the PR storage id (the origin id when
 * origin-scoped); the record id is `<prId>_<headSha>` (prefixed with the repo
 * id when not origin-scoped).
 *
 * Legacy JSON files (`~/.coc/repos/<storageId>/classifications/<key>.json` and
 * `.json.pending`, including pre-origin workspace files) are imported on first
 * access to a PR head, newest wins, and then deleted.
 */

import * as fs from 'fs';
import * as path from 'path';
import type { NativeDatabase } from '@plusplusoneplusplus/coc-native';
import { getRepoDataPath } from '../paths';
import { DocumentCollection } from '../storage/document-collection';
import {
    isPullRequestOriginScoped,
    resolvePullRequestLegacyScopes,
    resolvePullRequestStorageId,
    type PullRequestStorageScopeInput,
} from './pr-origin-scope';
import type {
    CriticalCallPathFrame,
    CriticalHunkMetadata,
    CriticalUsageEntry,
    DiffClassificationResult,
    HunkCategory,
    HunkClassification,
    HunkIntensity,
} from '@plusplusoneplusplus/coc-client';

// ============================================================================
// Types
// ============================================================================

/** Marker payload describing a classification task currently in flight. */
export interface ClassificationPending {
    processId: string;
    startedAt: string;
}

/** Stored payload for a completed classification. */
export interface ClassificationRecord {
    result: DiffClassificationResult;
    processId?: string;
    createdAt: string;
    headSha: string;
}

/** Where classifications are stored: the process store's database plus the data dir holding legacy files. */
export interface ClassificationStorage {
    dataDir: string;
    db: NativeDatabase;
}

export interface ClassificationPaths {
    /** Absolute path to the legacy completed `.json` file. */
    resultPath: string;
    /** Absolute path to the legacy `.pending` marker file. */
    pendingPath: string;
    /** Directory containing the legacy classification files for this workspace. */
    dir: string;
}

export const CLASSIFICATIONS_COLLECTION = 'pr-classifications';
export const CLASSIFICATION_PENDING_COLLECTION = 'pr-classification-pending';

export interface ClassificationWriteOptions {
    processId?: string;
    createdAt?: string;
    storageScope?: PullRequestStorageScopeInput;
}

export interface ClassificationPendingOptions {
    startedAt?: string;
    storageScope?: PullRequestStorageScopeInput;
}

// ============================================================================
// Path helpers
// ============================================================================

const VALID_CATEGORIES: readonly HunkCategory[] = ['logic', 'mechanical', 'test', 'simple', 'generated'];
const VALID_INTENSITIES: readonly HunkIntensity[] = ['high', 'low'];

/** Replace filesystem-unsafe characters with `_`. */
function sanitizeKeyPart(part: string): string {
    return part.replace(/[^A-Za-z0-9._-]/g, '_');
}

/** Resolve the legacy file paths for a single (workspace, repo, pr, headSha) tuple. */
export function legacyClassificationPaths(
    dataDir: string,
    workspaceId: string,
    repoId: string,
    prId: string,
    headSha: string,
    scope?: PullRequestStorageScopeInput,
): ClassificationPaths {
    const storageId = resolvePullRequestStorageId(workspaceId, scope);
    const dir = getRepoDataPath(dataDir, storageId, 'classifications');
    const base = isPullRequestOriginScoped(workspaceId, scope)
        ? `${sanitizeKeyPart(prId)}_${sanitizeKeyPart(headSha)}`
        : `${sanitizeKeyPart(repoId)}_${sanitizeKeyPart(prId)}_${sanitizeKeyPart(headSha)}`;
    const resultPath = path.join(dir, `${base}.json`);
    const pendingPath = path.join(dir, `${base}.json.pending`);
    return { resultPath, pendingPath, dir };
}

function normalizeClassificationRecord(
    parsed: Partial<ClassificationRecord> | undefined,
    headSha: string,
): ClassificationRecord | undefined {
    if (!parsed || !parsed.result || !Array.isArray(parsed.result.classifications)) {
        return undefined;
    }
    return {
        result: parsed.result,
        processId: typeof parsed.processId === 'string' ? parsed.processId : undefined,
        createdAt: typeof parsed.createdAt === 'string' ? parsed.createdAt : new Date(0).toISOString(),
        headSha: typeof parsed.headSha === 'string' ? parsed.headSha : headSha,
    };
}

function readClassificationFile(filePath: string, headSha: string): ClassificationRecord | undefined {
    try {
        const raw = fs.readFileSync(filePath, 'utf-8');
        return normalizeClassificationRecord(JSON.parse(raw) as Partial<ClassificationRecord>, headSha);
    } catch {
        return undefined;
    }
}

function readPendingFile(pendingPath: string): ClassificationPending | undefined {
    try {
        const parsed = JSON.parse(fs.readFileSync(pendingPath, 'utf-8'));
        if (parsed && typeof parsed.processId === 'string' && typeof parsed.startedAt === 'string') {
            return parsed as ClassificationPending;
        }
    } catch {
        /* missing or unreadable */
    }
    return undefined;
}

function removeFile(filePath: string): void {
    try {
        fs.unlinkSync(filePath);
    } catch {
        /* ok */
    }
}

interface ClassificationKey {
    storageId: string;
    id: string;
}

function classificationKey(
    workspaceId: string,
    repoId: string,
    prId: string,
    headSha: string,
    scope?: PullRequestStorageScopeInput,
): ClassificationKey {
    const storageId = resolvePullRequestStorageId(workspaceId, scope);
    const id = isPullRequestOriginScoped(workspaceId, scope)
        ? `${sanitizeKeyPart(prId)}_${sanitizeKeyPart(headSha)}`
        : `${sanitizeKeyPart(repoId)}_${sanitizeKeyPart(prId)}_${sanitizeKeyPart(headSha)}`;
    return { storageId, id };
}

function collections(storage: ClassificationStorage) {
    return {
        records: new DocumentCollection<ClassificationRecord>(storage.db, CLASSIFICATIONS_COLLECTION),
        pending: new DocumentCollection<ClassificationPending>(storage.db, CLASSIFICATION_PENDING_COLLECTION),
    };
}

/** Every legacy file location for a key: the scope's own, plus pre-origin scopes when origin-scoped. */
function legacyPaths(
    dataDir: string,
    workspaceId: string,
    repoId: string,
    prId: string,
    headSha: string,
    scope?: PullRequestStorageScopeInput,
): ClassificationPaths[] {
    const own = legacyClassificationPaths(dataDir, workspaceId, repoId, prId, headSha, scope);
    const paths = [own];
    if (isPullRequestOriginScoped(workspaceId, scope)) {
        for (const legacy of resolvePullRequestLegacyScopes(workspaceId, repoId, scope)) {
            const candidate = legacyClassificationPaths(dataDir, legacy.workspaceId, legacy.repoId, prId, headSha);
            if (!paths.some(p => p.resultPath === candidate.resultPath)) paths.push(candidate);
        }
    }
    return paths;
}

/**
 * Fold legacy state for one PR head into its storage key, newest wins: the
 * legacy JSON files, and (when origin-scoped) records still stored under the
 * pre-origin workspace/repo keys. Folded files and legacy records are deleted.
 * A stored result supersedes any pending marker.
 */
function importLegacyClassification(
    storage: ClassificationStorage,
    workspaceId: string,
    repoId: string,
    prId: string,
    headSha: string,
    scope?: PullRequestStorageScopeInput,
): void {
    const paths = legacyPaths(storage.dataDir, workspaceId, repoId, prId, headSha, scope);
    const target = classificationKey(workspaceId, repoId, prId, headSha, scope);
    const legacyKeys = isPullRequestOriginScoped(workspaceId, scope)
        ? resolvePullRequestLegacyScopes(workspaceId, repoId, scope)
            .map(legacy => classificationKey(legacy.workspaceId, legacy.repoId, prId, headSha))
            .filter(key => key.storageId !== target.storageId || key.id !== target.id)
        : [];
    const { records, pending } = collections(storage);
    const hasFiles = paths.some(p => fs.existsSync(p.resultPath) || fs.existsSync(p.pendingPath));
    const hasLegacyRecords = legacyKeys.some(key =>
        records.get(key.storageId, key.id) !== undefined || pending.get(key.storageId, key.id) !== undefined);
    if (!hasFiles && !hasLegacyRecords) return;

    const recordCandidates = [
        ...paths.map(p => readClassificationFile(p.resultPath, headSha)),
        ...legacyKeys.map(key => normalizeClassificationRecord(records.get(key.storageId, key.id), headSha)),
    ];
    const pendingCandidates = [
        ...paths.map(p => readPendingFile(p.pendingPath)),
        ...legacyKeys.map(key => pending.get(key.storageId, key.id)),
    ];
    records.transaction(() => {
        let newestRecord = records.get(target.storageId, target.id);
        let changedRecord = false;
        for (const candidate of recordCandidates) {
            if (candidate && (!newestRecord || candidate.createdAt > newestRecord.createdAt)) {
                newestRecord = candidate;
                changedRecord = true;
            }
        }
        let newestPending = pending.get(target.storageId, target.id);
        let changedPending = false;
        for (const candidate of pendingCandidates) {
            if (candidate && (!newestPending || candidate.startedAt > newestPending.startedAt)) {
                newestPending = candidate;
                changedPending = true;
            }
        }
        if (newestRecord) {
            if (changedRecord) records.put(target.storageId, target.id, newestRecord);
            pending.delete(target.storageId, target.id);
        } else if (newestPending && changedPending) {
            pending.put(target.storageId, target.id, newestPending);
        }
        for (const key of legacyKeys) {
            records.delete(key.storageId, key.id);
            pending.delete(key.storageId, key.id);
        }
    });
    for (const p of paths) {
        removeFile(p.resultPath);
        removeFile(p.pendingPath);
    }
}

// ============================================================================
// Read / Write
// ============================================================================

/** Read the completed classification record, if any. Returns undefined when missing or corrupt. */
export function readClassification(
    storage: ClassificationStorage,
    workspaceId: string,
    repoId: string,
    prId: string,
    headSha: string,
    scope?: PullRequestStorageScopeInput,
): ClassificationRecord | undefined {
    importLegacyClassification(storage, workspaceId, repoId, prId, headSha, scope);
    const { storageId, id } = classificationKey(workspaceId, repoId, prId, headSha, scope);
    return normalizeClassificationRecord(collections(storage).records.get(storageId, id), headSha);
}

/**
 * Write a completed classification, then remove any pending marker.
 * Validates the result before writing — throws if invalid.
 */
export function writeClassification(
    storage: ClassificationStorage,
    workspaceId: string,
    repoId: string,
    prId: string,
    headSha: string,
    result: DiffClassificationResult,
    options?: ClassificationWriteOptions,
): ClassificationRecord {
    const validation = validateClassificationResult(result);
    if (!validation.ok) {
        throw new Error(validation.error);
    }

    const record: ClassificationRecord = {
        result: { classifications: validation.classifications },
        processId: options?.processId,
        createdAt: options?.createdAt ?? new Date().toISOString(),
        headSha,
    };

    const { storageId, id } = classificationKey(workspaceId, repoId, prId, headSha, options?.storageScope);
    const { records, pending } = collections(storage);
    records.transaction(() => {
        records.put(storageId, id, record);
        pending.delete(storageId, id);
    });
    return record;
}

/** Record that a classification task is in flight. */
export function writePending(
    storage: ClassificationStorage,
    workspaceId: string,
    repoId: string,
    prId: string,
    headSha: string,
    processId: string,
    options?: ClassificationPendingOptions,
): ClassificationPending {
    const pending: ClassificationPending = {
        processId,
        startedAt: options?.startedAt ?? new Date().toISOString(),
    };
    const { storageId, id } = classificationKey(workspaceId, repoId, prId, headSha, options?.storageScope);
    collections(storage).pending.put(storageId, id, pending);
    return pending;
}

/** Read the pending marker if present. */
export function readPending(
    storage: ClassificationStorage,
    workspaceId: string,
    repoId: string,
    prId: string,
    headSha: string,
    scope?: PullRequestStorageScopeInput,
): ClassificationPending | undefined {
    importLegacyClassification(storage, workspaceId, repoId, prId, headSha, scope);
    const { storageId, id } = classificationKey(workspaceId, repoId, prId, headSha, scope);
    return collections(storage).pending.get(storageId, id);
}

/** Remove the pending marker (and any legacy marker files). */
export function clearPending(
    storage: ClassificationStorage,
    workspaceId: string,
    repoId: string,
    prId: string,
    headSha: string,
    scope?: PullRequestStorageScopeInput,
): void {
    const { storageId, id } = classificationKey(workspaceId, repoId, prId, headSha, scope);
    const { pending } = collections(storage);
    pending.delete(storageId, id);
    if (isPullRequestOriginScoped(workspaceId, scope)) {
        for (const legacy of resolvePullRequestLegacyScopes(workspaceId, repoId, scope)) {
            const key = classificationKey(legacy.workspaceId, legacy.repoId, prId, headSha);
            pending.delete(key.storageId, key.id);
        }
    }
    for (const p of legacyPaths(storage.dataDir, workspaceId, repoId, prId, headSha, scope)) {
        removeFile(p.pendingPath);
    }
}

// ============================================================================
// Validation
// ============================================================================

export type ClassificationValidation =
    | { ok: true; classifications: HunkClassification[] }
    | { ok: false; error: string };

/**
 * Strict validation of a `DiffClassificationResult`. Returns the typed
 * classifications on success, or a human-readable error message on failure.
 */
export function validateClassificationResult(
    result: unknown,
): ClassificationValidation {
    if (!result || typeof result !== 'object') {
        return { ok: false, error: 'result must be an object' };
    }
    const arr = (result as { classifications?: unknown }).classifications;
    if (!Array.isArray(arr)) {
        return { ok: false, error: 'result.classifications must be an array' };
    }
    if (arr.length === 0) {
        return { ok: false, error: 'result.classifications must contain at least one entry' };
    }

    const out: HunkClassification[] = [];
    for (let i = 0; i < arr.length; i++) {
        const entry = arr[i];
        if (!entry || typeof entry !== 'object') {
            return { ok: false, error: `classifications[${i}] must be an object` };
        }
        const e = entry as Record<string, unknown>;
        if (typeof e.file !== 'string' || e.file.length === 0) {
            return { ok: false, error: `classifications[${i}].file must be a non-empty string` };
        }
        if (typeof e.hunkIndex !== 'number' || !Number.isInteger(e.hunkIndex) || e.hunkIndex < 0) {
            return { ok: false, error: `classifications[${i}].hunkIndex must be a non-negative integer` };
        }
        if (typeof e.category !== 'string' || !VALID_CATEGORIES.includes(e.category as HunkCategory)) {
            return { ok: false, error: `classifications[${i}].category must be one of: ${VALID_CATEGORIES.join(', ')}` };
        }
        const category = e.category as HunkCategory;
        if (typeof e.intensity !== 'string' || !VALID_INTENSITIES.includes(e.intensity as HunkIntensity)) {
            return { ok: false, error: `classifications[${i}].intensity must be one of: ${VALID_INTENSITIES.join(', ')}` };
        }
        if (typeof e.reason !== 'string' || e.reason.length === 0) {
            return { ok: false, error: `classifications[${i}].reason must be a non-empty string` };
        }

        let testFidelityComment: string | undefined;
        if (category === 'test') {
            if (!isNonEmptyString(e.testFidelityComment)) {
                return { ok: false, error: `classifications[${i}].testFidelityComment must be a non-empty string for test hunks` };
            }
            testFidelityComment = e.testFidelityComment;
        } else if (e.testFidelityComment !== undefined) {
            if (!isNonEmptyString(e.testFidelityComment)) {
                return { ok: false, error: `classifications[${i}].testFidelityComment must be a non-empty string when provided` };
            }
            testFidelityComment = e.testFidelityComment;
        }

        let summaryComment: string | undefined;
        if (category === 'logic') {
            if (!isNonEmptyString(e.summaryComment)) {
                return { ok: false, error: `classifications[${i}].summaryComment must be a non-empty string for logic hunks` };
            }
            summaryComment = e.summaryComment;
        } else if (e.summaryComment !== undefined) {
            if (!isNonEmptyString(e.summaryComment)) {
                return { ok: false, error: `classifications[${i}].summaryComment must be a non-empty string when provided` };
            }
            summaryComment = e.summaryComment;
        }

        const criticalValidation = validateCriticalMetadata(e.critical, i);
        if (!criticalValidation.ok) {
            return criticalValidation;
        }

        const classification: HunkClassification = {
            file: e.file,
            hunkIndex: e.hunkIndex,
            category,
            intensity: e.intensity as HunkIntensity,
            reason: e.reason,
        };
        if (testFidelityComment !== undefined) {
            classification.testFidelityComment = testFidelityComment;
        }
        if (summaryComment !== undefined) {
            classification.summaryComment = summaryComment;
        }
        if (criticalValidation.critical !== undefined) {
            classification.critical = criticalValidation.critical;
        }
        out.push(classification);
    }

    return { ok: true, classifications: out };
}

function isNonEmptyString(value: unknown): value is string {
    return typeof value === 'string' && value.trim().length > 0;
}

function validateOptionalLineNumber(value: unknown, fieldPath: string): string | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
        return `${fieldPath} must be a positive integer when provided`;
    }
    return undefined;
}

type CriticalValidation =
    | { ok: true; critical?: CriticalHunkMetadata }
    | { ok: false; error: string };

function validateCriticalMetadata(raw: unknown, classificationIndex: number): CriticalValidation {
    if (raw === undefined) {
        return { ok: true };
    }
    const prefix = `classifications[${classificationIndex}].critical`;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return { ok: false, error: `${prefix} must be an object when provided` };
    }
    const c = raw as Record<string, unknown>;
    if (!isNonEmptyString(c.label)) {
        return { ok: false, error: `${prefix}.label must be a non-empty string` };
    }
    if (!isNonEmptyString(c.impactSummary)) {
        return { ok: false, error: `${prefix}.impactSummary must be a non-empty string` };
    }
    if (!Array.isArray(c.usages)) {
        return { ok: false, error: `${prefix}.usages must be an array` };
    }
    if (c.usages.length > 3) {
        return { ok: false, error: `${prefix}.usages must contain at most 3 entries` };
    }
    if (!Array.isArray(c.callPath)) {
        return { ok: false, error: `${prefix}.callPath must be an array` };
    }
    if (c.callPath.length > 4) {
        return { ok: false, error: `${prefix}.callPath must contain at most 4 frames` };
    }
    if (c.usageNotDetermined !== undefined && typeof c.usageNotDetermined !== 'boolean') {
        return { ok: false, error: `${prefix}.usageNotDetermined must be a boolean when provided` };
    }
    if (c.callStackNotDetermined !== undefined && typeof c.callStackNotDetermined !== 'boolean') {
        return { ok: false, error: `${prefix}.callStackNotDetermined must be a boolean when provided` };
    }
    if (c.usages.length === 0 && c.usageNotDetermined !== true) {
        return { ok: false, error: `${prefix}.usages must include evidence or set usageNotDetermined to true` };
    }
    if (c.callPath.length === 0 && c.callStackNotDetermined !== true) {
        return { ok: false, error: `${prefix}.callPath must include evidence or set callStackNotDetermined to true` };
    }

    const usages: CriticalUsageEntry[] = [];
    for (let i = 0; i < c.usages.length; i++) {
        const usage = c.usages[i];
        const usagePath = `${prefix}.usages[${i}]`;
        if (!usage || typeof usage !== 'object' || Array.isArray(usage)) {
            return { ok: false, error: `${usagePath} must be an object` };
        }
        const u = usage as Record<string, unknown>;
        if (!isNonEmptyString(u.file)) {
            return { ok: false, error: `${usagePath}.file must be a non-empty string` };
        }
        if (u.symbol !== undefined && !isNonEmptyString(u.symbol)) {
            return { ok: false, error: `${usagePath}.symbol must be a non-empty string when provided` };
        }
        const lineError = validateOptionalLineNumber(u.line, `${usagePath}.line`);
        if (lineError) {
            return { ok: false, error: lineError };
        }
        const usageLine = typeof u.line === 'number' ? u.line : undefined;
        if (!isNonEmptyString(u.description)) {
            return { ok: false, error: `${usagePath}.description must be a non-empty string` };
        }
        usages.push({
            file: u.file,
            ...(u.symbol !== undefined ? { symbol: u.symbol } : {}),
            ...(usageLine !== undefined ? { line: usageLine } : {}),
            description: u.description,
        });
    }

    const callPath: CriticalCallPathFrame[] = [];
    for (let i = 0; i < c.callPath.length; i++) {
        const frame = c.callPath[i];
        const framePath = `${prefix}.callPath[${i}]`;
        if (!frame || typeof frame !== 'object' || Array.isArray(frame)) {
            return { ok: false, error: `${framePath} must be an object` };
        }
        const f = frame as Record<string, unknown>;
        if (!isNonEmptyString(f.file)) {
            return { ok: false, error: `${framePath}.file must be a non-empty string` };
        }
        if (!isNonEmptyString(f.symbol)) {
            return { ok: false, error: `${framePath}.symbol must be a non-empty string` };
        }
        const lineError = validateOptionalLineNumber(f.line, `${framePath}.line`);
        if (lineError) {
            return { ok: false, error: lineError };
        }
        const frameLine = typeof f.line === 'number' ? f.line : undefined;
        if (f.description !== undefined && !isNonEmptyString(f.description)) {
            return { ok: false, error: `${framePath}.description must be a non-empty string when provided` };
        }
        callPath.push({
            file: f.file,
            symbol: f.symbol,
            ...(frameLine !== undefined ? { line: frameLine } : {}),
            ...(f.description !== undefined ? { description: f.description } : {}),
        });
    }

    return {
        ok: true,
        critical: {
            label: c.label,
            impactSummary: c.impactSummary,
            usages,
            callPath,
            ...(c.usageNotDetermined !== undefined ? { usageNotDetermined: c.usageNotDetermined } : {}),
            ...(c.callStackNotDetermined !== undefined ? { callStackNotDetermined: c.callStackNotDetermined } : {}),
        },
    };
}

// ============================================================================
// Pruning
// ============================================================================

/** Remove legacy classification files older than `maxAgeDays` in one storage directory. */
function pruneLegacyClassificationFiles(dataDir: string, storageId: string, cutoffMs: number): number {
    const dir = getRepoDataPath(dataDir, storageId, 'classifications');
    let removed = 0;
    let entries: string[] = [];
    try {
        entries = fs.readdirSync(dir);
    } catch {
        return 0;
    }
    for (const name of entries) {
        if (!name.endsWith('.json') && !name.endsWith('.pending')) continue;
        const full = path.join(dir, name);
        try {
            if (fs.statSync(full).mtimeMs < cutoffMs) {
                fs.unlinkSync(full);
                removed++;
            }
        } catch {
            /* skip */
        }
    }
    return removed;
}

/**
 * Remove classification results and pending markers last written more than
 * `maxAgeDays` ago, plus stale legacy files under `<dataDir>/repos/<id>/classifications`.
 * Returns the number of records and files removed. Best-effort: errors are swallowed.
 */
export function pruneAllStaleClassifications(storage: ClassificationStorage, maxAgeDays = 30): number {
    if (maxAgeDays <= 0) return 0;
    const cutoffMs = Date.now() - maxAgeDays * 24 * 60 * 60 * 1000;
    let total = 0;
    try {
        const { records, pending } = collections(storage);
        total += records.deleteOlderThan(cutoffMs) + pending.deleteOlderThan(cutoffMs);
    } catch {
        /* best-effort */
    }
    let entries: fs.Dirent[] = [];
    try {
        entries = fs.readdirSync(path.join(storage.dataDir, 'repos'), { withFileTypes: true });
    } catch {
        return total;
    }
    for (const entry of entries) {
        if (entry.isDirectory()) {
            total += pruneLegacyClassificationFiles(storage.dataDir, entry.name, cutoffMs);
        }
    }
    return total;
}
