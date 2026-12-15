/**
 * Notes git operations for one workspace's notes folder (a separate git repo).
 * GitService answers its `notes = true` requests with these. They keep the
 * rules the old `/api/workspaces/:id/notes/git/*` routes had: paths stay inside
 * the notes folder, the auto-commit timer is stopped around sync and
 * reset-from-origin, and the configured origin comes from repo preferences.
 */

import * as fs from 'fs';
import * as path from 'path';
import { isWithinDirectory } from '@plusplusoneplusplus/coc-core/platform';
import { execGitAsync } from '@plusplusoneplusplus/forge/git';
import { getNotesRoot } from '../notes-paths';
import type { NoteFileVersion, NotesGitDiff, NotesGitLogEntry, NotesGitStatus } from '@plusplusoneplusplus/coc-shared/coc';
import { NotesGitService } from './notes-git-service';
import { readRepoPreferences, writeRepoPreferences } from '../../preferences-handler';
import { DEFAULT_AUTOCOMMIT_INTERVAL_MS, type NotesGitTimerManager } from './notes-git-timer-manager';

/** A refused notes git request: 400 bad input, 403 outside the notes folder, 404 unknown revision, 409 not initialized. */
export class NotesGitError extends Error {
    constructor(readonly status: 400 | 403 | 404 | 409 | 500, message: string) {
        super(message);
        this.name = 'NotesGitError';
    }
}

const HASH = /^[a-f0-9]{4,40}$/;

function isMissingRevision(raw: string): boolean {
    const message = raw.toLowerCase();
    return message.includes('does not exist') || message.includes('bad object') || message.includes('unknown revision')
        || message.includes('not a valid object') || message.includes('bad file') || message.includes('path') || message.includes('not in \'');
}

export interface NotesGitOps {
    status(): Promise<NotesGitStatus>;
    log(limit: number, offset: number): Promise<NotesGitLogEntry[]>;
    fileLog(relPath: string, limit: number): Promise<NoteFileVersion[]>;
    diff(hash?: string): Promise<NotesGitDiff>;
    readRevision(hash: string, relPath: string): Promise<string>;
    init(): Promise<void>;
    deinit(): Promise<void>;
    sync(): Promise<{ branch: string; committed: boolean; pulled: boolean; pushed: boolean }>;
    resetFromOrigin(): Promise<{ branch: string }>;
    commit(message?: string, paths?: string[]): Promise<{ committed: boolean; hash?: string; message?: string }>;
    restoreFile(relPath: string, hash: string): Promise<{ mtimeMs: number }>;
}

