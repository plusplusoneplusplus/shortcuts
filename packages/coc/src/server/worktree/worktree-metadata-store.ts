/**
 * WorktreeMetadataStore — repo-scoped index of CoC-created Git worktrees.
 *
 * One record per worktree in the `git-worktrees` collection of the SQLite
 * `documents` table, keyed by workspace id and worktree id, so the cleanup
 * list (AC-06) and run-detail chips (AC-05) enumerate worktrees scoped
 * strictly to the selected workspace. The actual worktree checkouts live in
 * `<dataDir>/repos/<workspaceId>/git-worktrees/<id>/` directories created by
 * the worktree service. A legacy `git-worktrees/index.json` is imported on
 * first access and deleted.
 *
 * This module is pure persistence — it never runs Git. Git creation/removal is
 * the worktree service's job.
 */

import * as path from 'path';
import type { NativeDatabase } from '@plusplusoneplusplus/coc-native';
import type { WorktreeMetadata } from '@plusplusoneplusplus/coc-shared/coc';
import { getRepoDataPath } from '../paths';
import { DocumentCollection } from '../storage/document-collection';

export type { WorktreeMetadata };

/** Directory (under the repo data root) that holds worktree checkouts. */
export const WORKTREES_DIR = 'git-worktrees';
/** Legacy index filename inside {@link WORKTREES_DIR}. */
export const WORKTREES_INDEX_FILE = 'index.json';
export const WORKTREES_COLLECTION = 'git-worktrees';

export interface WorktreeMetadataStoreOptions {
    /** CoC data root (e.g. `~/.coc`). */
    dataDir: string;
    /** The process store's database. */
    db: NativeDatabase;
}

export class WorktreeMetadataStore {
    private readonly docs: DocumentCollection<WorktreeMetadata>;
    private readonly imported = new Set<string>();

    constructor(private readonly options: WorktreeMetadataStoreOptions) {
        this.docs = new DocumentCollection(options.db, WORKTREES_COLLECTION);
    }

    /** Absolute path to the `git-worktrees` directory for a workspace. */
    getWorktreesDir(workspaceId: string): string {
        return getRepoDataPath(this.options.dataDir, workspaceId, WORKTREES_DIR);
    }

    /** Absolute path to the per-run worktree checkout directory. */
    getWorktreePath(workspaceId: string, id: string): string {
        return path.join(this.getWorktreesDir(workspaceId), id);
    }

    private importLegacy(workspaceId: string): void {
        if (this.imported.has(workspaceId)) return;
        this.imported.add(workspaceId);
        this.docs.importLegacyFile(workspaceId, path.join(this.getWorktreesDir(workspaceId), WORKTREES_INDEX_FILE),
            raw => (Array.isArray(raw) ? raw as WorktreeMetadata[] : [])
                .filter(entry => entry && typeof entry === 'object' && typeof entry.id === 'string')
                .map(entry => [entry.id, { ...entry, workspaceId }]));
    }

    /** Return every worktree record for a workspace, newest first. */
    async list(workspaceId: string): Promise<WorktreeMetadata[]> {
        this.importLegacy(workspaceId);
        return this.docs.list(workspaceId)
            .sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? ''));
    }

    /** Return a single worktree record, or `null` when it is not recorded. */
    async get(workspaceId: string, id: string): Promise<WorktreeMetadata | null> {
        this.importLegacy(workspaceId);
        return this.docs.get(workspaceId, id) ?? null;
    }

    /** Insert or replace a worktree record (keyed by `id`). Returns the stored record. */
    async upsert(record: WorktreeMetadata): Promise<WorktreeMetadata> {
        this.importLegacy(record.workspaceId);
        this.docs.put(record.workspaceId, record.id, record);
        return record;
    }

    /**
     * Load → mutate → write a single record. Returns the updated record, or
     * `null` when no record with `id` exists (nothing is written).
     */
    async update(
        workspaceId: string,
        id: string,
        mutate: (record: WorktreeMetadata) => WorktreeMetadata,
    ): Promise<WorktreeMetadata | null> {
        this.importLegacy(workspaceId);
        return this.docs.update(workspaceId, id, current => current && mutate(current)) ?? null;
    }

    /**
     * Mark a worktree record as cleaned (checkout removed). The branch is never
     * touched — cleanup preserves it. Returns the updated record, or `null`
     * when the record does not exist.
     */
    async markCleaned(
        workspaceId: string,
        id: string,
        cleanedAt: string,
    ): Promise<WorktreeMetadata | null> {
        return this.update(workspaceId, id, record => ({
            ...record,
            status: 'cleaned',
            cleanedAt,
        }));
    }
}
