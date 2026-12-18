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

import { Code, ConnectError } from '@connectrpc/connect';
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
/**
 * How long a repo stays watched after its last Explorer closes. Adding a
 * recursive watch walks the whole tree (~0.3 s on a large repo), and a page
 * drops and re-adds its subscription whenever its watch stream reopens.
 */
export const EXPLORER_KEEP_ALIVE_MS = 30_000;

interface WatchEntry {
    refs: number;
    subscriptionId?: number;
    starting?: Promise<boolean>;
    /** Pending stop after the last release (keep-alive). */
    stopTimer?: ReturnType<typeof setTimeout>;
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
    private readonly listeners = new Set<(workspaceId: string, change: ExplorerChange) => void>();
    private disposed = false;

    constructor(
        private readonly resolveRoot: (workspaceId: string) => Promise<string | undefined>,
        onChange?: (workspaceId: string, change: ExplorerChange) => void,
        private readonly watchService: NativeWatchServiceLike = getNativeWatchService(),
        private readonly keepAliveMs = EXPLORER_KEEP_ALIVE_MS,
    ) {
        if (onChange) this.listeners.add(onChange);
    }

    /** Hear every change of every watched workspace. Returns an unsubscribe function. */
    listen(listener: (workspaceId: string, change: ExplorerChange) => void): () => void {
        this.listeners.add(listener);
        return () => { this.listeners.delete(listener); };
    }

    private onChange(workspaceId: string, change: ExplorerChange): void {
        for (const listener of [...this.listeners]) listener(workspaceId, change);
    }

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
        if (entry.stopTimer) {
            clearTimeout(entry.stopTimer);
            entry.stopTimer = undefined;
        }
        if (entry.subscriptionId !== undefined) return Promise.resolve(true);
        entry.starting ??= this.start(workspaceId, entry);
        return entry.starting;
    }

    /** Drop one reference; the native subscription ends {@link EXPLORER_KEEP_ALIVE_MS} after the last one. */
    release(workspaceId: string): void {
        const entry = this.entries.get(workspaceId);
        if (!entry) return;
        entry.refs--;
        if (entry.refs > 0) return;
        // Still starting, or nothing to keep: stop now (start sees the entry gone).
        if (entry.subscriptionId === undefined || this.keepAliveMs <= 0) {
            this.stop(workspaceId, entry);
            return;
        }
        if (entry.stopTimer) clearTimeout(entry.stopTimer);
        entry.stopTimer = setTimeout(() => {
            entry.stopTimer = undefined;
            if (entry.refs <= 0) this.stop(workspaceId, entry);
        }, this.keepAliveMs);
        entry.stopTimer.unref?.();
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
            const options = {
                workspaceId, root, recursive: true, debounceMs: EXPLORER_DEBOUNCE_MS,
                ignoreDirs: EXPLORER_IGNORE_DIRS, extensions: [], respectGitignore: true,
            };
            const onBatch = (batch: WatchBatch) => {
                if (entry.subscriptionId !== batch.subscriptionId) return;
                if (!batch.rescan && batch.paths.length === 0) return;
                this.onChange(workspaceId, explorerChangeFromBatch(batch));
            };
            // Off the event loop where the addon can: adding a recursive watch walks the tree.
            const id = this.watchService.subscribeAsync
                ? await this.watchService.subscribeAsync(options, onBatch)
                : this.watchService.subscribe(options, onBatch);
            if (this.entries.get(workspaceId) !== entry || this.disposed) {
                // Released while the watch was being added.
                try { this.watchService.unsubscribe(id); } catch { /* service already disposed */ }
                return false;
            }
            entry.subscriptionId = id;
            return true;
        } catch (err) {
            getServerLogger().warn({ err, workspaceId }, 'Explorer live updates unavailable; clients will poll');
            return false;
        } finally {
            entry.starting = undefined;
        }
    }

    private stop(workspaceId: string, entry: WatchEntry): void {
        if (entry.stopTimer) {
            clearTimeout(entry.stopTimer);
            entry.stopTimer = undefined;
        }
        if (this.entries.get(workspaceId) === entry) this.entries.delete(workspaceId);
        if (entry.subscriptionId !== undefined) {
            const id = entry.subscriptionId;
            entry.subscriptionId = undefined;
            try { this.watchService.unsubscribe(id); } catch { /* service already disposed */ }
        }
    }
}

/**
 * EventService.Watch `files` target: watch one repo while the subscription is
 * open. `synced` once its watcher runs, then a `filesChanged` per change; a
 * repo that cannot be watched ends the subscription as unavailable.
 */
export async function* watchRepoFiles(
    watcher: Pick<ExplorerWatcher, 'acquire' | 'release' | 'listen'>,
    repoId: string,
    signal: AbortSignal,
): AsyncGenerator<{ event: { case: 'synced'; value: true } | { case: 'filesChanged'; value: ExplorerChange } }> {
    if (!repoId) throw new ConnectError('repo_id is required', Code.InvalidArgument);
    const pending: ExplorerChange[] = [];
    let wake: (() => void) | undefined;
    const unlisten = watcher.listen((workspaceId, change) => {
        if (workspaceId !== repoId) return;
        pending.push(change);
        wake?.();
    });
    const onAbort = () => wake?.();
    signal.addEventListener('abort', onAbort);
    try {
        const live = await watcher.acquire(repoId);
        try {
            if (!live) throw new ConnectError(`cannot watch the files of ${repoId}`, Code.Unavailable);
            yield { event: { case: 'synced', value: true } };
            while (!signal.aborted) {
                const change = pending.shift();
                if (change) {
                    yield { event: { case: 'filesChanged', value: change } };
                    continue;
                }
                await new Promise<void>(resolve => { wake = resolve; });
                wake = undefined;
            }
        } finally {
            watcher.release(repoId);
        }
    } finally {
        unlisten();
        signal.removeEventListener('abort', onAbort);
    }
}
