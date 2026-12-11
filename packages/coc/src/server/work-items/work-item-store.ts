/**
 * Work Item storage, scoped per origin when a scope resolver is configured.
 *
 * Work item records live in the `work-items` collection of the SQLite
 * `documents` table (workspace id = storage scope, id = work item id), and the
 * next work item number in `work-item-counters`. The listing index is derived
 * from the records. Plan versions stay Markdown files:
 *   <dataDir>/repos/<originId>/work-items/plans/<workItemId>/v<N>.md
 *
 * Legacy `<dataDir>/repos/<scope>/work-items/{index,counter,<id>}.json` files
 * (including those of legacy workspace scopes) are imported on first access to
 * the scope and deleted. Writes go through a queue so read-modify-write steps
 * do not interleave.
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import type { NativeDatabase } from '@plusplusoneplusplus/coc-native';
import {
    getRepoDataPath,
    type ProcessStore,
} from '@plusplusoneplusplus/forge';
import {
    isCanonicalOriginId,
    mapWorkspaceOriginIds,
    type OriginScopeProcessStore,
} from '../repos/origin-scope';
import type {
    WorkItem,
    WorkItemGitHubMirrorMetadata,
    WorkItemIndexEntry,
    WorkItemFilter,
    WorkItemListResult,
    WorkItemGroupedResult,
    WorkItemPlanVersion,
    WorkItemExecution,
    WorkItemChange,
    WorkItemStore,
    WorkItemStatus,
    WorkItemTrackerMetadata,
    WorkItemSyncParentReference,
    WorkItemSyncProvider,
    WorkItemSyncRemoteIdentity,
} from './types';
import { deriveWorkItemOriginProvider, getOwnWorkItemTrackerKind, toIndexEntry, WORK_ITEM_STATUSES } from './types';
import { DocumentCollection } from '../storage/document-collection';

/** Documents collections holding work item records and per-scope number counters. */
export const WORK_ITEMS_COLLECTION = 'work-items';
export const WORK_ITEM_COUNTERS_COLLECTION = 'work-item-counters';

// ============================================================================
// Store Implementation
// ============================================================================

export interface SqliteWorkItemStoreOptions {
    /** Base data directory (default: ~/.coc); plan files and legacy JSON live under it. */
    dataDir: string;
    /** The shared process database (`processes.db`). */
    db: NativeDatabase;
    /**
     * Resolve a caller-facing workspace/repo ID to the storage scope used for
     * Work Item persistence. Server wiring uses canonical git origin IDs so
     * same-origin clones share one store.
     */
    scopeResolver?: WorkItemStorageScopeResolver;
}

export interface WorkItemStorageScope {
    /** Directory key under <dataDir>/repos/ used for persistent Work Item state. */
    storageRepoId: string;
    /** Legacy workspace/repo directories to migrate into storageRepoId. */
    legacyRepoIds?: readonly string[];
}

export type WorkItemStorageScopeResolver = (
    repoId: string,
) => WorkItemStorageScope | string | undefined | Promise<WorkItemStorageScope | string | undefined>;

export function createWorkItemStorageScopeResolver(
    processStore: OriginScopeProcessStore,
): WorkItemStorageScopeResolver {
    return async (repoId: string) => {
        const originIdsByWorkspace = await mapWorkspaceOriginIds(processStore);

        const storageRepoId = originIdsByWorkspace.get(repoId)
            ?? (isCanonicalOriginId(repoId) ? repoId : undefined);
        if (!storageRepoId) return undefined;

        const legacyRepoIds: string[] = [];
        for (const [workspaceId, originId] of originIdsByWorkspace) {
            if (originId === storageRepoId) legacyRepoIds.push(workspaceId);
        }
        return { storageRepoId, legacyRepoIds };
    };
}

/**
 * Create a correctly workspace-scoped `SqliteWorkItemStore`.
 *
 * When `processStore` is provided, the store resolves workspace IDs to their
 * canonical git-origin IDs (e.g. `ws-xyz` → `gh_owner_repo`) before reading or
 * writing, matching the behavior of the REST routes.  When omitted, the store
 * uses an identity scope and is appropriate for callers that already operate on
 * canonical origin IDs directly.
 */
export function createWorkItemStore(opts: {
    dataDir: string;
    db: NativeDatabase;
    processStore?: Pick<ProcessStore, 'getWorkspaces' | 'updateWorkspace'>;
}): SqliteWorkItemStore {
    return new SqliteWorkItemStore({
        dataDir: opts.dataDir,
        db: opts.db,
        scopeResolver: opts.processStore
            ? createWorkItemStorageScopeResolver(opts.processStore)
            : undefined,
    });
}

