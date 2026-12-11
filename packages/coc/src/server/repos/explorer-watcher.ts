/**
 * ExplorerWatcher — on-demand native file watching for open File Explorers.
 *
 * A repo is watched only while at least one dashboard Explorer for it is open
 * (`acquire` / `release` are reference counted by connection); the last
 * release ends the native subscription.
 *
 * Each native batch becomes an {@link ExplorerChange}: the repo-relative
 * directories whose listings changed (`''` is the repo root), or `rescan` when
 * the watcher cannot say which (a directory was created, removed or renamed, a
 * .gitignore changed, or the OS dropped events).
 */

import { getServerLogger } from '../logging/server-logger';
import { getNativeWatchService, type NativeWatchServiceLike, type WatchBatch } from '../shared/native-watch-service';

export interface ExplorerChange {
    /** Repo-relative directories (`/` separators, `''` = root) whose listing changed. */
    dirs: string[];
    /** True when the change cannot be localized: reload every loaded directory. */
    rescan: boolean;
}

/** Directories the tree never shows or that churn constantly. `.git` is always excluded natively. */
const EXPLORER_IGNORE_DIRS = ['node_modules'];
const EXPLORER_DEBOUNCE_MS = 150;

interface WatchEntry {
    refs: number;
    subscriptionId?: number;
    starting?: Promise<boolean>;
}

/** Parent directories of changed paths, deduplicated, `''` for root-level files. */
export function explorerChangeFromBatch(batch: Pick<WatchBatch, 'paths' | 'rescan'>): ExplorerChange {
    if (batch.rescan) return { dirs: [], rescan: true };
    const dirs = new Set<string>();
    for (const raw of batch.paths) {
        const path = raw.replace(/\\/g, '/').replace(/\/+$/, '');
        const slash = path.lastIndexOf('/');
        dirs.add(slash < 0 ? '' : path.slice(0, slash));
    }
    return { dirs: [...dirs], rescan: false };
}

export class ExplorerWatcher {
    private readonly entries = new Map<string, WatchEntry>();
    private disposed = false;

    constructor(
        private readonly resolveRoot: (workspaceId: string) => Promise<string | undefined>,
        private readonly onChange: (workspaceId: string, change: ExplorerChange) => void,
        private readonly watchService: NativeWatchServiceLike = getNativeWatchService(),
    ) {}

    /**
     * Start (or join) watching a workspace. Resolves to whether live updates are
     * running; `false` means the caller should fall back to polling.
     */
    acquire(workspaceId: string): Promise<boolean> {
        if (this.disposed) return Promise.resolve(false);
        let entry = this.entries.get(workspaceId);
        if (!entry) {
            entry = { refs: 0 };
            this.entries.set(workspaceId, entry);
        }
        entry.refs++;
        if (entry.subscriptionId !== undefined) return Promise.resolve(true);
        entry.starting ??= this.start(workspaceId, entry);
        return entry.starting;
    }

    /** Drop one reference; the native subscription ends with the last one. */
    release(workspaceId: string): void {
        const entry = this.entries.get(workspaceId);
        if (!entry) return;
        entry.refs--;
        if (entry.refs <= 0) this.stop(workspaceId, entry);
    }

    isWatching(workspaceId: string): boolean {
        return this.entries.get(workspaceId)?.subscriptionId !== undefined;
    }

    dispose(): void {
        this.disposed = true;
        for (const [workspaceId, entry] of [...this.entries]) this.stop(workspaceId, entry);
    }

    private async start(workspaceId: string, entry: WatchEntry): Promise<boolean> {
        try {
            const root = await this.resolveRoot(workspaceId);
            // Released (or disposed) while the root was resolving: nothing to watch.
            if (!root || this.entries.get(workspaceId) !== entry || this.disposed) return false;
            entry.subscriptionId = this.watchService.subscribe({
                workspaceId, root, recursive: true, debounceMs: EXPLORER_DEBOUNCE_MS,
                ignoreDirs: EXPLORER_IGNORE_DIRS, extensions: [], respectGitignore: true,
            }, batch => {
                if (entry.subscriptionId !== batch.subscriptionId) return;
                if (!batch.rescan && batch.paths.length === 0) return;
                this.onChange(workspaceId, explorerChangeFromBatch(batch));
            });
            return true;
        } catch (err) {
            getServerLogger().warn({ err, workspaceId }, 'Explorer live updates unavailable; clients will poll');
            return false;
        } finally {
            entry.starting = undefined;
        }
    }

    private stop(workspaceId: string, entry: WatchEntry): void {
        if (this.entries.get(workspaceId) === entry) this.entries.delete(workspaceId);
        if (entry.subscriptionId !== undefined) {
            const id = entry.subscriptionId;
            entry.subscriptionId = undefined;
            try { this.watchService.unsubscribe(id); } catch { /* service already disposed */ }
        }
    }
}
