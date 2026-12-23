/**
 * Notes git operations for one workspace's notes folder (a separate git repo).
 * GitService answers its `notes = true` requests with these. The repository
 * work and its request checks (paths inside the notes folder, revision
 * format, 404/409 refusals) are the native `notesGitRepo`; what stays here is
 * what touches preferences and timers: the configured origin, and stopping
 * the auto-commit timer around sync, reset-from-origin and deinit.
 */

import { NotesGitError, notesGitRepo, type NativeNotesGitRepo, type NativeNotesGitSyncResult } from '@plusplusoneplusplus/coc-native';
import { getNotesRoot } from '../notes-paths';
import { readRepoPreferences, updateRepoPreferences } from '../../preferences-handler';
import { DEFAULT_AUTOCOMMIT_INTERVAL_MS, type NotesGitTimerManager } from './notes-git-timer-manager';

/** The notes repo, with sync and reset aimed at the configured origin. */
export interface NotesGitOps extends Omit<NativeNotesGitRepo, 'sync' | 'resetFromOrigin'> {
    sync(): Promise<NativeNotesGitSyncResult>;
    resetFromOrigin(): Promise<{ branch: string }>;
}

export function notesGitOps(dataDir: string, workspaceId: string, timerManager?: NotesGitTimerManager): NotesGitOps {
    const notesRoot = getNotesRoot(dataDir, workspaceId);
    const repo = notesGitRepo(notesRoot);

    const origin = () => {
        const prefs = readRepoPreferences(dataDir, workspaceId);
        const remoteUrl = prefs.notesGit?.remoteUrl?.trim();
        if (!remoteUrl) {throw new NotesGitError(400, 'No notes origin remote URL is configured');}
        return { prefs, remoteUrl, branch: prefs.notesGit?.branch?.trim() || 'main' };
    };
    const restartTimer = (prefs: ReturnType<typeof readRepoPreferences>) => {
        if (timerManager && prefs.notesGit?.autoCommit?.enabled) {
            timerManager.startForWorkspace(workspaceId, notesRoot, prefs.notesGit.autoCommit.intervalMs ?? DEFAULT_AUTOCOMMIT_INTERVAL_MS);
        }
    };

    return {
        status: () => repo.status(),
        log: (limit, offset) => repo.log(limit, offset),
        fileLog: (relPath, limit) => repo.fileLog(relPath, limit),
        diff: hash => repo.diff(hash),
        readRevision: (hash, relPath) => repo.readRevision(hash, relPath),
        init: () => repo.init(),
        commit: (message, paths) => repo.commit(message, paths),
        restoreFile: (relPath, hash) => repo.restoreFile(relPath, hash),

        async deinit() {
            timerManager?.stopForWorkspace(workspaceId);
            if (readRepoPreferences(dataDir, workspaceId).notesGit?.autoCommit?.enabled) {
                await updateRepoPreferences(dataDir, workspaceId, prefs => ({
                    ...prefs,
                    notesGit: { ...prefs.notesGit, enabled: prefs.notesGit?.enabled ?? false, autoCommit: { enabled: false } },
                }));
            }
            await repo.deinit();
        },

        async sync() {
            const { prefs, remoteUrl, branch } = origin();
            // Stop the auto-commit timer around the sync, then restart it if it was on.
            timerManager?.stopForWorkspace(workspaceId);
            const result = await repo.sync(remoteUrl, branch);
            restartTimer(prefs);
            return result;
        },

        async resetFromOrigin() {
            const { prefs, remoteUrl, branch } = origin();
            timerManager?.stopForWorkspace(workspaceId);
            const result = await repo.resetFromOrigin(remoteUrl, branch);
            // The notes folder is now a real clone with an origin: keep tracking on.
            await updateRepoPreferences(dataDir, workspaceId, current => ({ ...current, notesGit: { ...current.notesGit, enabled: true } }));
            restartTimer(prefs);
            return result;
        },
    };
}