interface LegacyWorkItemSyncLink {
    provider: WorkItemSyncProvider;
    remote: WorkItemSyncRemoteIdentity;
    remoteRevision?: string;
    remoteUpdatedAt?: string;
    lastSyncedAt?: string;
    lastSyncedFingerprint?: string;
    parent?: WorkItemSyncParentReference;
}

type LegacyStoredWorkItem = WorkItem & { syncLinks?: LegacyWorkItemSyncLink[] };

function getLegacyGitHubSyncLink(item: Pick<LegacyStoredWorkItem, 'syncLinks'>): LegacyWorkItemSyncLink | undefined {
    return item.syncLinks?.find(link => link.provider === 'github');
}

function positiveIssueNumber(link: LegacyWorkItemSyncLink): number | undefined {
    const issueNumber = link.remote.issueNumber;
    return typeof issueNumber === 'number' && Number.isInteger(issueNumber) && issueNumber > 0
        ? issueNumber
        : undefined;
}

function githubTrackerFromLegacySyncLink(link: LegacyWorkItemSyncLink): (WorkItemTrackerMetadata & { kind: 'github-backed' }) | undefined {
    const issueNumber = positiveIssueNumber(link);
    if (issueNumber === undefined) return undefined;
    return {
        kind: 'github-backed',
        provider: 'github',
        github: {
            issueId: link.remote.issueId,
            issueNumber,
            issueUrl: link.remote.issueUrl,
            lastPulledAt: link.lastSyncedAt,
        },
    };
}

function githubMirrorFromLegacySyncLink(link: LegacyWorkItemSyncLink): WorkItemGitHubMirrorMetadata | undefined {
    const issueNumber = positiveIssueNumber(link);
    if (issueNumber === undefined) return undefined;
    return {
        issueId: link.remote.issueId,
        issueNumber,
        issueUrl: link.remote.issueUrl,
        updatedAt: link.remoteUpdatedAt,
        lastPulledAt: link.lastSyncedAt,
    };
}

type WorkItemTreeNode = Pick<WorkItemIndexEntry, 'id' | 'parentId' | 'type'>;

/** Walk up `parentId` links to the topmost ancestor present in `byId`. */
function findTopAncestor<T extends WorkItemTreeNode>(entry: T, byId: Map<string, T>): T {
    let current = entry;
    const visited = new Set<string>();
    while (current.parentId && !visited.has(current.id)) {
        visited.add(current.id);
        const parent = byId.get(current.parentId);
        if (!parent) break;
        current = parent;
    }
    return current;
}

/** Root epic of an item, when its topmost ancestor is a parentless epic. */
function findRootEpic<T extends WorkItemTreeNode>(entry: T, byId: Map<string, T>): T | undefined {
    const top = findTopAncestor(entry, byId);
    return (top.type ?? 'work-item') === 'epic' && !top.parentId ? top : undefined;
}

/**
 * Convert legacy `syncLinks` to the GitHub tracker (on root epics) and the
 * GitHub mirror metadata (on items under a GitHub-backed root epic).
 */
function migrateLegacySyncLinks(items: LegacyStoredWorkItem[]): WorkItem[] {
    if (!items.some(item => item.syncLinks?.length)) return items;

    const itemsById = new Map(items.map(item => [item.id, item]));
    const githubRootTrackers = new Map<string, WorkItemTrackerMetadata & { kind: 'github-backed' }>();
    for (const item of items) {
        if ((item.type ?? 'work-item') !== 'epic' || item.parentId) continue;
        if (item.tracker?.kind === 'github-backed') {
            githubRootTrackers.set(item.id, item.tracker);
            continue;
        }
        const legacyLink = getLegacyGitHubSyncLink(item);
        const tracker = legacyLink ? githubTrackerFromLegacySyncLink(legacyLink) : undefined;
        if (tracker) githubRootTrackers.set(item.id, tracker);
    }

    return items.map(item => {
        if (!item.syncLinks?.length) return item;
        const updated: LegacyStoredWorkItem = { ...item };
        const rootEpic = findRootEpic(item, itemsById);
        const rootTracker = rootEpic ? githubRootTrackers.get(rootEpic.id) : undefined;
        const legacyLink = getLegacyGitHubSyncLink(item);
        if (rootEpic?.id === item.id && rootTracker) {
            updated.tracker = rootTracker;
        }
        if (rootTracker && legacyLink) {
            const mirror = githubMirrorFromLegacySyncLink(legacyLink);
            if (mirror && !updated.githubMirror) updated.githubMirror = mirror;
        }
        delete updated.syncLinks;
        return updated;
    });
}