export function notesGitOps(dataDir: string, workspaceId: string, timerManager?: NotesGitTimerManager): NotesGitOps {
    const notesRoot = getNotesRoot(dataDir, workspaceId);
    const service = new NotesGitService(notesRoot);

    const inside = (relPath: string): string => {
        if (!relPath || !relPath.trim()) {throw new NotesGitError(400, 'path is required');}
        const resolved = path.resolve(notesRoot, relPath);
        if (!isWithinDirectory(resolved, notesRoot)) {throw new NotesGitError(403, 'Access denied: path is outside notes directory');}
        return resolved;
    };
    const hash = (value: string) => {
        if (!HASH.test(value)) {throw new NotesGitError(400, 'Invalid commit hash: must be 4-40 hex characters');}
        return value;
    };
    const initialized = async () => {
        if (!(await service.isInitialized())) {throw new NotesGitError(409, 'Notes git repository is not initialized');}
    };
    const origin = () => {
        const prefs = readRepoPreferences(dataDir, workspaceId);
        const remoteUrl = prefs.notesGit?.remoteUrl?.trim();
        if (!remoteUrl) {throw new NotesGitError(400, 'No notes origin remote URL is configured');}
        return { prefs, remoteUrl, branch: prefs.notesGit?.branch?.trim() || 'main' };
    };
    /** Stop the auto-commit timer around `work`, then restart it if it was on. */
    const withTimerPaused = async <T>(prefs: ReturnType<typeof readRepoPreferences>, work: () => Promise<T>): Promise<T> => {
        timerManager?.stopForWorkspace(workspaceId);
        const result = await work();
        if (timerManager && prefs.notesGit?.autoCommit?.enabled) {
            timerManager.startForWorkspace(workspaceId, notesRoot, prefs.notesGit.autoCommit.intervalMs ?? DEFAULT_AUTOCOMMIT_INTERVAL_MS);
        }
        return result;
    };

    return {
        async status() {
            try {
                await fs.promises.access(notesRoot);
            } catch {
                return { initialized: false, branch: '', clean: true, staged: [], unstaged: [], untracked: [], totalChanges: 0, hasUpstream: false, ahead: null, behind: null };
            }
            return service.getStatus();
        },

        log: (limit, offset) => service.getLog(Math.min(Math.max(limit, 0) || 20, 100), Math.max(offset, 0)),

        fileLog(relPath, limit) {
            inside(relPath);
            return service.getFileLog(relPath, Math.min(Math.max(limit, 1), 200));
        },

        async diff(sha) {
            if (sha) {hash(sha);}
            try {
                return await service.getDiff(sha);
            } catch (err) {
                const message = err instanceof Error ? err.message : String(err);
                if (sha && isMissingRevision(message)) {throw new NotesGitError(404, `Commit not found: ${sha}`);}
                throw err;
            }
        },

        async readRevision(sha, relPath) {
            hash(sha);
            inside(relPath);
            try {
                return await service.getFileContentAtRevision(sha, relPath);
            } catch (err) {
                const message = err instanceof Error ? err.message : String(err);
                if (isMissingRevision(message)) {throw new NotesGitError(404, `File not found at revision ${sha}`);}
                throw err;
            }
        },

        async init() {
            await fs.promises.mkdir(notesRoot, { recursive: true });
            await service.init();
        },

        async deinit() {
            timerManager?.stopForWorkspace(workspaceId);
            const prefs = readRepoPreferences(dataDir, workspaceId);
            if (prefs.notesGit?.autoCommit?.enabled) {
                writeRepoPreferences(dataDir, workspaceId, {
                    ...prefs,
                    notesGit: { ...prefs.notesGit, enabled: prefs.notesGit?.enabled ?? false, autoCommit: { enabled: false } },
                });
            }
            await service.deinit();
        },

        async sync() {
            const { prefs, remoteUrl, branch } = origin();
            try {
                return await withTimerPaused(prefs, () => service.sync(remoteUrl, branch));
            } catch (err) {
                if (err instanceof Error && err.message.includes('not initialized')) {throw new NotesGitError(409, 'Notes git repository is not initialized');}
                throw err;
            }
        },

        async resetFromOrigin() {
            const { prefs, remoteUrl, branch } = origin();
            timerManager?.stopForWorkspace(workspaceId);
            const result = await service.resetFromOrigin(remoteUrl, branch);
            // The notes folder is now a real clone with an origin: keep tracking on.
            writeRepoPreferences(dataDir, workspaceId, { ...prefs, notesGit: { ...prefs.notesGit, enabled: true } });
            if (timerManager && prefs.notesGit?.autoCommit?.enabled) {
                timerManager.startForWorkspace(workspaceId, notesRoot, prefs.notesGit.autoCommit.intervalMs ?? DEFAULT_AUTOCOMMIT_INTERVAL_MS);
            }
            return { branch: result.branch };
        },

        async commit(message, paths) {
            if (message !== undefined && message.length > 500) {throw new NotesGitError(400, 'Commit message must be at most 500 characters');}
            if (!paths || paths.length === 0) {
                try {
                    return await service.commit(message);
                } catch (err) {
                    if (err instanceof Error && err.message.includes('not initialized')) {throw new NotesGitError(409, 'Notes git repository is not initialized');}
                    throw err;
                }
            }
            // Only these files: a named checkpoint of one note.
            if (!message) {throw new NotesGitError(400, 'message is required when committing paths');}
            paths.forEach(inside);
            await initialized();
            await execGitAsync(['add', '--', ...paths], notesRoot);
            const staged = await execGitAsync(['diff', '--cached', '--name-only', '--', ...paths], notesRoot);
            if (!staged.trim()) {throw new NotesGitError(400, 'No changes to commit for these files');}
            await execGitAsync(['commit', '-m', message, '--', ...paths], notesRoot);
            const sha = (await execGitAsync(['rev-parse', 'HEAD'], notesRoot)).trim();
            return { committed: true, hash: sha, message };
        },

        async restoreFile(relPath, sha) {
            const resolved = inside(relPath);
            hash(sha);
            await initialized();
            const content = await this.readRevision(sha, relPath);
            const tmpPath = `${resolved}.tmp`;
            await fs.promises.mkdir(path.dirname(resolved), { recursive: true });
            await fs.promises.writeFile(tmpPath, content, 'utf-8');
            await fs.promises.rename(tmpPath, resolved);
            return { mtimeMs: (await fs.promises.stat(resolved)).mtimeMs };
        },
    };
}
