/**
 * Workspace/root-scoped lifecycle for the native Notes content index.
 *
 * Root authorization stays in the Notes route layer. This service receives an
 * already-resolved root and owns a native index per scope plus a subscription
 * to the shared watch service. Index state is never shared by physical path alone.
 *
 * Which scopes exist, which are refused, and what each watch event refreshes
 * are decided in Rust (coc-native `notes_files::search_scopes`).
 */

import {
    createNoteSearchScopes,
    type NativeNotesIndex,
    type NativeNotesIndexAddon,
    type NativeNotesSearchResponse,
    type NoteSearchRefresh,
    type NoteSearchScope,
    type NoteSearchScopes,
} from '@plusplusoneplusplus/coc-native';
import { getServerLogger } from '../logging/server-logger';
import { getNativeWatchService, type NativeWatchServiceLike } from '../shared/native-watch-service';

const DEFAULT_DEBOUNCE_MS = 300;

export type NotesSearchScope = NoteSearchScope;

interface NotesSearchLogger {
    error(bindings: Record<string, unknown>, message: string): void;
    warn(bindings: Record<string, unknown>, message: string): void;
}

export interface NotesSearchServiceOptions {
    nativeAddon: Pick<NativeNotesIndexAddon, 'buildNotesIndex'>;
    debounceMs?: number;
    watchService?: NativeWatchServiceLike;
    logger?: NotesSearchLogger;
}

/** The index and subscription of one open scope. */
interface IndexEntry {
    readonly id: number;
    readonly workspaceId: string;
    readonly rootId: string;
    readonly absolutePath: string;
    readonly isDefault: boolean;
    index?: NativeNotesIndex;
    buildPromise?: Promise<NativeNotesIndex>;
    subscriptionId?: number;
}

/**
 * Long-lived owner of native Notes indexes and their refresh watchers.
 */
export class NotesSearchService {
    private readonly nativeAddon: Pick<NativeNotesIndexAddon, 'buildNotesIndex'>;
    private readonly debounceMs: number;
    private readonly watchService: NativeWatchServiceLike;
    private readonly logger: NotesSearchLogger;
    private readonly scopes: NoteSearchScopes = createNoteSearchScopes();
    /** By scope id. */
    private readonly entries = new Map<number, IndexEntry>();

    constructor(options: NotesSearchServiceOptions) {
        this.nativeAddon = options.nativeAddon;
        this.debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
        this.watchService = options.watchService ?? getNativeWatchService();
        this.logger = options.logger ?? getServerLogger();
    }

    /** Search one already-authorized root, lazily sharing its initial build. */
    async search(scope: NotesSearchScope, query: string): Promise<NativeNotesSearchResponse> {
        const index = await this.getOrBuildIndex(this.getOrCreateEntry(scope));
        // A request that began before eviction/disposal may finish against the
        // native handle it already captured.
        return index.search(query);
    }

    /** Drop one root without affecting any other root in the workspace. */
    evictRoot(workspaceId: string, rootId: string): void {
        this.release(this.scopes.evictRoot(workspaceId, rootId));
    }

    /** Drop every index and watcher owned by one workspace. */
    evictWorkspace(workspaceId: string): void {
        this.release(this.scopes.evictWorkspace(workspaceId));
    }

    /** Allow a newly registered workspace id to create scopes again. */
    activateWorkspace(workspaceId: string): void {
        this.scopes.activateWorkspace(workspaceId);
    }

    /**
     * Reconcile a complete set of authorized root ids for one workspace.
     * Useful when a caller can resolve managed, configured, and task-derived
     * roots together.
     */
    reconcileWorkspaceRoots(workspaceId: string, activeRootIds: Iterable<string>): void {
        this.release(this.scopes.reconcileRoots(workspaceId, [...activeRootIds], false));
    }

    /**
     * Reconcile only user-configured roots. Managed and task-derived roots have
     * separate lifecycles and are deliberately preserved.
     */
    reconcileConfiguredRoots(workspaceId: string, configuredRootIds: Iterable<string>): void {
        this.release(this.scopes.reconcileRoots(workspaceId, [...configuredRootIds], true));
    }

    /** Stop every watcher and reject future work. In-flight native work may finish. */
    dispose(): void {
        this.release(this.scopes.dispose());
    }

    /** Read-only lifecycle diagnostic used by focused service tests. */
    hasScope(workspaceId: string, rootId: string): boolean {
        return this.scopes.has(workspaceId, rootId);
    }

    private getOrCreateEntry(scope: NotesSearchScope): IndexEntry {
        const { scope: id, created, absolutePath, closed } = this.scopes.open(scope);
        if (closed !== undefined) this.release([closed]);
        if (!created) return this.entries.get(id)!;

        const entry: IndexEntry = {
            id,
            workspaceId: scope.workspaceId,
            rootId: scope.rootId,
            absolutePath,
            isDefault: scope.isDefault,
        };
        this.entries.set(id, entry);
        try {
            entry.subscriptionId = this.watchService.subscribe({
                workspaceId: entry.workspaceId,
                root: absolutePath,
                recursive: true,
                ignoreDirs: [],
                extensions: [],
                respectGitignore: false,
                debounceMs: this.debounceMs,
            }, batch => this.refresh(entry, this.scopes.changed(id, batch.paths, batch.rescan)));
        } catch (error) {
            // Subscription failures must remain visible, and must not leave an
            // unwatched scope that a later search would silently reuse.
            this.scopes.close(id);
            this.entries.delete(id);
            throw error;
        }
        return entry;
    }

    private getOrBuildIndex(entry: IndexEntry): Promise<NativeNotesIndex> {
        if (entry.index) return Promise.resolve(entry.index);
        if (entry.buildPromise) return entry.buildPromise;

        const buildPromise = this.nativeAddon.buildNotesIndex(entry.absolutePath, {
            skipSymlinks: !entry.isDefault,
        }).then(index => {
            if (this.scopes.isOpen(entry.id)) entry.index = index;
            return index;
        }).finally(() => {
            if (entry.buildPromise === buildPromise) entry.buildPromise = undefined;
        });
        entry.buildPromise = buildPromise;
        return buildPromise;
    }

    /** Run a scope's refreshes one after another until none is due. */
    private async refresh(entry: IndexEntry, next: NoteSearchRefresh | null): Promise<void> {
        while (next) {
            let failed = false;
            try {
                const index = await this.getOrBuildIndex(entry);
                if (!this.scopes.isOpen(entry.id)) return;
                await (next.files ? index.refreshChanged(next.files) : index.refresh());
            } catch (error) {
                if (!this.scopes.isOpen(entry.id)) return;
                // The native handle retains its prior complete snapshot; the
                // next event refreshes the whole index.
                failed = true;
                this.logger.error({
                    err: error,
                    workspaceId: entry.workspaceId,
                    rootId: entry.rootId,
                    notesRoot: entry.absolutePath,
                }, 'Notes search index refresh failed');
            }
            next = this.scopes.refreshed(entry.id, failed);
        }
    }

    /** Stop the watchers of closed scopes and let go of their indexes. */
    private release(closed: number[]): void {
        for (const id of closed) {
            const entry = this.entries.get(id);
            this.entries.delete(id);
            if (entry?.subscriptionId !== undefined) this.watchService.unsubscribe(entry.subscriptionId);
            if (entry) entry.index = undefined;
        }
    }
}