function byCreatedAt(a: WorkItemIndexEntry, b: WorkItemIndexEntry): number {
    return (a.createdAt ?? '').localeCompare(b.createdAt ?? '') || a.id.localeCompare(b.id);
}

export class SqliteWorkItemStore implements WorkItemStore {
    private readonly dataDir: string;
    private readonly scopeResolver?: WorkItemStorageScopeResolver;
    private readonly items: DocumentCollection<WorkItem>;
    private readonly counters: DocumentCollection<{ next: number }>;
    private writeQueue: Promise<void> = Promise.resolve();
    private importedLegacyDirs = new Set<string>();
    private importedAllLegacy = false;

    constructor(options: SqliteWorkItemStoreOptions) {
        this.dataDir = options.dataDir;
        this.scopeResolver = options.scopeResolver;
        this.items = new DocumentCollection(options.db, WORK_ITEMS_COLLECTION);
        this.counters = new DocumentCollection(options.db, WORK_ITEM_COUNTERS_COLLECTION);
    }

    /** Wait for all queued writes to settle. Useful in tests before cleaning up temp dirs. */
    async drainWrites(): Promise<void> {
        await this.writeQueue;
    }

    // ── Path helpers ────────────────────────────────────────────

    private workItemsDir(repoId: string): string {
        return getRepoDataPath(this.dataDir, repoId, 'work-items');
    }

    private planDir(repoId: string, id: string): string {
        return path.join(this.workItemsDir(repoId), 'plans', this.sanitize(id));
    }

    private planVersionPath(repoId: string, id: string, version: number): string {
        return path.join(this.planDir(repoId, id), `v${version}.md`);
    }

    private sanitize(id: string): string {
        return id.replace(/[^a-zA-Z0-9_-]/g, '_');
    }

    private async resolveStorageScope(repoId: string): Promise<WorkItemStorageScope> {
        const resolved = await this.scopeResolver?.(repoId);
        const baseScope = typeof resolved === 'string'
            ? { storageRepoId: resolved }
            : resolved;
        const storageRepoId = baseScope?.storageRepoId?.trim() || repoId;
        const legacyRepoIds = new Set<string>([repoId, ...(baseScope?.legacyRepoIds ?? [])]);
        await this.importLegacyDir(storageRepoId, storageRepoId);
        for (const legacyRepoId of legacyRepoIds) {
            await this.importLegacyDir(legacyRepoId, storageRepoId);
        }
        return { storageRepoId, legacyRepoIds: [...legacyRepoIds] };
    }

    /**
     * Resolve a caller-facing repoId to its canonical storage scope id without
     * importing legacy files. Reuses the configured scope resolver so
     * a per-clone `ws-*` workspace id and the `gh_<owner>_<repo>` mirror of the
     * same upstream repo resolve to one id. Falls back to the input when no
     * resolver is configured or the id resolves to nothing.
     */
    async resolveOriginId(repoId: string): Promise<string> {
        const resolved = await this.scopeResolver?.(repoId);
        const baseScope = typeof resolved === 'string'
            ? { storageRepoId: resolved }
            : resolved;
        return baseScope?.storageRepoId?.trim() || repoId;
    }

    // ── Legacy JSON import ──────────────────────────────────────

    private async readJSON<T>(filePath: string, defaultValue: T): Promise<T> {
        try {
            let data = await fs.readFile(filePath, 'utf-8');
            // Strip UTF-8 BOM if present
            if (data.charCodeAt(0) === 0xFEFF) data = data.slice(1);
            return JSON.parse(data) as T;
        } catch {
            return defaultValue;
        }
    }

