/**
 * PR popout reviewer progress (AC-04).
 *
 * One record per (storage scope, pr) in the `review-progress` collection of the
 * SQLite `documents` table. The workspace id is the PR storage id (the origin
 * id when origin-scoped). The headSha is stored inside the record; when the
 * caller asks for a different headSha the stale record is ignored (the reviewer
 * starts fresh for the new head commit), so PR head churn never causes
 * "phantom reviewed" rows.
 */

import type { NativeDatabase } from '@plusplusoneplusplus/coc-native';
import { DocumentCollection } from '../storage/document-collection';
import {
    isPullRequestOriginScoped,
    resolvePullRequestStorageId,
    type PullRequestStorageScopeInput,
} from './pr-origin-scope';

// ============================================================================
// Types
// ============================================================================

/** Persisted PR review-progress payload. */
export interface ReviewProgressRecord {
    repoId: string;
    prId: string;
    headSha: string;
    reviewedFiles: string[];
    visitedFiles: string[];
    lastSelectedFile: string | null;
    updatedAt: string;
}

// ============================================================================
// Limits
// ============================================================================

/** Cap on the number of file paths persisted per set to keep payloads bounded. */
export const MAX_FILES_PER_SET = 5000;
/** Cap on individual file path length to avoid runaway payloads. */
export const MAX_FILE_PATH_LENGTH = 4096;

// ============================================================================
// Validation
// ============================================================================

export type ReviewProgressValidation =
    | {
        ok: true;
        record: {
            headSha: string;
            reviewedFiles: string[];
            visitedFiles: string[];
            lastSelectedFile: string | null;
        };
    }
    | { ok: false; error: string };

function isStringArrayClean(value: unknown): value is string[] {
    return Array.isArray(value) && value.every(v => typeof v === 'string');
}

function dedupeClampPaths(paths: string[]): string[] {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const p of paths) {
        if (p.length === 0 || p.length > MAX_FILE_PATH_LENGTH) continue;
        if (seen.has(p)) continue;
        seen.add(p);
        out.push(p);
        if (out.length >= MAX_FILES_PER_SET) break;
    }
    return out;
}

/**
 * Validate caller-provided progress input. Coerces missing optionals to
 * sensible defaults; rejects malformed payloads.
 */
export function validateReviewProgressInput(input: unknown): ReviewProgressValidation {
    if (!input || typeof input !== 'object') {
        return { ok: false, error: 'body must be a JSON object' };
    }
    const o = input as Record<string, unknown>;
    if (typeof o.headSha !== 'string' || o.headSha.trim().length === 0) {
        return { ok: false, error: 'headSha must be a non-empty string' };
    }
    if (o.reviewedFiles !== undefined && !isStringArrayClean(o.reviewedFiles)) {
        return { ok: false, error: 'reviewedFiles must be an array of strings' };
    }
    if (o.visitedFiles !== undefined && !isStringArrayClean(o.visitedFiles)) {
        return { ok: false, error: 'visitedFiles must be an array of strings' };
    }
    if (
        o.lastSelectedFile !== undefined &&
        o.lastSelectedFile !== null &&
        typeof o.lastSelectedFile !== 'string'
    ) {
        return { ok: false, error: 'lastSelectedFile must be a string or null' };
    }
    const reviewedFiles = dedupeClampPaths((o.reviewedFiles as string[] | undefined) ?? []);
    const visitedFiles = dedupeClampPaths((o.visitedFiles as string[] | undefined) ?? []);
    let lastSelectedFile: string | null = null;
    if (typeof o.lastSelectedFile === 'string' && o.lastSelectedFile.length > 0 && o.lastSelectedFile.length <= MAX_FILE_PATH_LENGTH) {
        lastSelectedFile = o.lastSelectedFile;
    }
    return {
        ok: true,
        record: {
            headSha: o.headSha.trim(),
            reviewedFiles,
            visitedFiles,
            lastSelectedFile,
        },
    };
}

// ============================================================================
// Store
// ============================================================================

/** Empty record shape returned when no progress is stored or the head moved. */
export function emptyReviewProgress(repoId: string, prId: string, headSha: string): ReviewProgressRecord {
    return {
        repoId,
        prId,
        headSha,
        reviewedFiles: [],
        visitedFiles: [],
        lastSelectedFile: null,
        updatedAt: new Date(0).toISOString(),
    };
}

const COLLECTION = 'review-progress';

export class ReviewProgressStore {
    private readonly docs: DocumentCollection<ReviewProgressRecord>;

    constructor(db: NativeDatabase) {
        this.docs = new DocumentCollection<ReviewProgressRecord>(db, COLLECTION);
    }

    /**
     * The progress for a PR when its stored headSha matches `headSha`;
     * otherwise an empty record (stale-head reset).
     */
    read(
        workspaceId: string,
        repoId: string,
        prId: string,
        headSha: string,
        scope?: PullRequestStorageScopeInput,
    ): ReviewProgressRecord {
        const { storageId, id } = this.key(workspaceId, repoId, prId, scope);
        const record = this.docs.get(storageId, id);
        if (!record || record.headSha !== headSha) {
            return emptyReviewProgress(repoId, prId, headSha);
        }
        return record;
    }

    write(
        workspaceId: string,
        repoId: string,
        prId: string,
        record: {
            headSha: string;
            reviewedFiles: string[];
            visitedFiles: string[];
            lastSelectedFile: string | null;
        },
        options?: { updatedAt?: string },
        scope?: PullRequestStorageScopeInput,
    ): ReviewProgressRecord {
        const { storageId, id } = this.key(workspaceId, repoId, prId, scope);
        const out: ReviewProgressRecord = {
            repoId,
            prId,
            headSha: record.headSha,
            reviewedFiles: dedupeClampPaths(record.reviewedFiles),
            visitedFiles: dedupeClampPaths(record.visitedFiles),
            lastSelectedFile: record.lastSelectedFile,
            updatedAt: options?.updatedAt ?? new Date().toISOString(),
        };
        this.docs.put(storageId, id, out);
        return out;
    }

    /** Resolve the record key. */
    private key(workspaceId: string, repoId: string, prId: string, scope?: PullRequestStorageScopeInput) {
        const storageId = resolvePullRequestStorageId(workspaceId, scope);
        const originScoped = isPullRequestOriginScoped(workspaceId, scope);
        const id = originScoped ? prId : JSON.stringify([repoId, prId]);
        return { storageId, id };
    }
}
