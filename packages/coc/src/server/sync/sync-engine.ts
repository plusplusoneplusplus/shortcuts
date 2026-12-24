/**
 * Git-backed sync engine for My Work / My Life notes.
 *
 * Each workspace gets its own SyncEngine instance. The engine
 * clones/pulls/pushes a user-configured Git remote to synchronize
 * note files across machines.
 *
 * Mapping (per workspace):
 *   ~/.coc/repos/<workspaceId>/notes/  ↔  ~/.coc/sync/<sync-subfolder>/
 *
 * The sync itself (lock, copies, merges, push, and their order) is native:
 * `coc-native`'s `runNotesSync`. This file owns the {@link SyncStatus}, the
 * timer, the logger and the AI resolver.
 */

import * as os from 'os';
import * as path from 'path';
import { DEFAULT_SYNC_INTERVAL_MINUTES, MAX_SYNC_BACKOFF_MINUTES } from './sync-constants';
import { internalChannel, readSyncReconcileMarker, readSyncResolutionMarker, runNotesSync, syncReconcileReport } from '@plusplusoneplusplus/coc-native';
import { DEFAULT_LOGGER } from './sync-types';
import type { SyncStatus, SyncEngineOptions, SyncLogger } from './sync-types';
import { SyncScheduler } from './sync-scheduler';

export { DEFAULT_SYNC_INTERVAL_MINUTES, MAX_SYNC_BACKOFF_MINUTES };
export { nextSyncDelayMs, SyncScheduler } from './sync-scheduler';
export type { SyncStatus, SyncEngineOptions, SyncLogger } from './sync-types';

/** The sync of one workspace's notes, whichever process runs it. */
export interface NotesMirrorEngine {
    getStatus(): SyncStatus | Promise<SyncStatus>;
    start(gitRemote: string, intervalMinutes: number): Promise<void>;
    stop(): void;
    triggerSync(gitRemote: string): Promise<SyncStatus>;
}

/**
 * The sync `coc-server` runs (`rust/server/src/notes_sync.rs`). It reads the
 * remote and the interval from the preferences, also when it starts.
 */
export class FrontSyncEngine implements NotesMirrorEngine {
    constructor(private readonly workspaceId: string) {}

    getStatus(): Promise<SyncStatus> {
        return internalChannel().call('notes_sync', 'mirror', {});
    }

    async start(): Promise<void> {
        await internalChannel().call('notes_sync', 'changed', { repoId: this.workspaceId, sync: true });
    }

    stop(): void {}

    triggerSync(): Promise<SyncStatus> {
        return internalChannel().call('notes_sync', 'sync_mirror', {});
    }
}

export class SyncEngine implements NotesMirrorEngine {
    private readonly workspaceId: string;
    private readonly syncRepoDir: string;
    private readonly lockPath: string;
    private readonly logger: SyncLogger;
    private readonly localDir: string;

    private status: SyncStatus = {
        inProgress: false,
        lastSyncTime: null,
        lastError: null,
        enabled: false,
        reconcileInProgress: false,
        reconcileReport: null,
        pushPending: false,
        lastPushError: null,
        lastResolution: null,
    };

    private readonly aiInvoker: SyncEngineOptions['aiInvoker'];
    private readonly scheduler: SyncScheduler;

    /** The remote of the most recent sync, so a scheduled tick knows where to push. */
    private gitRemoteCache: string = '';

    constructor(opts: SyncEngineOptions) {
        this.workspaceId = opts.workspaceId;
        const syncSubfolder = opts.workspaceId.replace(/_/g, '-');
        this.syncRepoDir = path.join(opts.dataDir, 'sync', syncSubfolder);
        // Beside the mirror, never inside it. A lock in the working tree is a
        // file the mirror has to keep explaining away: `git clone .` refuses a
        // directory holding one, `git add -A` commits it to the user's notes,
        // and rebuilding the mirror would delete the lock out from under the
        // tick holding it.
        this.lockPath = path.join(opts.dataDir, 'sync', `${syncSubfolder}.lock`);
        this.logger = opts.logger ?? DEFAULT_LOGGER;
        this.localDir = path.join(opts.dataDir, 'repos', opts.workspaceId, 'notes');

        this.aiInvoker = opts.aiInvoker;
        this.scheduler = new SyncScheduler({
            logger: this.logger,
            maxBackoffMs: MAX_SYNC_BACKOFF_MINUTES * 60_000,
            tick: () => this.performSync(this.gitRemoteCache).catch(() => {}),
            didFail: () => this.status.lastError !== null,
            shouldRun: () => this.status.enabled,
        });
    }

    /** Returns the current sync status. */
    getStatus(): SyncStatus {
        return { ...this.status };
    }

    /**
     * Start (or reconfigure) the sync engine: do an initial sync, then schedule
     * periodic syncs. Passing an empty gitRemote disables the engine and stops
     * any running timer — useful when the user clears the remote in settings.
     */
    async start(gitRemote: string, intervalMinutes: number): Promise<void> {
        if (!gitRemote) {
            this.logger.info(`Sync disabled for ${this.workspaceId} (no gitRemote configured)`);
            this.status.enabled = false;
            this.gitRemoteCache = '';
            this.scheduler.stop();
            return;
        }

        this.status.enabled = true;
        this.logger.info(`Starting sync engine for ${this.workspaceId}`);

        // The merge that made this mirror's baseline may have happened on a
        // previous run of the server. Its summary is the user's one account of
        // which notes got combined, so read it back rather than showing nothing.
        this.status.reconcileReport = syncReconcileReport(await readSyncReconcileMarker(this.syncRepoDir));
        // The last steady-state auto-merge may likewise predate this run; its
        // summary is the only record of which notes were combined for the user
        // (and whether any edit was dropped), so hydrate it the same way.
        this.status.lastResolution = await readSyncResolutionMarker(this.syncRepoDir);

        // Fire-and-forget initial sync — don't block server startup
        this.performSync(gitRemote).catch(() => {});

        this.scheduler.start(intervalMinutes);
    }

    /** Stop the periodic sync timer. */
    stop(): void {
        this.scheduler.stop();
    }

    /**
     * Trigger a one-off sync immediately. Returns when complete.
     * Exposed for the manual-trigger REST endpoint.
     */
    async triggerSync(gitRemote: string): Promise<SyncStatus> {
        await this.performSync(gitRemote);
        return this.getStatus();
    }

    /** Run one sync, unless one is already running here. */
    private async performSync(gitRemote: string): Promise<void> {
        if (this.status.inProgress) {
            this.logger.warn('Sync already in progress, skipping');
            return;
        }
        this.gitRemoteCache = gitRemote;
        const { aiInvoker } = this;
        try {
            await runNotesSync({
                syncRepoDir: this.syncRepoDir,
                localDir: this.localDir,
                lockPath: this.lockPath,
                gitRemote,
                hostname: os.hostname(),
                pushPending: this.status.pushPending,
            }, {
                log: (level, message) => this.logger[level](message),
                status: changes => { Object.assign(this.status, changes); },
                resolve: aiInvoker && (prompt => aiInvoker(prompt)),
            });
        } catch (err: unknown) {
            // The native side is missing or stopped; it reports everything else.
            const message = err instanceof Error ? err.message : String(err);
            this.logger.error(`Sync failed: ${message}`);
            Object.assign(this.status, { lastError: message, inProgress: false, reconcileInProgress: false });
        }
    }
}