    /**
     * Import `<dataDir>/repos/<dirId>/work-items/*.json` into `scope` once per
     * process, then delete the JSON files. Records already in the database win.
     * A legacy scope's plan folders move into the storage scope's folder.
     */
    private async importLegacyDir(dirId: string, scope: string): Promise<void> {
        const key = `${dirId}\u0000${scope}`;
        if (this.importedLegacyDirs.has(key)) return;
        this.importedLegacyDirs.add(key);

        const dir = this.workItemsDir(dirId);
        let files: string[];
        try {
            files = await fs.readdir(dir);
        } catch {
            return;
        }
        const jsonFiles = files.filter(file => file.endsWith('.json') || file.endsWith('.json.tmp'));
        if (dirId === scope && jsonFiles.length === 0) return;

        const legacyItems: LegacyStoredWorkItem[] = [];
        for (const file of jsonFiles) {
            if (!file.endsWith('.json') || file === 'index.json' || file === 'counter.json') continue;
            const item = await this.readJSON<LegacyStoredWorkItem | null>(path.join(dir, file), null);
            if (item && typeof item === 'object' && typeof item.id === 'string' && item.id) legacyItems.push(item);
        }
        const legacyCounter = (await this.readJSON<{ next?: unknown }>(path.join(dir, 'counter.json'), {})).next;

        const existing = this.items.list(scope);
        const existingIds = new Set(existing.map(item => item.id));
        const originProvider = deriveWorkItemOriginProvider(scope);
        const incoming = legacyItems.filter(item => !existingIds.has(item.id)).map(item => ({
            ...item,
            repoId: item.repoId || dirId,
            originId: item.originId || scope,
            originProvider: item.originId ? item.originProvider : originProvider,
        }));
        const migrated = migrateLegacySyncLinks([...existing, ...incoming]).slice(existing.length);

        // Number items that predate work item numbers, oldest first, after the highest number in use.
        let maxNumber = 0;
        for (const item of [...existing, ...migrated]) maxNumber = Math.max(maxNumber, item.workItemNumber ?? 0);
        let nextNumber = maxNumber + 1;
        for (const item of [...migrated].sort(byCreatedAt)) {
            if (item.workItemNumber == null) item.workItemNumber = nextNumber++;
        }
        const counter = Math.max(
            this.counters.get(scope, '')?.next ?? 0,
            typeof legacyCounter === 'number' ? legacyCounter : 0,
            nextNumber,
        );

        this.items.transaction(() => {
            for (const item of migrated) this.writeItem(scope, item);
            if (migrated.length > 0 || typeof legacyCounter === 'number') this.counters.put(scope, '', { next: counter });
        });

        if (dirId === scope) {
            await Promise.all(jsonFiles.map(file => fs.rm(path.join(dir, file), { force: true })));
            return;
        }
        const legacyPlansDir = path.join(dir, 'plans');
        if (files.includes('plans')) {
            await fs.cp(legacyPlansDir, path.join(this.workItemsDir(scope), 'plans'), {
                recursive: true,
                force: false,
                errorOnExist: false,
            });
        }
        await fs.rm(dir, { recursive: true, force: true });
    }

    /** Import every legacy work item folder under `<dataDir>/repos/`, once per process. */
    private async importAllLegacy(): Promise<void> {
        if (this.importedAllLegacy) return;
        this.importedAllLegacy = true;
        let entries: import('fs').Dirent[];
        try {
            entries = await fs.readdir(path.join(this.dataDir, 'repos'), { withFileTypes: true });
        } catch {
            return;
        }
        for (const entry of entries) {
            if (!entry.isDirectory()) continue;
            try {
                await this.resolveStorageScope(entry.name);
            } catch {
                // Non-fatal: the scope imports again on direct access.
            }
        }
    }

    // ── Low-level I/O ───────────────────────────────────────────

    private enqueueWrite<T>(fn: () => Promise<T>): Promise<T> {
        const result = this.writeQueue.then(fn);
        this.writeQueue = result.then(() => {}, () => {});
        return result;
    }

    private async atomicWrite(filePath: string, content: string): Promise<void> {
        await fs.mkdir(path.dirname(filePath), { recursive: true });
        const tmpPath = filePath + '.tmp';
        await fs.writeFile(tmpPath, content, 'utf-8');
        await fs.rename(tmpPath, filePath);
    }

    /** Index entries for a scope, oldest first. */
    private readIndex(repoId: string): WorkItemIndexEntry[] {
        return this.items.list(repoId).map(toIndexEntry).sort(byCreatedAt);
    }

    private readItem(repoId: string, id: string): WorkItem | undefined {
        return this.items.get(repoId, id);
    }

    private writeItem(repoId: string, item: WorkItem): void {
        const { syncLinks: _legacySyncLinks, ...cleanItem } = item as LegacyStoredWorkItem;
        this.items.put(repoId, item.id, cleanItem);
    }

