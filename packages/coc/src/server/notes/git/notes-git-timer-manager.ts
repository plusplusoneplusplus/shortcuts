import * as fs from 'fs';
import * as path from 'path';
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

/**
 * Owns one `NotesAutoCommitTimer` per workspace.
 *
 * Lifecycle:
 *   1. `startForWorkspace(wsId, notesDir, intervalMs)` — start/replace timer.
 *   2. `stopForWorkspace(wsId)` — stop and remove timer.
 *   3. `updateInterval(wsId, notesDir, intervalMs)` — replace with new interval.
 *   4. `startAll(store, dataDir)` — restore timers on server startup.
 *   5. `dispose()` — stop all timers (call on server shutdown).
 */
export class NotesGitTimerManager {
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

    updateInterval(wsId: string, notesDir: string, intervalMs: number): void {
        this.startForWorkspace(wsId, notesDir, intervalMs);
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
        const autoCommit = readRepoPreferences(dataDir, wsId).notesGit?.autoCommit;
        const { committedAt, error } = this.timers.get(wsId)?.getLastResult() ?? { committedAt: null, error: null };
        const gitInitialized = await fs.promises.access(path.join(getNotesRoot(dataDir, wsId), '.git')).then(() => true, () => false);
        return {
            enabled: autoCommit?.enabled ?? false,
            intervalMs: autoCommit?.intervalMs ?? DEFAULT_AUTOCOMMIT_INTERVAL_MS,
            lastCommittedAt: committedAt,
            error,
            gitInitialized,
        };
    }

    /** Stop all running timers. Call during server shutdown. */
    dispose(): void {
        for (const timer of this.timers.values()) {
            timer.stop();
        }
        this.timers.clear();
    }
}
