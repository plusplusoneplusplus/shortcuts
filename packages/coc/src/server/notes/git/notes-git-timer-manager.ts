import * as fs from 'fs';
import * as path from 'path';
import { internalChannel, storeOwner } from '@plusplusoneplusplus/coc-native';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { NotesAutoCommitTimer } from './notes-git-autocommit';
import { getNotesRoot } from '../notes-paths';
import { readRepoPreferences } from '../../preferences-handler';

export interface NotesAutoCommitState {
    enabled: boolean;
    intervalMs: number;
    lastCommittedAt: string | null;
    error: string | null;
    gitInitialized: boolean;
}

/** Default auto-commit interval: 30 minutes. */
export const DEFAULT_AUTOCOMMIT_INTERVAL_MS = 30 * 60 * 1_000;

/** The automatic commits of notes, whichever process makes them. */
export interface NotesAutoCommits {
    startForWorkspace(wsId: string, notesDir: string, intervalMs: number): void;
    stopForWorkspace(wsId: string): void;
    startAll(store: ProcessStore, dataDir: string): Promise<void>;
    configureWorkspace(wsId: string, dataDir: string): void | Promise<void>;
    status(wsId: string, dataDir: string): Promise<NotesAutoCommitState>;
    dispose(): void;
}

/** The automatic commits of the process that owns the notes' commits and sync. */
export function createNotesAutoCommits(): NotesAutoCommits {
    return storeOwner('notes_sync') === 'server' ? new FrontNotesAutoCommits() : new NotesGitTimerManager();
}

type LastResult = ReturnType<NotesAutoCommitTimer['getLastResult']>;

/** `coc-server` has the timers (`rust/server/src/notes_sync.rs`), and stops them itself around a sync. */
class FrontNotesAutoCommits implements NotesAutoCommits {
    startForWorkspace(): void {}
    stopForWorkspace(): void {}
    async startAll(): Promise<void> {}
    dispose(): void {}

    async configureWorkspace(wsId: string): Promise<void> {
        await internalChannel().call('notes_sync', 'changed', { repoId: wsId });
    }

    async status(wsId: string, dataDir: string): Promise<NotesAutoCommitState> {
        return autoCommitState(wsId, dataDir, await internalChannel().call<LastResult>('notes_sync', 'last_commit', { repoId: wsId }));
    }
}

async function autoCommitState(wsId: string, dataDir: string, last: LastResult): Promise<NotesAutoCommitState> {
    const autoCommit = readRepoPreferences(dataDir, wsId).notesGit?.autoCommit;
    const gitInitialized = await fs.promises.access(path.join(getNotesRoot(dataDir, wsId), '.git')).then(() => true, () => false);
    return {
        enabled: autoCommit?.enabled ?? false,
        intervalMs: autoCommit?.intervalMs ?? DEFAULT_AUTOCOMMIT_INTERVAL_MS,
        lastCommittedAt: last.committedAt,
        error: last.error,
        gitInitialized,
    };
}

/**
 * Owns one `NotesAutoCommitTimer` per workspace.
 *
 * Lifecycle:
 *   1. `startForWorkspace(wsId, notesDir, intervalMs)` — start/replace timer.
 *   2. `stopForWorkspace(wsId)` — stop and remove timer.
 *   3. `startAll(store, dataDir)` — restore timers on server startup.
 *   4. `dispose()` — stop all timers (call on server shutdown).
 */
export class NotesGitTimerManager implements NotesAutoCommits {
    private timers = new Map<string, NotesAutoCommitTimer>();

    startForWorkspace(wsId: string, notesDir: string, intervalMs: number): void {
        this.stopForWorkspace(wsId);
        const timer = new NotesAutoCommitTimer(notesDir, intervalMs);
        timer.start();
        this.timers.set(wsId, timer);
    }

    stopForWorkspace(wsId: string): void {
        const timer = this.timers.get(wsId);
        if (timer) {
            timer.stop();
            this.timers.delete(wsId);
        }
    }

    getTimer(wsId: string): NotesAutoCommitTimer | undefined {
        return this.timers.get(wsId);
    }

    /**
     * Read per-repo preferences for every known workspace and start timers for
     * those with `notesGit.autoCommit.enabled = true`. Called once on server startup.
     */
    async startAll(store: ProcessStore, dataDir: string): Promise<void> {
        const workspaces = await store.getWorkspaces();
        for (const ws of workspaces) {
            const prefs = readRepoPreferences(dataDir, ws.id);
            if (prefs.notesGit?.autoCommit?.enabled) {
                const intervalMs = prefs.notesGit.autoCommit.intervalMs ?? DEFAULT_AUTOCOMMIT_INTERVAL_MS;
                const notesDir = getNotesRoot(dataDir, ws.id);
                this.startForWorkspace(ws.id, notesDir, intervalMs);
            }
        }
    }

    /**
     * Match one workspace's timer to its `notesGit.autoCommit` preference:
     * start it, restart it with a new interval, or stop it. Called whenever
     * the workspace's preferences change.
     */
    configureWorkspace(wsId: string, dataDir: string): void {
        const autoCommit = readRepoPreferences(dataDir, wsId).notesGit?.autoCommit;
        if (!autoCommit?.enabled) {
            this.stopForWorkspace(wsId);
            return;
        }
        const intervalMs = autoCommit.intervalMs ?? DEFAULT_AUTOCOMMIT_INTERVAL_MS;
        if (this.timers.get(wsId)?.intervalMs === intervalMs) {return;}
        this.startForWorkspace(wsId, getNotesRoot(dataDir, wsId), intervalMs);
    }

    /** What GitService.GetStatus (notes) reports about auto-commit. */
    async status(wsId: string, dataDir: string): Promise<NotesAutoCommitState> {
        return autoCommitState(wsId, dataDir, this.timers.get(wsId)?.getLastResult() ?? { committedAt: null, error: null });
    }

    /** Stop all running timers. Call during server shutdown. */
    dispose(): void {
        for (const timer of this.timers.values()) {
            timer.stop();
        }
        this.timers.clear();
    }
}