    /** Next work item number for a scope; never reuses a number handed out before. */
    private nextWorkItemNumber(repoId: string): number {
        return this.counters.transaction(() => {
            let maxNumber = 0;
            for (const item of this.items.list(repoId)) maxNumber = Math.max(maxNumber, item.workItemNumber ?? 0);
            const next = Math.max(this.counters.get(repoId, '')?.next ?? 0, maxNumber + 1, 1);
            this.counters.put(repoId, '', { next: next + 1 });
            return next;
        });
    }

    // ── CRUD ────────────────────────────────────────────────────

    async addWorkItem(item: WorkItem): Promise<void> {
        return this.enqueueWrite(async () => {
            const { storageRepoId } = await this.resolveStorageScope(item.repoId);
            // Stamp the stable canonical origin scope (independent of which caller
            // URL family stamped repoId) plus its derived provider.
            item.originId = storageRepoId;
            item.originProvider = deriveWorkItemOriginProvider(storageRepoId);
            if (this.readItem(storageRepoId, item.id)) {
                throw new Error(`Work item already exists: ${item.id}`);
            }
            if (item.workItemNumber == null) {
                item.workItemNumber = this.nextWorkItemNumber(storageRepoId);
            }
            if (item.plan) {
                const currentVersion = item.plan.currentVersion ?? item.plan.version;
                item.plan = { ...item.plan, currentVersion };
                item.currentContentVersion = item.currentContentVersion ?? currentVersion;
            }
            this.writeItem(storageRepoId, item);
            // Save initial plan version if present
            if (item.plan) {
                const source = item.plan.source ?? item.plan.resolvedBy ?? 'user';
                const planVersion: WorkItemPlanVersion = {
                    version: item.plan.version,
                    content: item.plan.content,
                    createdAt: item.plan.updatedAt,
                    resolvedBy: item.plan.resolvedBy,
                    source,
                    authorType: source,
                    reason: item.plan.reason,
                    restoredFromVersion: item.plan.restoredFromVersion,
                };
                await this.writePlanVersionFile(storageRepoId, item.id, planVersion);
            }
        });
    }

    async getWorkItem(id: string, repoId?: string): Promise<WorkItem | undefined> {
        if (repoId) {
            const { storageRepoId } = await this.resolveStorageScope(repoId);
            return this.readItem(storageRepoId, id);
        }
        const storageRepoId = await this.findRepoForItem(id);
        return storageRepoId ? this.readItem(storageRepoId, id) : undefined;
    }

    async updateWorkItem(
        id: string,
        updates: Partial<Omit<WorkItem, 'id' | 'repoId' | 'originId' | 'originProvider' | 'createdAt'>>,
        repoId?: string,
    ): Promise<WorkItem | undefined> {
        let updated: WorkItem | undefined;
        await this.enqueueWrite(async () => {
            const repos = await this.findRepoForItem(id, repoId);
            if (!repos) return;

            const item = this.readItem(repos, id);
            if (!item) return;

            const now = new Date().toISOString();
            const normalizedUpdates = { ...updates };
            if (normalizedUpdates.plan) {
                const currentVersion = normalizedUpdates.plan.currentVersion ?? normalizedUpdates.plan.version;
                normalizedUpdates.plan = { ...normalizedUpdates.plan, currentVersion };
                normalizedUpdates.currentContentVersion = normalizedUpdates.currentContentVersion ?? currentVersion;
            }
            updated = { ...item, ...normalizedUpdates, updatedAt: now };

            this.writeItem(repos, updated);
        });
        return updated;
    }

    async removeWorkItem(id: string, repoId?: string): Promise<boolean> {
        let removed = false;
        await this.enqueueWrite(async () => {
            const storageRepoId = await this.findRepoForItem(id, repoId);
            if (!storageRepoId) return;

            // Block deletion if children exist
            const childCount = this.readIndex(storageRepoId).filter(e => e.parentId === id).length;
            if (childCount > 0) {
                throw new Error(
                    `Cannot delete work item: it has ${childCount} child item(s). ` +
                    `Move, unlink, or delete children first.`,
                );
            }

            removed = this.items.delete(storageRepoId, id);

            // Remove plan versions directory
            try {
                await fs.rm(this.planDir(storageRepoId, id), { recursive: true, force: true });
            } catch { /* ignore */ }
        });
        return removed;
    }

