/**
 * Tests for workspace-scoped timer management: start, stop, startAll, dispose.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { NotesGitTimerManager } from '../../src/server/notes/git/notes-git-timer-manager';
import { getRepoDataPath } from '@plusplusoneplusplus/forge';
import { writeRepoPreferences } from '../../src/server/preferences-handler';

// ============================================================================
// Tests
// ============================================================================

describe('NotesGitTimerManager', () => {
    let tmpDir: string;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'timer-manager-test-'));
    });

    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('stopForWorkspace removes the timer', () => {
        const mgr = new NotesGitTimerManager();
        mgr.startForWorkspace('ws1', '/tmp/notes', 60_000);
        mgr.stopForWorkspace('ws1');

        expect(mgr.getTimer('ws1')).toBeUndefined();
    });

    it('startForWorkspace replaces existing timer (idempotent restart)', () => {
        const mgr = new NotesGitTimerManager();
        mgr.startForWorkspace('ws1', '/tmp/notes', 60_000);
        const first = mgr.getTimer('ws1');

        mgr.startForWorkspace('ws1', '/tmp/notes', 120_000);
        const second = mgr.getTimer('ws1');

        expect(second).toBeDefined();
        expect(second).not.toBe(first);

        mgr.dispose();
    });

    it('dispose stops all timers', () => {
        const mgr = new NotesGitTimerManager();
        mgr.startForWorkspace('ws1', '/tmp/notes', 60_000);
        mgr.startForWorkspace('ws2', '/tmp/notes2', 60_000);

        mgr.dispose();

        expect(mgr.getTimer('ws1')).toBeUndefined();
        expect(mgr.getTimer('ws2')).toBeUndefined();
    });

    it('startAll restores timers for workspaces with enabled autocommit', async () => {
        const wsId = 'ws-startall';
        const notesDir = getRepoDataPath(tmpDir, wsId, 'notes');
        fs.mkdirSync(notesDir, { recursive: true });

        writeRepoPreferences(tmpDir, wsId, {
            notesGit: {
                enabled: true,
                autoCommit: { enabled: true, intervalMs: 300_000 },
            },
        });

        const mockStore: any = {
            getWorkspaces: vi.fn().mockResolvedValue([
                { id: wsId, rootPath: '/some/path' },
            ]),
        };

        const mgr = new NotesGitTimerManager();
        await mgr.startAll(mockStore, tmpDir);

        expect(mgr.getTimer(wsId)).toBeDefined();

        mgr.dispose();
    });

    it('startAll skips workspaces without autocommit enabled', async () => {
        const wsId = 'ws-no-autocommit';
        writeRepoPreferences(tmpDir, wsId, {
            notesGit: { enabled: false },
        });

        const mockStore: any = {
            getWorkspaces: vi.fn().mockResolvedValue([
                { id: wsId, rootPath: '/some/path' },
            ]),
        };

        const mgr = new NotesGitTimerManager();
        await mgr.startAll(mockStore, tmpDir);

        expect(mgr.getTimer(wsId)).toBeUndefined();

        mgr.dispose();
    });
});