    async listWorkItems(filter?: WorkItemFilter): Promise<WorkItemListResult> {
        const repoId = filter?.repoId;
        let entries: WorkItemIndexEntry[];

        if (repoId) {
            const { storageRepoId } = await this.resolveStorageScope(repoId);
            entries = this.readIndex(storageRepoId);
        } else {
            entries = await this.readAllIndexes();
        }

        let filtered = this.applyFilter(entries, filter);

        // Apply search (case-insensitive substring match against title, description, tags)
        if (filter?.search) {
            const q = filter.search.toLowerCase();
            filtered = filtered.filter(e => {
                if (e.title.toLowerCase().includes(q)) return true;
                if (e.description && e.description.toLowerCase().includes(q)) return true;
                if (e.tags?.some(t => t.toLowerCase().includes(q))) return true;
                return false;
            });
        }

        const total = filtered.length;

        // Apply pagination
        if (filter?.offset !== undefined || filter?.limit !== undefined) {
            const offset = filter.offset ?? 0;
            const limit = filter.limit ?? filtered.length;
            filtered = filtered.slice(offset, offset + limit);
        }

        return { items: filtered, total };
    }

    async listWorkItemsGrouped(filter?: WorkItemFilter): Promise<WorkItemGroupedResult> {
        const repoId = filter?.repoId;
        let entries: WorkItemIndexEntry[];

        if (repoId) {
            const { storageRepoId } = await this.resolveStorageScope(repoId);
            entries = this.readIndex(storageRepoId);
        } else {
            entries = await this.readAllIndexes();
        }

        // Apply non-status filters (source, priority, type, tags)
        const filterWithoutStatus = filter ? { ...filter, status: undefined } : undefined;
        let filtered = this.applyFilter(entries, filterWithoutStatus);

        if (filter?.search) {
            const q = filter.search.toLowerCase();
            filtered = filtered.filter(e => {
                if (e.title.toLowerCase().includes(q)) return true;
                if (e.description && e.description.toLowerCase().includes(q)) return true;
                if (e.tags?.some(t => t.toLowerCase().includes(q))) return true;
                return false;
            });
        }

        const limit = filter?.limit ?? 20;
        const groups: Record<string, WorkItemListResult> = {};

        const groupedStatuses = new Set(filtered.map(entry => entry.status));
        for (const status of WORK_ITEM_STATUSES) {
            const statusItems = filtered.filter(e => e.status === status);
            if (statusItems.length === 0) continue;
            groups[status] = {
                items: statusItems.slice(0, limit),
                total: statusItems.length,
            };
            groupedStatuses.delete(status);
        }

        for (const status of [...groupedStatuses].sort((a, b) => a.localeCompare(b))) {
            const statusItems = filtered.filter(e => e.status === status);
            groups[status] = {
                items: statusItems.slice(0, limit),
                total: statusItems.length,
            };
        }

        return { groups };
    }

    // ── Plan versioning ─────────────────────────────────────────

    async getPlanVersions(workItemId: string, repoId?: string): Promise<WorkItemPlanVersion[]> {
        const storageRepoId = await this.findRepoForItem(workItemId, repoId);
        if (!storageRepoId) return [];

        const dir = this.planDir(storageRepoId, workItemId);
        try {
            const files = await fs.readdir(dir);
            const versions: WorkItemPlanVersion[] = [];
            for (const file of files.filter(f => f.startsWith('v') && f.endsWith('.md'))) {
                const versionNum = parseInt(file.slice(1, -3), 10);
                if (isNaN(versionNum)) continue;
                const content = await fs.readFile(path.join(dir, file), 'utf-8');
                // Parse metadata header if present, otherwise bare content
                const parsed = this.parsePlanFile(content, versionNum);
                versions.push(parsed);
            }
            return versions.sort((a, b) => a.version - b.version);
        } catch {
            return [];
        }
    }

    async getPlanVersion(workItemId: string, version: number, repoId?: string): Promise<WorkItemPlanVersion | undefined> {
        const storageRepoId = await this.findRepoForItem(workItemId, repoId);
        if (!storageRepoId) return undefined;

        const filePath = this.planVersionPath(storageRepoId, workItemId, version);
        try {
            const content = await fs.readFile(filePath, 'utf-8');
            return this.parsePlanFile(content, version);
        } catch {
            return undefined;
        }
    }

    async savePlanVersion(workItemId: string, plan: WorkItemPlanVersion, repoId?: string): Promise<void> {
        return this.enqueueWrite(async () => {
            const storageRepoId = await this.findRepoForItem(workItemId, repoId);
            if (!storageRepoId) return;
            await this.writePlanVersionFile(storageRepoId, workItemId, plan);
        });
    }

    // ── Execution history ───────────────────────────────────────

    async addExecution(workItemId: string, execution: WorkItemExecution, repoId?: string): Promise<void> {
        return this.enqueueWrite(async () => {
            const storageRepoId = await this.findRepoForItem(workItemId, repoId);
            if (!storageRepoId) return;

            const item = this.readItem(storageRepoId, workItemId);
            if (!item) return;

            const history = item.executionHistory ?? [];
            history.push(execution);
            item.executionHistory = history;
            item.taskId = execution.taskId;
            item.processId = execution.processId;
            item.updatedAt = new Date().toISOString();

            this.writeItem(storageRepoId, item);
        });
    }

    async updateExecution(
        workItemId: string,
        taskId: string,
        updates: Partial<WorkItemExecution>,
        repoId?: string,
    ): Promise<void> {
        return this.enqueueWrite(async () => {
            const storageRepoId = await this.findRepoForItem(workItemId, repoId);
            if (!storageRepoId) return;

            const item = this.readItem(storageRepoId, workItemId);
            if (!item?.executionHistory) return;

            const execIdx = item.executionHistory.findIndex(e => e.taskId === taskId);
            if (execIdx === -1) return;

            item.executionHistory[execIdx] = { ...item.executionHistory[execIdx], ...updates };
            item.updatedAt = new Date().toISOString();

            this.writeItem(storageRepoId, item);
        });
    }

    // ── Change tracking ─────────────────────────────────────────────

    async addChange(workItemId: string, change: WorkItemChange, repoId?: string): Promise<void> {
        return this.enqueueWrite(async () => {
            const storageRepoId = await this.findRepoForItem(workItemId, repoId);
            if (!storageRepoId) return;
            const item = this.readItem(storageRepoId, workItemId);
            if (!item) return;
            item.changes = [...(item.changes ?? []), change];
            item.updatedAt = new Date().toISOString();
            this.writeItem(storageRepoId, item);
        });
    }

    async updateChange(workItemId: string, changeId: string, updates: Partial<WorkItemChange>, repoId?: string): Promise<void> {
        return this.enqueueWrite(async () => {
            const storageRepoId = await this.findRepoForItem(workItemId, repoId);
            if (!storageRepoId) return;
            const item = this.readItem(storageRepoId, workItemId);
            if (!item?.changes) return;
            const idx = item.changes.findIndex(c => c.id === changeId);
            if (idx === -1) return;
            item.changes[idx] = { ...item.changes[idx], ...updates };
            item.updatedAt = new Date().toISOString();
            this.writeItem(storageRepoId, item);
        });
    }

    async getChanges(workItemId: string, repoId?: string): Promise<WorkItemChange[]> {
        const storageRepoId = await this.findRepoForItem(workItemId, repoId);
        if (!storageRepoId) return [];
        const item = this.readItem(storageRepoId, workItemId);
        return item?.changes ?? [];
    }

    /**
     * List all index entries whose parentId matches the given id.
     * Used by hierarchy routes to enumerate direct children.
     */
    async listChildren(parentId: string, repoId: string): Promise<WorkItemIndexEntry[]> {
        const { storageRepoId } = await this.resolveStorageScope(repoId);
        return this.readIndex(storageRepoId).filter(e => e.parentId === parentId);
    }

    // ── Internal helpers ────────────────────────────────────────

    private async writePlanVersionFile(
        repoId: string,
        workItemId: string,
        plan: WorkItemPlanVersion,
    ): Promise<void> {
        const header = [
            `---`,
            `version: ${plan.version}`,
            `createdAt: ${plan.createdAt}`,
            ...(plan.resolvedBy ? [`resolvedBy: ${plan.resolvedBy}`] : []),
            `source: ${plan.source ?? plan.resolvedBy ?? 'user'}`,
            `authorType: ${plan.authorType ?? plan.source ?? plan.resolvedBy ?? 'user'}`,
            ...(plan.reason ? [`reason: ${plan.reason}`] : []),
            ...(plan.restoredFromVersion !== undefined ? [`restoredFromVersion: ${plan.restoredFromVersion}`] : []),
            ...(plan.summary ? [`summary: ${plan.summary}`] : []),
            `---`,
            '',
        ].join('\n');
        const filePath = this.planVersionPath(repoId, workItemId, plan.version);
        await this.atomicWrite(filePath, header + plan.content);
    }

    private parsePlanFile(raw: string, version: number): WorkItemPlanVersion {
        // Parse optional YAML front-matter header
        const frontMatterMatch = raw.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
        if (!frontMatterMatch) {
            return { version, content: raw, createdAt: '' };
        }
        const meta = frontMatterMatch[1];
        const content = frontMatterMatch[2];
        const createdAt = meta.match(/createdAt:\s*(.+)/)?.[1]?.trim() ?? '';
        const rawResolvedBy = meta.match(/resolvedBy:\s*(.+)/)?.[1]?.trim();
        const resolvedBy = rawResolvedBy === 'user' || rawResolvedBy === 'ai' ? rawResolvedBy : undefined;
        const source = meta.match(/source:\s*(.+)/)?.[1]?.trim() ?? resolvedBy ?? 'user';
        const authorType = meta.match(/authorType:\s*(.+)/)?.[1]?.trim() ?? source;
        const reason = meta.match(/reason:\s*(.+)/)?.[1]?.trim();
        const restoredFromVersionRaw = meta.match(/restoredFromVersion:\s*(.+)/)?.[1]?.trim();
        const restoredFromVersion = restoredFromVersionRaw ? Number(restoredFromVersionRaw) : undefined;
        const summary = meta.match(/summary:\s*(.+)/)?.[1]?.trim();
        return {
            version,
            content,
            createdAt,
            resolvedBy,
            source,
            authorType,
            reason,
            restoredFromVersion: typeof restoredFromVersion === 'number' && Number.isInteger(restoredFromVersion) && restoredFromVersion > 0
                ? restoredFromVersion
                : undefined,
            summary,
        };
    }

    private applyFilter(entries: WorkItemIndexEntry[], filter?: WorkItemFilter): WorkItemIndexEntry[] {
        if (!filter) return entries;

        const entriesById = filter.tracker
            ? new Map(entries.map(entry => [entry.id, entry]))
            : undefined;
        return entries.filter(e => {
            if (filter.status) {
                const statuses = Array.isArray(filter.status) ? filter.status : [filter.status];
                if (!statuses.includes(e.status)) return false;
            }
            if (filter.source && e.source !== filter.source) return false;
            if (filter.priority && e.priority !== filter.priority) return false;
            if (filter.type && (e.type ?? 'work-item') !== filter.type) return false;
            if (filter.tracker && entriesById && this.getInheritedTrackerKind(e, entriesById) !== filter.tracker) return false;
            if (filter.tags?.length) {
                if (!e.tags?.some(t => filter.tags!.includes(t))) return false;
            }
            return true;
        });
    }

    private getInheritedTrackerKind(
        entry: WorkItemIndexEntry,
        entriesById: Map<string, WorkItemIndexEntry>,
    ): ReturnType<typeof getOwnWorkItemTrackerKind> {
        return getOwnWorkItemTrackerKind(findTopAncestor(entry, entriesById));
    }

    private async findRepoForItem(id: string, repoId?: string): Promise<string | undefined> {
        if (repoId) {
            const { storageRepoId } = await this.resolveStorageScope(repoId);
            return this.readItem(storageRepoId, id) ? storageRepoId : undefined;
        }

        await this.importAllLegacy();
        return this.items.listWorkspaceIds().find(scope => this.readItem(scope, id) !== undefined);
    }

    /** Index entries across every scope, oldest first within each scope. */
    private async readAllIndexes(): Promise<WorkItemIndexEntry[]> {
        await this.importAllLegacy();
        return this.items.listWorkspaceIds().flatMap(scope => this.readIndex(scope));
    }

    // ── Pin/archive ─────────────────────────────────────────────

    async pinWorkItem(id: string, pinnedAt: string): Promise<WorkItem | undefined> {
        return this.updateWorkItem(id, { pinnedAt });
    }

    async unpinWorkItem(id: string): Promise<WorkItem | undefined> {
        return this.updateWorkItem(id, { pinnedAt: undefined });
    }

    async archiveWorkItem(id: string, archivedAt: string): Promise<WorkItem | undefined> {
        return this.updateWorkItem(id, { archivedAt });
    }

    async unarchiveWorkItem(id: string): Promise<WorkItem | undefined> {
        return this.updateWorkItem(id, { archivedAt: undefined });
    }
}
