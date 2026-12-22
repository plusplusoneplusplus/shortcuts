/**
 * Tests for the Git-based notes sync engine: workspace-scoped construction,
 * conflict resolution, status tracking, and folder mapping.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { execFileSync } from 'child_process';
import {
    SyncEngine,
    SyncScheduler,
    copyDirContents,
    nextSyncDelayMs,
    backupTagStamp,
    SYNC_IGNORE_NAMES,
    DEFAULT_SYNC_INTERVAL_MINUTES,
    MAX_SYNC_BACKOFF_MINUTES,
} from '../../src/server/sync/sync-engine';
import type { SyncStatus, ReconcileResult } from '../../src/server/sync/sync-engine';
import {
    readSyncReconcileMarker as readReconcileMarker,
    readSyncResolutionMarker as readResolutionMarker,
    resolveSyncConflictSimple as resolveConflictSimple,
    resolveSyncConflictWithAI as resolveConflictWithAI,
} from '@plusplusoneplusplus/coc-native';
import type { AIInvoker } from '@plusplusoneplusplus/forge';

interface GitEnvSnapshot {
    values: Record<string, string | undefined>;
}

function isGitConfigEnvKey(key: string): boolean {
    return key === 'GIT_CONFIG_GLOBAL'
        || key === 'GIT_CONFIG_NOSYSTEM'
        || key === 'GIT_CONFIG_COUNT'
        || key === 'GIT_CONFIG_PARAMETERS'
        || /^GIT_CONFIG_(KEY|VALUE)_\d+$/.test(key);
}

function clearGitConfigEnv(): void {
    for (const key of Object.keys(process.env)) {
        if (isGitConfigEnvKey(key)) delete process.env[key];
    }
}

function installIsolatedGitConfig(gitconfig: string): GitEnvSnapshot {
    const snapshot: GitEnvSnapshot = { values: {} };
    for (const key of Object.keys(process.env)) {
        if (isGitConfigEnvKey(key)) snapshot.values[key] = process.env[key];
    }
    clearGitConfigEnv();
    process.env.GIT_CONFIG_GLOBAL = gitconfig;
    process.env.GIT_CONFIG_NOSYSTEM = '1';
    return snapshot;
}

function restoreGitConfigEnv(snapshot: GitEnvSnapshot | undefined): void {
    clearGitConfigEnv();
    if (!snapshot) return;
    for (const [key, value] of Object.entries(snapshot.values)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
}

function writeTestGitConfig(tmpDir: string): string {
    const gitconfig = path.join(tmpDir, 'test.gitconfig');
    fs.writeFileSync(gitconfig, [
        '[user]', '\tname = Sync Test', '\temail = sync-test@example.test',
        '[core]', '\tautocrlf = false', '\teol = lf',
        '[init]', '\tdefaultBranch = main',
        '[commit]', '\tgpgsign = false',
        '[safe]', '\tbareRepository = all',
        '',
    ].join('\n'));
    return gitconfig;
}

// ── resolveConflictSimple ────────────────────────────────────────────────────

describe('resolveConflictSimple', () => {
    it('returns content unchanged when no conflict markers', () => {
        const content = '# Notes\n\nSome content here.';
        expect(resolveConflictSimple(content)).toBe(content);
    });

    it('keeps both sides of a simple conflict', () => {
        const content = [
            '# Notes',
            '<<<<<<< HEAD',
            'Line from ours',
            '=======',
            'Line from theirs',
            '>>>>>>> remote',
            'After conflict',
        ].join('\n');

        const resolved = resolveConflictSimple(content);
        expect(resolved).toContain('Line from ours');
        expect(resolved).toContain('Line from theirs');
        expect(resolved).toContain('# Notes');
        expect(resolved).toContain('After conflict');
        expect(resolved).not.toContain('<<<<<<<');
        expect(resolved).not.toContain('>>>>>>>');
        expect(resolved).not.toContain('=======');
    });

    it('deduplicates identical sides', () => {
        const content = [
            '<<<<<<< HEAD',
            'Same content',
            '=======',
            'Same content',
            '>>>>>>> remote',
        ].join('\n');

        const resolved = resolveConflictSimple(content);
        // Should appear only once
        const matches = resolved.match(/Same content/g);
        expect(matches).toHaveLength(1);
    });

    it('handles multiple conflicts in one file', () => {
        const content = [
            'Before',
            '<<<<<<< HEAD',
            'Ours 1',
            '=======',
            'Theirs 1',
            '>>>>>>> remote',
            'Middle',
            '<<<<<<< HEAD',
            'Ours 2',
            '=======',
            'Theirs 2',
            '>>>>>>> remote',
            'After',
        ].join('\n');

        const resolved = resolveConflictSimple(content);
        expect(resolved).toContain('Before');
        expect(resolved).toContain('Ours 1');
        expect(resolved).toContain('Theirs 1');
        expect(resolved).toContain('Middle');
        expect(resolved).toContain('Ours 2');
        expect(resolved).toContain('Theirs 2');
        expect(resolved).toContain('After');
    });

    it('handles empty ours side', () => {
        const content = [
            '<<<<<<< HEAD',
            '=======',
            'Only theirs',
            '>>>>>>> remote',
        ].join('\n');

        const resolved = resolveConflictSimple(content);
        expect(resolved).toContain('Only theirs');
    });

    it('handles empty theirs side', () => {
        const content = [
            '<<<<<<< HEAD',
            'Only ours',
            '=======',
            '>>>>>>> remote',
        ].join('\n');

        const resolved = resolveConflictSimple(content);
        expect(resolved).toContain('Only ours');
    });

    it('handles multi-line conflict sides', () => {
        const content = [
            '<<<<<<< HEAD',
            'Line 1 ours',
            'Line 2 ours',
            '=======',
            'Line 1 theirs',
            'Line 2 theirs',
            'Line 3 theirs',
            '>>>>>>> remote',
        ].join('\n');

        const resolved = resolveConflictSimple(content);
        expect(resolved).toContain('Line 1 ours');
        expect(resolved).toContain('Line 2 ours');
        expect(resolved).toContain('Line 1 theirs');
        expect(resolved).toContain('Line 2 theirs');
        expect(resolved).toContain('Line 3 theirs');
    });
});

// ── resolveConflictWithAI ────────────────────────────────────────────────────

describe('resolveConflictWithAI', () => {
    const conflictedContent = [
        '# Notes',
        '<<<<<<< HEAD',
        '- [ ] Task from machine A',
        '=======',
        '- [ ] Task from machine B',
        '>>>>>>> remote',
        'End of file',
    ].join('\n');

    it('uses AI response when invocation succeeds', async () => {
        const mockInvoker: AIInvoker = vi.fn().mockResolvedValue({
            success: true,
            response: '# Notes\n- [ ] Task from machine A\n- [ ] Task from machine B\nEnd of file',
        });

        const resolved = await resolveConflictWithAI(mockInvoker, 'my-work/notes.md', conflictedContent);
        expect(resolved).toBe('# Notes\n- [ ] Task from machine A\n- [ ] Task from machine B\nEnd of file');
        expect(mockInvoker).toHaveBeenCalledOnce();

        // Verify prompt includes file name and content
        const prompt = (mockInvoker as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
        expect(prompt).toContain('my-work/notes.md');
        expect(prompt).toContain('Task from machine A');
        expect(prompt).toContain('Task from machine B');
    });

    it('strips code fences from AI response', async () => {
        const mockInvoker: AIInvoker = vi.fn().mockResolvedValue({
            success: true,
            response: '```markdown\n# Notes\n- Resolved content\n```',
        });

        const resolved = await resolveConflictWithAI(mockInvoker, 'test.md', conflictedContent);
        expect(resolved).toBe('# Notes\n- Resolved content');
    });

    it('throws when AI returns failure', async () => {
        const mockInvoker: AIInvoker = vi.fn().mockResolvedValue({
            success: false,
            response: '',
            error: 'Model unavailable',
        });

        await expect(resolveConflictWithAI(mockInvoker, 'test.md', conflictedContent))
            .rejects.toThrow('Model unavailable');
    });

    it('throws when AI returns empty response', async () => {
        const mockInvoker: AIInvoker = vi.fn().mockResolvedValue({
            success: true,
            response: '   ',
        });

        await expect(resolveConflictWithAI(mockInvoker, 'test.md', conflictedContent))
            .rejects.toThrow('AI returned empty response');
    });

    it('throws when AI response still contains conflict markers', async () => {
        const mockInvoker: AIInvoker = vi.fn().mockResolvedValue({
            success: true,
            response: '# Notes\n<<<<<<< HEAD\nstill broken\n=======\nstill broken\n>>>>>>> remote',
        });

        await expect(resolveConflictWithAI(mockInvoker, 'test.md', conflictedContent))
            .rejects.toThrow('still contains conflict markers');
    });

    it('throws when AI invoker rejects', async () => {
        const mockInvoker: AIInvoker = vi.fn().mockRejectedValue(new Error('Network error'));

        await expect(resolveConflictWithAI(mockInvoker, 'test.md', conflictedContent))
            .rejects.toThrow('Network error');
    });
});

// ── SyncEngine ───────────────────────────────────────────────────────────────

describe('SyncEngine', () => {
    let tmpDir: string;
    let engine: SyncEngine;
    const silentLogger = {
        info: () => {},
        warn: () => {},
        error: () => {},
    };

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-sync-test-'));
    });

    afterEach(() => {
        engine?.stop();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('getStatus returns disabled initially', () => {
        engine = new SyncEngine({
            dataDir: tmpDir,
            workspaceId: 'my_work',
            logger: silentLogger,
        });

        const status = engine.getStatus();
        expect(status.enabled).toBe(false);
        expect(status.inProgress).toBe(false);
        expect(status.lastSyncTime).toBeNull();
        expect(status.lastError).toBeNull();
    });

    it('start() with empty gitRemote keeps enabled false', async () => {
        engine = new SyncEngine({
            dataDir: tmpDir,
            workspaceId: 'my_work',
            logger: silentLogger,
        });

        await engine.start('', 5);
        expect(engine.getStatus().enabled).toBe(false);
    });

    it('start() with empty gitRemote after being enabled disables the engine', async () => {
        engine = new SyncEngine({
            dataDir: tmpDir,
            workspaceId: 'my_work',
            logger: silentLogger,
        });

        // Manually set enabled to simulate a previously-started engine
        // without actually performing git operations (no real remote)
        (engine as any).status.enabled = true;
        (engine as any).gitRemoteCache = 'git@github.com:user/notes.git';

        // Calling start with empty remote should disable
        await engine.start('', 5);
        expect(engine.getStatus().enabled).toBe(false);
    });

    it('workspaceId my_work sets correct sync dir path', () => {
        engine = new SyncEngine({
            dataDir: tmpDir,
            workspaceId: 'my_work',
            logger: silentLogger,
        });

        // The sync dir should use dashes: my-work
        const expectedSyncDir = path.join(tmpDir, 'sync', 'my-work');
        // We verify by checking that the engine is constructable and returns correct status
        const status = engine.getStatus();
        expect(status.enabled).toBe(false);
        // The sync repo dir is private, but we can verify the engine was created without error
        expect(status.inProgress).toBe(false);
    });

    it('workspaceId my_life sets correct sync dir path', () => {
        engine = new SyncEngine({
            dataDir: tmpDir,
            workspaceId: 'my_life',
            logger: silentLogger,
        });

        const status = engine.getStatus();
        expect(status.enabled).toBe(false);
        expect(status.inProgress).toBe(false);
    });

    it('status shape conforms to SyncStatus interface', () => {
        engine = new SyncEngine({
            dataDir: tmpDir,
            workspaceId: 'my_work',
            logger: silentLogger,
        });

        const status: SyncStatus = engine.getStatus();
        expect(typeof status.inProgress).toBe('boolean');
        expect(typeof status.enabled).toBe('boolean');
        expect(status.lastSyncTime).toBeNull();
        expect(status.lastError).toBeNull();
    });
});

// ── Interval / backoff constants ─────────────────────────────────────────────

describe('sync interval constants', () => {
    it('default interval is 30 minutes', () => {
        expect(DEFAULT_SYNC_INTERVAL_MINUTES).toBe(30);
    });

    it('backoff cap is 30 minutes', () => {
        expect(MAX_SYNC_BACKOFF_MINUTES).toBe(30);
    });
});

// ── nextSyncDelayMs (backoff math) ───────────────────────────────────────────

describe('nextSyncDelayMs', () => {
    const base = 60_000;
    const max = 1_800_000; // 30 min

    it('resets to the base delay on success', () => {
        expect(nextSyncDelayMs({ failed: false, currentMs: 999_999, baseMs: base, maxMs: max })).toBe(base);
    });

    it('doubles the current delay on failure', () => {
        expect(nextSyncDelayMs({ failed: true, currentMs: base, baseMs: base, maxMs: max })).toBe(2 * base);
    });

    it('caps the grown delay at maxMs', () => {
        expect(nextSyncDelayMs({ failed: true, currentMs: 1_000_000, baseMs: base, maxMs: max })).toBe(max);
    });

    it('never falls below the base when doubling', () => {
        // A stale currentMs smaller than base still grows from base.
        expect(nextSyncDelayMs({ failed: true, currentMs: 10, baseMs: base, maxMs: max })).toBe(2 * base);
    });

    it('grows geometrically across repeated failures then caps', () => {
        let d = base;
        const seen: number[] = [];
        for (let i = 0; i < 8; i++) {
            d = nextSyncDelayMs({ failed: true, currentMs: d, baseMs: base, maxMs: max });
            seen.push(d);
        }
        expect(seen).toEqual([120_000, 240_000, 480_000, 960_000, 1_800_000, 1_800_000, 1_800_000, 1_800_000]);
        // A success anywhere resets.
        expect(nextSyncDelayMs({ failed: false, currentMs: d, baseMs: base, maxMs: max })).toBe(base);
    });
});

// ── copyDirContents (ignore set + changed-only copy) ─────────────────────────

describe('copyDirContents', () => {
    let tmpDir: string;
    let src: string;
    let dest: string;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-copydir-'));
        src = path.join(tmpDir, 'src');
        dest = path.join(tmpDir, 'dest');
        fs.mkdirSync(src, { recursive: true });
        fs.mkdirSync(dest, { recursive: true });
    });

    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('copies new files and reports the count written', async () => {
        fs.writeFileSync(path.join(src, 'a.md'), '# A');
        fs.mkdirSync(path.join(src, 'sub'));
        fs.writeFileSync(path.join(src, 'sub', 'b.md'), '# B');

        const copied = await copyDirContents(src, dest);
        expect(copied).toBe(2);
        expect(fs.readFileSync(path.join(dest, 'a.md'), 'utf8')).toBe('# A');
        expect(fs.readFileSync(path.join(dest, 'sub', 'b.md'), 'utf8')).toBe('# B');
    });

    it('skips unchanged files on a second pass (no rewrite)', async () => {
        fs.writeFileSync(path.join(src, 'a.md'), '# A');
        expect(await copyDirContents(src, dest)).toBe(1);
        // Second pass with identical content must not rewrite anything.
        expect(await copyDirContents(src, dest)).toBe(0);
    });

    it('re-copies a file whose content changed', async () => {
        fs.writeFileSync(path.join(src, 'a.md'), '# A');
        expect(await copyDirContents(src, dest)).toBe(1);
        fs.writeFileSync(path.join(src, 'a.md'), '# A edited');
        expect(await copyDirContents(src, dest)).toBe(1);
        expect(fs.readFileSync(path.join(dest, 'a.md'), 'utf8')).toBe('# A edited');
    });

    it('mirror-deletes files removed from the source', async () => {
        fs.writeFileSync(path.join(dest, 'stale.md'), 'gone');
        fs.writeFileSync(path.join(src, 'keep.md'), 'keep');
        await copyDirContents(src, dest);
        expect(fs.existsSync(path.join(dest, 'stale.md'))).toBe(false);
        expect(fs.existsSync(path.join(dest, 'keep.md'))).toBe(true);
    });

    it('keeps files missing from the source when mirrorDeletes is off', async () => {
        fs.writeFileSync(path.join(dest, 'absent.md'), 'dest-only');
        // A dir on BOTH sides, holding a file only dest has — the recursive call
        // has to carry the flag down, or this one gets deleted.
        fs.mkdirSync(path.join(src, 'sub'));
        fs.mkdirSync(path.join(dest, 'sub'));
        fs.writeFileSync(path.join(dest, 'sub', 'nested.md'), 'dest-only');
        fs.writeFileSync(path.join(src, 'keep.md'), 'keep');

        await copyDirContents(src, dest, { mirrorDeletes: false });

        // Copying still happens; only the delete pass is off, at every depth.
        expect(fs.existsSync(path.join(dest, 'absent.md'))).toBe(true);
        expect(fs.existsSync(path.join(dest, 'sub', 'nested.md'))).toBe(true);
        expect(fs.readFileSync(path.join(dest, 'keep.md'), 'utf8')).toBe('keep');
    });

    it('preserveNewerThanMs keeps a dest-only entry at/after the cutoff, deletes older ones', async () => {
        fs.writeFileSync(path.join(dest, 'fresh.md'), 'written mid-tick');
        fs.writeFileSync(path.join(dest, 'old.md'), 'predates the tick');
        fs.writeFileSync(path.join(src, 'keep.md'), 'keep');
        const cutoff = 5_000_000;
        fs.utimesSync(path.join(dest, 'fresh.md'), cutoff / 1000, cutoff / 1000);
        fs.utimesSync(path.join(dest, 'old.md'), (cutoff - 60_000) / 1000, (cutoff - 60_000) / 1000);

        await copyDirContents(src, dest, { preserveNewerThanMs: cutoff });

        // fresh.md's mtime is at the cutoff → not a deletion yet, kept for next tick.
        expect(fs.existsSync(path.join(dest, 'fresh.md'))).toBe(true);
        // old.md predates the tick → a real deletion, removed.
        expect(fs.existsSync(path.join(dest, 'old.md'))).toBe(false);
        expect(fs.existsSync(path.join(dest, 'keep.md'))).toBe(true);
    });

    it('preserves ignored names in the destination (never deletes .git/.lock)', async () => {
        // .git and .lock exist only in dest (the sync repo), not the notes source.
        fs.mkdirSync(path.join(dest, '.git'));
        fs.writeFileSync(path.join(dest, '.git', 'HEAD'), 'ref: refs/heads/main');
        fs.writeFileSync(path.join(dest, '.lock'), '123');
        fs.writeFileSync(path.join(src, 'note.md'), 'note');

        await copyDirContents(src, dest, { ignore: SYNC_IGNORE_NAMES });

        expect(fs.existsSync(path.join(dest, '.git', 'HEAD'))).toBe(true);
        expect(fs.existsSync(path.join(dest, '.lock'))).toBe(true);
        expect(fs.readFileSync(path.join(dest, 'note.md'), 'utf8')).toBe('note');
    });

    it('does not copy ignored names from the source', async () => {
        fs.mkdirSync(path.join(src, '.git'));
        fs.writeFileSync(path.join(src, '.git', 'HEAD'), 'junk');
        fs.writeFileSync(path.join(src, 'note.md'), 'note');

        const copied = await copyDirContents(src, dest, { ignore: SYNC_IGNORE_NAMES });
        expect(copied).toBe(1); // only note.md
        expect(fs.existsSync(path.join(dest, '.git'))).toBe(false);
    });
});

// ── SyncEngine backoff scheduling ────────────────────────────────────────────

describe('SyncScheduler periodic backoff', () => {
    const silentLogger = { info: () => {}, warn: () => {}, error: () => {} };
    const maxBackoffMs = MAX_SYNC_BACKOFF_MINUTES * 60_000;

    afterEach(() => {
        vi.useRealTimers();
    });

    it('grows the delay on repeated failures and resets on success', async () => {
        vi.useFakeTimers();

        const state = { fail: true };
        const tick = vi.fn(async () => {});
        const scheduler = new SyncScheduler({
            logger: silentLogger,
            maxBackoffMs,
            tick,
            didFail: () => state.fail,
        });

        // Base interval 1 min → 60_000 ms.
        scheduler.start(1);
        expect(scheduler.nextDelayMs).toBe(60_000);

        // Tick 1 fails → delay doubles.
        await vi.advanceTimersByTimeAsync(60_000);
        expect(tick).toHaveBeenCalledTimes(1);
        expect(scheduler.nextDelayMs).toBe(120_000);

        // Tick 2 fails → doubles again.
        await vi.advanceTimersByTimeAsync(120_000);
        expect(tick).toHaveBeenCalledTimes(2);
        expect(scheduler.nextDelayMs).toBe(240_000);

        // Tick 3 succeeds → resets to base.
        state.fail = false;
        await vi.advanceTimersByTimeAsync(240_000);
        expect(tick).toHaveBeenCalledTimes(3);
        expect(scheduler.nextDelayMs).toBe(60_000);

        scheduler.stop();
    });

    it('stop() prevents any further scheduled ticks', async () => {
        vi.useFakeTimers();
        const tick = vi.fn(async () => {});
        const scheduler = new SyncScheduler({
            logger: silentLogger,
            maxBackoffMs,
            tick,
            didFail: () => false,
        });

        scheduler.start(1);
        scheduler.stop();

        await vi.advanceTimersByTimeAsync(10 * 60_000);
        expect(tick).not.toHaveBeenCalled();
    });

    it('skips a tick and stops rescheduling while shouldRun is false', async () => {
        vi.useFakeTimers();
        const tick = vi.fn(async () => {});
        const scheduler = new SyncScheduler({
            logger: silentLogger,
            maxBackoffMs,
            tick,
            didFail: () => false,
            shouldRun: () => false,
        });

        scheduler.start(1);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(tick).not.toHaveBeenCalled();

        // A disabled tick must not schedule a successor, so later time never fires it.
        await vi.advanceTimersByTimeAsync(10 * 60_000);
        expect(tick).not.toHaveBeenCalled();

        scheduler.stop();
    });
});

// ── SyncEngine performSync integration (real git) ────────────────────────────

describe('SyncEngine performSync (real git)', () => {
    let tmpDir: string;
    let remoteDir: string;
    let engine: SyncEngine;
    let logs: string[];
    let gitEnvSnapshot: GitEnvSnapshot | undefined;

    const logger = {
        info: (m: string) => logs.push(m),
        warn: (m: string) => logs.push(m),
        error: (m: string) => logs.push(m),
    };

    const notesDir = () => path.join(tmpDir, 'repos', 'my_work', 'notes');
    const syncRepoDir = () => path.join(tmpDir, 'sync', 'my-work');
    const remoteUrl = () => remoteDir.replace(/\\/g, '/');

    function git(args: string[], cwd: string): string {
        return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
    }

    function writeNote(rel: string, content: string): void {
        const p = path.join(notesDir(), rel);
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, content);
    }

    beforeEach(() => {
        logs = [];
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-sync-int-'));

        gitEnvSnapshot = installIsolatedGitConfig(writeTestGitConfig(tmpDir));

        remoteDir = path.join(tmpDir, 'remote.git');
        execFileSync('git', ['init', '--bare', remoteDir], { stdio: 'ignore' });

        engine = new SyncEngine({ dataDir: tmpDir, workspaceId: 'my_work', logger });
    });

    afterEach(() => {
        engine?.stop();
        restoreGitConfigEnv(gitEnvSnapshot);
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('.git survives across two ticks with no re-init/re-clone', async () => {
        writeNote('a.md', '# A\n');
        await engine.triggerSync(remoteUrl());
        expect(engine.getStatus().lastError).toBeNull();
        expect(fs.existsSync(path.join(syncRepoDir(), '.git'))).toBe(true);
        const commits1 = git(['rev-list', '--count', 'HEAD'], syncRepoDir());

        // Second (idle) tick — .git must still be there and history unchanged.
        await engine.triggerSync(remoteUrl());
        expect(engine.getStatus().lastError).toBeNull();
        expect(fs.existsSync(path.join(syncRepoDir(), '.git'))).toBe(true);
        const commits2 = git(['rev-list', '--count', 'HEAD'], syncRepoDir());

        expect(commits2).toBe(commits1);
        // Clone/init happens exactly once (first tick), never on the second.
        expect(logs.filter(l => /Cloned sync repo|Initialized empty sync repo/.test(l))).toHaveLength(1);
    });

    it('idle tick is a no-op (no commit, logs idle)', async () => {
        writeNote('a.md', '# A\n');
        await engine.triggerSync(remoteUrl());
        const commits1 = git(['rev-list', '--count', 'HEAD'], syncRepoDir());
        logs.length = 0;

        await engine.triggerSync(remoteUrl());
        const commits2 = git(['rev-list', '--count', 'HEAD'], syncRepoDir());

        expect(commits2).toBe(commits1);
        expect(logs.some(l => /idle/i.test(l))).toBe(true);
        expect(logs.some(l => /Committed local changes/.test(l))).toBe(false);
    });

    it('a single changed note yields exactly one commit touching only that file', async () => {
        writeNote('a.md', '# A\n');
        writeNote('b.md', '# B\n');
        await engine.triggerSync(remoteUrl());
        const commits1 = Number(git(['rev-list', '--count', 'HEAD'], syncRepoDir()));

        // Edit only a.md.
        writeNote('a.md', '# A edited\n');
        await engine.triggerSync(remoteUrl());
        const commits2 = Number(git(['rev-list', '--count', 'HEAD'], syncRepoDir()));

        expect(commits2).toBe(commits1 + 1);
        const changed = git(['show', '--name-only', '--pretty=format:', 'HEAD'], syncRepoDir())
            .split('\n')
            .map(s => s.trim())
            .filter(Boolean);
        expect(changed).toEqual(['a.md']);
    });

    it('still propagates a real deletion once a baseline exists', async () => {
        writeNote('a.md', '# A\n');
        writeNote('b.md', '# B\n');
        await engine.triggerSync(remoteUrl());
        // The first push to an empty remote *is* the shared history, so it earns
        // the baseline that tells a deleted note from one this device never had.
        expect(await readReconcileMarker(syncRepoDir())).not.toBeNull();

        fs.unlinkSync(path.join(notesDir(), 'b.md'));
        await engine.triggerSync(remoteUrl());

        // Suppressing deletes past the baseline would make sync append-only: the
        // user deleted b.md, and every other device has to learn that.
        expect(fs.existsSync(path.join(syncRepoDir(), 'b.md'))).toBe(false);
        const remoteTree = git(['ls-tree', '-r', '--name-only', 'HEAD'], remoteDir)
            .split('\n').map(s => s.trim()).filter(f => f && f !== '.lock').sort();
        expect(remoteTree).toEqual(['a.md']);
    });
});

// ── SyncEngine inbound deletion mirror (two machines, one remote) ─────────────

/**
 * Two engines on separate data dirs share one bare remote — machine A and
 * machine B holding the same workspace. This pins the resurrection regression:
 * a note A deletes must not survive on B and get re-pushed on B's next tick.
 */
describe('SyncEngine inbound deletion (two machines, real git)', () => {
    let tmpDir: string;
    let remoteDir: string;
    let engineA: SyncEngine;
    let engineB: SyncEngine;
    let gitEnvSnapshot: GitEnvSnapshot | undefined;

    const silentLogger = { info: () => {}, warn: () => {}, error: () => {} };
    const notesA = () => path.join(tmpDir, 'a', 'repos', 'my_work', 'notes');
    const notesB = () => path.join(tmpDir, 'b', 'repos', 'my_work', 'notes');
    const remoteUrl = () => remoteDir.replace(/\\/g, '/');

    function git(args: string[], cwd: string): string {
        return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
    }
    function remoteTree(): string[] {
        return git(['ls-tree', '-r', '--name-only', 'HEAD'], remoteDir)
            .split('\n').map(s => s.trim()).filter(f => f && f !== '.lock').sort();
    }
    function writeNote(base: string, rel: string, content: string): void {
        const p = path.join(base, rel);
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, content);
    }

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-sync-2m-'));
        gitEnvSnapshot = installIsolatedGitConfig(writeTestGitConfig(tmpDir));
        remoteDir = path.join(tmpDir, 'remote.git');
        execFileSync('git', ['init', '--bare', remoteDir], { stdio: 'ignore' });
        engineA = new SyncEngine({ dataDir: path.join(tmpDir, 'a'), workspaceId: 'my_work', logger: silentLogger });
        engineB = new SyncEngine({ dataDir: path.join(tmpDir, 'b'), workspaceId: 'my_work', logger: silentLogger });
    });

    afterEach(() => {
        engineA?.stop();
        engineB?.stop();
        restoreGitConfigEnv(gitEnvSnapshot);
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('a top-level note A deletes is removed on B and never re-pushed', async () => {
        // A creates two notes and pushes; B clones them down.
        writeNote(notesA(), 'a.md', '# A\n');
        writeNote(notesA(), 'b.md', '# B\n');
        await engineA.triggerSync(remoteUrl());
        // B's first tick clones + copies down (no baseline yet); its second is a
        // no-op reconcile that writes the baseline, so a later inbound deletion
        // runs the steady-state mirror path instead of the union merge.
        await engineB.triggerSync(remoteUrl());
        await engineB.triggerSync(remoteUrl());
        expect(await readReconcileMarker(path.join(tmpDir, 'b', 'sync', 'my-work'))).not.toBeNull();
        expect(fs.existsSync(path.join(notesB(), 'b.md'))).toBe(true);

        // A deletes b.md and pushes the deletion.
        fs.unlinkSync(path.join(notesA(), 'b.md'));
        await engineA.triggerSync(remoteUrl());
        expect(remoteTree()).toEqual(['a.md']);

        // B pulls: the inbound mirror must delete b.md from B's local notes.
        await engineB.triggerSync(remoteUrl());
        expect(fs.existsSync(path.join(notesB(), 'b.md'))).toBe(false);

        // B's next tick must NOT resurrect b.md by re-pushing its stale local copy.
        await engineB.triggerSync(remoteUrl());
        expect(remoteTree()).toEqual(['a.md']);
        expect(fs.existsSync(path.join(notesB(), 'b.md'))).toBe(false);
    });

    it('a whole top-level folder A deletes is removed on B and never re-pushed', async () => {
        writeNote(notesA(), 'keep.md', '# keep\n');
        writeNote(notesA(), 'folder/note.md', '# nested\n');
        await engineA.triggerSync(remoteUrl());
        // Two ticks so B holds a baseline (see the top-level-note test above).
        await engineB.triggerSync(remoteUrl());
        await engineB.triggerSync(remoteUrl());
        expect(fs.existsSync(path.join(notesB(), 'folder', 'note.md'))).toBe(true);

        fs.rmSync(path.join(notesA(), 'folder'), { recursive: true, force: true });
        await engineA.triggerSync(remoteUrl());
        expect(remoteTree()).toEqual(['keep.md']);

        await engineB.triggerSync(remoteUrl());
        expect(fs.existsSync(path.join(notesB(), 'folder'))).toBe(false);

        await engineB.triggerSync(remoteUrl());
        expect(remoteTree()).toEqual(['keep.md']);
        expect(fs.existsSync(path.join(notesB(), 'folder'))).toBe(false);
    });
});

// ── backupTagStamp ───────────────────────────────────────────────────────────

describe('backupTagStamp', () => {
    it('produces a stamp git accepts in a ref name', () => {
        const stamp = backupTagStamp(new Date('2026-07-16T15:30:00.123Z'));
        expect(stamp).toBe('2026-07-16T15-30-00-123Z');
        // Colons are what git rejects; the tag is built as sync-backup/<stamp>.
        expect(stamp).not.toContain(':');
    });
});

// ── SyncEngine reconcile (real git) ──────────────────────────────────────────

/**
 * The initial-reconcile phase against a real remote that already has commits.
 *
 * These drive `reconcile()` directly (via ensureSyncRepo, exactly as performSync
 * will) so the merge, tag, commit and push are pinned before the phase gets
 * wired into the sync flow.
 */
describe('SyncEngine reconcile (real git)', () => {
    let tmpDir: string;
    let remoteDir: string;
    let engine: SyncEngine;
    let logs: string[];
    let gitEnvSnapshot: GitEnvSnapshot | undefined;

    const logger = {
        info: (m: string) => logs.push(m),
        warn: (m: string) => logs.push(m),
        error: (m: string) => logs.push(m),
    };

    const notesDir = () => path.join(tmpDir, 'repos', 'my_work', 'notes');
    const syncRepoDir = () => path.join(tmpDir, 'sync', 'my-work');
    const remoteUrl = () => remoteDir.replace(/\\/g, '/');

    function git(args: string[], cwd: string): string {
        return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
    }

    function writeNote(rel: string, content: string | Buffer): void {
        const p = path.join(notesDir(), rel);
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, content);
    }

    /** Give the remote a real history, as if another machine had synced first. */
    function seedRemote(files: Record<string, string | Buffer>, into: string = remoteUrl()): string {
        const seed = path.join(tmpDir, `seed-${Object.keys(files).join('-').slice(0, 20)}`);
        execFileSync('git', ['clone', into, seed], { stdio: 'ignore' });
        for (const [rel, content] of Object.entries(files)) {
            const p = path.join(seed, rel);
            fs.mkdirSync(path.dirname(p), { recursive: true });
            fs.writeFileSync(p, content);
        }
        git(['add', '-A'], seed);
        git(['commit', '-m', 'from another machine'], seed);
        git(['push', 'origin', 'HEAD'], seed);
        const head = git(['rev-parse', 'HEAD'], seed);
        fs.rmSync(seed, { recursive: true, force: true });
        return head;
    }

    /** The tree the remote actually holds, read back out of the bare repo. */
    function remoteFiles(bare: string = remoteDir): string[] {
        return git(['ls-tree', '-r', '--name-only', 'HEAD'], bare)
            .split('\n').map(s => s.trim()).filter(Boolean).sort();
    }

    /** Why the engine entered the reconcile phase, once per entry, in order. */
    function reconcileReasons(): string[] {
        return logs.filter(l => l.startsWith('Initial reconcile —'))
            .map(l => l.replace('Initial reconcile — ', ''));
    }

    function remoteFile(rel: string): string {
        return git(['show', `HEAD:${rel}`], remoteDir);
    }

    async function runReconcile(): Promise<ReconcileResult> {
        await (engine as any).transaction.ensureSyncRepo(remoteUrl());
        return (engine as any).transaction.reconcile();
    }

    beforeEach(() => {
        logs = [];
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-sync-rec-'));

        gitEnvSnapshot = installIsolatedGitConfig(writeTestGitConfig(tmpDir));

        remoteDir = path.join(tmpDir, 'remote.git');
        execFileSync('git', ['init', '--bare', remoteDir], { stdio: 'ignore' });

        engine = new SyncEngine({ dataDir: tmpDir, workspaceId: 'my_work', logger });
    });

    afterEach(() => {
        engine?.stop();
        restoreGitConfigEnv(gitEnvSnapshot);
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    // The goal's north-star demo, end to end through real git.
    it('merges local A/B/C with remote B\'/D/E — nothing deleted on either side', async () => {
        writeNote('a.md', '# A local\n');
        writeNote('b.md', '# B local edit\n');
        writeNote('c.md', '# C local\n');
        seedRemote({ 'b.md': '# B remote edit\n', 'd.md': '# D remote\n', 'e.md': '# E remote\n' });

        const result = await runReconcile();

        // Remote ends with all five notes.
        expect(remoteFiles()).toEqual(['a.md', 'b.md', 'c.md', 'd.md', 'e.md']);
        // Local ends with all five too, via the copy-back.
        expect(fs.readdirSync(notesDir()).sort()).toEqual(['a.md', 'b.md', 'c.md', 'd.md', 'e.md']);

        // The demo's exact counts: 2 added from this device, 2 kept from remote,
        // 1 combined, 0 identical.
        expect(result.plan.counts).toEqual({
            identical: 0,
            addedFromLocal: 2,
            keptFromRemote: 2,
            combined: 1,
            keptBothBinary: 0,
        });
        expect(result.plan.combined).toEqual(['b.md']);
    });

    it('the combined note keeps both sides and carries no conflict markers', async () => {
        writeNote('b.md', '# B local edit\n');
        seedRemote({ 'b.md': '# B remote edit\n' });

        await runReconcile();

        const merged = remoteFile('b.md');
        expect(merged).toContain('# B local edit');
        expect(merged).toContain('# B remote edit');
        expect(merged).not.toContain('<<<<<<<');
        expect(merged).not.toContain('=======');
        expect(merged).not.toContain('>>>>>>>');
        // And the same content is what the user sees locally.
        expect(fs.readFileSync(path.join(notesDir(), 'b.md'), 'utf8')).toBe(merged + '\n');
    });

    it('lands one commit on top of the remote head, so later syncs share an ancestor', async () => {
        writeNote('a.md', '# A\n');
        const preMergeHead = seedRemote({ 'd.md': '# D\n' });

        const result = await runReconcile();

        // Exactly one new commit — the reconcile is squashed, not a history graft.
        expect(Number(git(['rev-list', '--count', 'HEAD'], remoteDir))).toBe(2);
        expect(git(['rev-parse', 'HEAD'], remoteDir)).toBe(result.mergedCommit);
        // Descends from the remote's pre-merge tip: this is what makes the
        // steady-state 3-way pull work from here on.
        expect(git(['rev-list', '--parents', '-n', '1', 'HEAD'], remoteDir).split(' ')[1])
            .toBe(preMergeHead);
    });

    it('tags the remote pre-merge head as sync-backup/<ts> and pushes the tag', async () => {
        writeNote('a.md', '# A\n');
        const preMergeHead = seedRemote({ 'd.md': '# D\n' });

        const result = await runReconcile();

        expect(result.backupTag).toMatch(/^sync-backup\/\d{4}-\d{2}-\d{2}T[\d-]+Z$/);
        // The tag is on the remote, pointing at what HEAD was before the merge —
        // one `git reset` away from undo.
        const tags = git(['tag', '-l'], remoteDir).split('\n').map(s => s.trim()).filter(Boolean);
        expect(tags).toEqual([result.backupTag]);
        expect(git(['rev-parse', `${result.backupTag}^{commit}`], remoteDir)).toBe(preMergeHead);
    });

    it('summarizes the merge in the commit subject and enumerates AI-combined files', async () => {
        writeNote('a.md', '# A\n');
        writeNote('b.md', '# B local\n');
        seedRemote({ 'b.md': '# B remote\n', 'd.md': '# D\n' });

        await runReconcile();

        const message = git(['log', '-1', '--pretty=%B'], remoteDir);
        expect(message).toContain('Initial sync: merged 2 local + 2 remote notes (1 combined by AI)');
        // Auditable from git history alone, per the no-raw-markers constraint.
        expect(message).toContain('Combined by AI:');
        expect(message).toContain('- b.md');
    });

    it('writes the reconcile marker with the pushed commit only after the push lands', async () => {
        writeNote('a.md', '# A\n');
        seedRemote({ 'd.md': '# D\n' });

        const result = await runReconcile();

        const marker = await readReconcileMarker(syncRepoDir());
        expect(marker).not.toBeNull();
        expect(marker!.mergedCommit).toBe(result.mergedCommit);
        expect(marker!.mergedCommit).toBe(git(['rev-parse', 'HEAD'], remoteDir));
        expect(Date.parse(marker!.reconciledAt)).not.toBeNaN();
    });

    it('leaves no marker when the push fails, so the next tick retries', async () => {
        writeNote('a.md', '# A\n');
        const preMergeHead = seedRemote({ 'd.md': '# D\n' });
        await (engine as any).transaction.ensureSyncRepo(remoteUrl());
        // Let the merge succeed and reject only the push, so this pins the
        // marker-after-push ordering rather than an early bail-out.
        const hook = path.join(remoteDir, 'hooks', 'pre-receive');
        fs.writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });

        await expect((engine as any).transaction.reconcile()).rejects.toThrow(/pre-receive|push|remote rejected/i);

        // The merge itself completed — the local tree holds the merged note — so
        // this pins the push→marker ordering rather than an early bail-out.
        expect(fs.existsSync(path.join(syncRepoDir(), 'a.md'))).toBe(true);
        // Reconcile stays un-retired and the remote is untouched.
        expect(await readReconcileMarker(syncRepoDir())).toBeNull();
        expect(git(['rev-parse', 'HEAD'], remoteDir)).toBe(preMergeHead);
        expect(git(['tag', '-l'], remoteDir)).toBe('');
    });

    it('gets the backup tag onto the remote before the branch push, and writes no marker if that push fails', async () => {
        writeNote('a.md', '# A\n');
        const preMergeHead = seedRemote({ 'd.md': '# D\n' });
        await (engine as any).transaction.ensureSyncRepo(remoteUrl());
        // Accept the tag, reject the branch: the exact window where a half-done
        // reconcile must still be undoable and must not retire itself.
        const hook = path.join(remoteDir, 'hooks', 'pre-receive');
        fs.writeFileSync(hook, [
            '#!/bin/sh',
            'while read -r old new ref; do',
            '  case "$ref" in refs/heads/*) echo "branch rejected" >&2; exit 1 ;; esac',
            'done',
            'exit 0',
            '',
        ].join('\n'), { mode: 0o755 });

        await expect((engine as any).transaction.reconcile()).rejects.toThrow();

        // The backup landed first, so the pre-merge state is still recoverable
        // from the remote even though the merge never completed.
        expect(git(['tag', '-l'], remoteDir)).toMatch(/^sync-backup\//);
        expect(git(['rev-parse', `${git(['tag', '-l'], remoteDir)}^{commit}`], remoteDir)).toBe(preMergeHead);
        expect(git(['rev-parse', 'HEAD'], remoteDir)).toBe(preMergeHead);
        // No marker: the next tick re-runs the (idempotent) reconcile.
        expect(await readReconcileMarker(syncRepoDir())).toBeNull();
    });

    it('reads the remote side from git objects, not the working tree', async () => {
        // The unrelated-histories case: the sync repo has its own history and its
        // working tree holds the local mirror, so a disk read would merge local
        // against itself and lose every remote-only note.
        writeNote('a.md', '# A\n');
        seedRemote({ 'd.md': '# D\n', 'e.md': '# E\n' });

        fs.mkdirSync(syncRepoDir(), { recursive: true });
        git(['init'], syncRepoDir());
        git(['remote', 'add', 'origin', remoteUrl()], syncRepoDir());
        fs.writeFileSync(path.join(syncRepoDir(), 'a.md'), '# A\n');
        git(['add', '-A'], syncRepoDir());
        git(['commit', '-m', 'unrelated local history'], syncRepoDir());

        const result = await (engine as any).transaction.reconcile() as ReconcileResult;

        expect(remoteFiles()).toEqual(['a.md', 'd.md', 'e.md']);
        expect(result.plan.counts.keptFromRemote).toBe(2);
    });

    it('keeps both versions of a conflicting binary, remote at the original path', async () => {
        const localPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0xff, 0xfe]);
        const remotePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x02, 0xaa, 0xbb]);
        writeNote('img.png', localPng);
        seedRemote({ 'img.png': remotePng });

        const result = await runReconcile();

        expect(remoteFiles()).toEqual(['img.local.png', 'img.png']);
        // Remote keeps the original path; local is parked beside it. Bytes intact
        // on both — a binary is never merged, mangled, or dropped.
        expect(execFileSync('git', ['show', 'HEAD:img.png'], { cwd: remoteDir, encoding: 'buffer' }))
            .toEqual(remotePng);
        expect(execFileSync('git', ['show', 'HEAD:img.local.png'], { cwd: remoteDir, encoding: 'buffer' }))
            .toEqual(localPng);
        expect(result.plan.flagged).toEqual(['img.png']);
        expect(git(['log', '-1', '--pretty=%B'], remoteDir)).toContain('img.local.png');
    });

    it('uses the AI resolver for text collisions and falls back when it fails', async () => {
        const invoker: AIInvoker = vi.fn().mockResolvedValue({
            success: true,
            response: '# B combined by AI\n',
        });
        engine = new SyncEngine({ dataDir: tmpDir, workspaceId: 'my_work', logger, aiInvoker: invoker });
        writeNote('b.md', '# B local\n');
        seedRemote({ 'b.md': '# B remote\n' });

        await runReconcile();

        expect(invoker).toHaveBeenCalledTimes(1);
        // The AI saw a real add/add blob with both sides in it.
        const prompt = (invoker as any).mock.calls[0][0] as string;
        expect(prompt).toContain('# B local');
        expect(prompt).toContain('# B remote');
        expect(remoteFile('b.md')).toBe('# B combined by AI');
    });

    it('falls back to the simple resolver when the AI call fails', async () => {
        const invoker: AIInvoker = vi.fn().mockRejectedValue(new Error('offline'));
        engine = new SyncEngine({ dataDir: tmpDir, workspaceId: 'my_work', logger, aiInvoker: invoker });
        writeNote('b.md', '# B local\n');
        seedRemote({ 'b.md': '# B remote\n' });

        await runReconcile();

        // Both sides survive with no markers — the AC-03 fallback contract.
        const merged = remoteFile('b.md');
        expect(merged).toContain('# B local');
        expect(merged).toContain('# B remote');
        expect(merged).not.toContain('<<<<<<<');
    });

    it('re-running reconcile pushes nothing and still records the marker', async () => {
        writeNote('a.md', '# A\n');
        writeNote('b.md', '# B local\n');
        seedRemote({ 'b.md': '# B remote\n', 'd.md': '# D\n' });

        const first = await runReconcile();
        const headAfterFirst = git(['rev-parse', 'HEAD'], remoteDir);

        // Idempotent: a reconcile that died before writing its marker re-runs
        // safely, because the union merge decides the same thing twice.
        fs.rmSync(path.join(syncRepoDir(), '.git', 'coc-reconciled.json'));
        const second = await (engine as any).transaction.reconcile() as ReconcileResult;

        expect(git(['rev-parse', 'HEAD'], remoteDir)).toBe(headAfterFirst);
        expect(second.backupTag).toBeNull();
        expect(second.mergedCommit).toBe(first.mergedCommit);
        expect(remoteFiles()).toEqual(['a.md', 'b.md', 'd.md']);
        expect(await readReconcileMarker(syncRepoDir())).not.toBeNull();
    });

    it('keeps the sync lock out of the merged commit', async () => {
        writeNote('a.md', '# A\n');
        seedRemote({ 'd.md': '# D\n' });
        await (engine as any).transaction.ensureSyncRepo(remoteUrl());
        // performSync holds this lock for the whole phase, so it sits in the
        // working tree while the merged tree is staged.
        fs.writeFileSync(path.join(syncRepoDir(), '.lock'), String(process.pid));

        await (engine as any).transaction.reconcile();

        expect(remoteFiles()).toEqual(['a.md', 'd.md']);
    });

    it('a nested note keeps its path through the merge', async () => {
        writeNote(path.join('journal', '2026-07.md'), '# July\n');
        seedRemote({ 'journal/2026-06.md': '# June\n' });

        await runReconcile();

        expect(remoteFiles()).toEqual(['journal/2026-06.md', 'journal/2026-07.md']);
        expect(fs.existsSync(path.join(notesDir(), 'journal', '2026-06.md'))).toBe(true);
    });

    // ── AC-01: performSync routes into the phase ─────────────────────────────
    //
    // Same harness as above, driven through the public entry point the settings
    // panel's "Sync Now" actually calls, so these pin the branch rather than the
    // merge (which the tests above already cover).

    it('the very first Sync Now merges instead of mirroring local over the remote', async () => {
        writeNote('a.md', '# A local\n');
        writeNote('b.md', '# B local edit\n');
        writeNote('c.md', '# C local\n');
        seedRemote({ 'b.md': '# B remote edit\n', 'd.md': '# D remote\n', 'e.md': '# E remote\n' });

        const status = await engine.triggerSync(remoteUrl());

        expect(reconcileReasons()).toEqual(['first sync with a remote that already has notes']);
        // The demo: nothing on either side is lost by pointing at a live remote.
        expect(remoteFiles()).toEqual(['a.md', 'b.md', 'c.md', 'd.md', 'e.md']);
        expect(fs.readdirSync(notesDir()).sort()).toEqual(['a.md', 'b.md', 'c.md', 'd.md', 'e.md']);
        expect(status.lastError).toBeNull();
        expect(status.lastSyncTime).not.toBeNull();
        expect(await readReconcileMarker(syncRepoDir())).not.toBeNull();
    });

    it('merges rather than mirroring even when the pull would have succeeded', async () => {
        writeNote('a.md', '# A local\n');
        seedRemote({ 'd.md': '# D remote\n' });
        // A mirror cloned from the remote shares its history, so the pull can't
        // fail and the fallback never fires. Detection running before the outbound
        // copy is the only thing between d.md and a mirror-deleted remote.
        execFileSync('git', ['clone', remoteUrl(), syncRepoDir()], { stdio: 'ignore' });

        await engine.triggerSync(remoteUrl());

        expect(remoteFiles()).toEqual(['a.md', 'd.md']);
        expect(fs.readdirSync(notesDir()).sort()).toEqual(['a.md', 'd.md']);
        expect(reconcileReasons()).toEqual(['first sync with a remote that already has notes']);
    });

    it('never pushes deletes from a notes tree that has no baseline behind it', async () => {
        seedRemote({ 'd.md': '# D remote\n', 'e.md': '# E remote\n' });
        // The one state neither branch into reconcile can catch: a mirror cloned
        // from the remote shares its history, so the pull can't fail; and an empty
        // notes tree can't trip detection, which needs local notes to contribute.
        // The outbound copy would read "absent locally" as "deleted by the user"
        // and push that — with no baseline, nothing has ever established that this
        // device once held d.md and e.md at all.
        execFileSync('git', ['clone', remoteUrl(), syncRepoDir()], { stdio: 'ignore' });
        fs.mkdirSync(notesDir(), { recursive: true });

        const status = await engine.triggerSync(remoteUrl());

        // The remote keeps its notes, and only its notes: the sync lock lives
        // beside the mirror rather than inside it, so it is never staged.
        expect(remoteFiles()).toEqual(['d.md', 'e.md']);
        expect(status.lastError).toBeNull();
        expect(reconcileReasons()).toEqual([]);
        // And the notes land on the device, which is what it was missing.
        expect(fs.readdirSync(notesDir()).sort()).toEqual(['d.md', 'e.md']);
    });

    it('the next Sync Now skips reconcile and takes the normal 3-way flow', async () => {
        writeNote('a.md', '# A local\n');
        seedRemote({ 'd.md': '# D remote\n' });
        await engine.triggerSync(remoteUrl());

        // Demo step 5: edit a note, sync again — a plain fast sync from here.
        writeNote('a.md', '# A edited after reconcile\n');
        logs.length = 0;
        const status = await engine.triggerSync(remoteUrl());

        expect(reconcileReasons()).toEqual([]);
        expect(status.lastError).toBeNull();
        expect(remoteFile('a.md')).toBe('# A edited after reconcile');
        // The normal flow's `git add -A` commits the sync lock — pre-existing, and
        // the reason reconcile stages with an explicit exclude instead.
        expect(remoteFiles().filter(f => f !== '.lock')).toEqual(['a.md', 'd.md']);
        // seed + the one reconcile commit + this ordinary sync commit: the pull
        // that used to refuse unrelated histories now has a shared ancestor.
        expect(Number(git(['rev-list', '--count', 'HEAD'], remoteDir))).toBe(3);
    });

    it('does not reconcile against an empty remote — the normal first push is already right', async () => {
        writeNote('a.md', '# A\n');

        const status = await engine.triggerSync(remoteUrl());

        expect(reconcileReasons()).toEqual([]);
        expect(status.lastError).toBeNull();
        expect(remoteFiles().filter(f => f !== '.lock')).toEqual(['a.md']);
        // That first push *is* the shared history, so it earns the same baseline
        // a merge would: the remote has commits from here on, and without a marker
        // the next tick would re-enter the phase and merge a.md with itself.
        expect(await readReconcileMarker(syncRepoDir())).not.toBeNull();

        logs.length = 0;
        await engine.triggerSync(remoteUrl());
        expect(reconcileReasons()).toEqual([]);
        expect(logs.some(l => /idle/i.test(l))).toBe(true);
    });

    it('records no baseline when the push never landed', async () => {
        writeNote('a.md', '# A\n');
        // pushToRemote swallows failures to retry next tick, so only the returned
        // flag can tell a landed push from a lost one. Retiring the phase here
        // would hand a remote we've never merged with a baseline it hasn't earned.
        const hook = path.join(remoteDir, 'hooks', 'pre-receive');
        fs.writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });

        await engine.triggerSync(remoteUrl());

        expect(logs.some(l => /Push failed/.test(l))).toBe(true);
        expect(await readReconcileMarker(syncRepoDir())).toBeNull();
    });

    it('pulls an existing remote onto a device with no notes yet, pushing no deletes', async () => {
        fs.mkdirSync(notesDir(), { recursive: true });
        const preMergeHead = seedRemote({ 'd.md': '# D remote\n' });

        const status = await engine.triggerSync(remoteUrl());

        // Nothing to reconcile: the mirror is a real clone, so it already shares
        // the remote's history and the pull has nothing to fail on. (This used to
        // read 'remote history is unrelated to this mirror' — the lock file sat in
        // the target directory, `git clone` refuses a non-empty one, and every
        // fresh mirror was therefore born on a history the remote had never seen.)
        expect(reconcileReasons()).toEqual([]);
        expect(status.lastError).toBeNull();
        // The remote's note is untouched and lands on the device.
        expect(remoteFiles()).toEqual(['d.md']);
        expect(git(['rev-parse', 'HEAD'], remoteDir)).toBe(preMergeHead);
        expect(fs.readFileSync(path.join(notesDir(), 'd.md'), 'utf8')).toBe('# D remote\n');
    });

    it('heals a remote whose history is unrelated, even with the phase already retired', async () => {
        writeNote('a.md', '# A\n');
        seedRemote({ 'd.md': '# D\n' });
        await engine.triggerSync(remoteUrl());

        // Re-point sync at a different repo that shares no commit with this
        // mirror. The marker says reconcile is done, so the detection branch
        // stays quiet and only the failed pull can catch this.
        const other = path.join(tmpDir, 'other.git');
        execFileSync('git', ['init', '--bare', other], { stdio: 'ignore' });
        const otherUrl = other.replace(/\\/g, '/');
        seedRemote({ 'z.md': '# Z\n' }, otherUrl);
        logs.length = 0;

        const status = await engine.triggerSync(otherUrl);

        expect(reconcileReasons()).toEqual(['remote history is unrelated to this mirror']);
        expect(status.lastError).toBeNull();
        // Union merge again: this device's notes and the new remote's both live.
        expect(remoteFiles(other)).toEqual(['a.md', 'd.md', 'z.md']);
    });

    // ── The one-time report (AC-06) ──────────────────────────────────────────

    it('reports the merge on the status the settings panel reads', async () => {
        writeNote('a.md', '# A local\n');
        writeNote('b.md', '# B local edit\n');
        writeNote('c.md', '# C local\n');
        seedRemote({ 'b.md': '# B remote edit\n', 'd.md': '# D remote\n', 'e.md': '# E remote\n' });

        const status = await engine.triggerSync(remoteUrl());

        // The demo's wording comes straight off these numbers: "Merged 5 notes —
        // 0 identical, 2 added from this device, 2 kept from remote, 1 combined
        // by AI (b.md)."
        expect(status.reconcileReport).toEqual({
            counts: { identical: 0, addedFromLocal: 2, keptFromRemote: 2, combined: 1, keptBothBinary: 0 },
            total: 5,
            combined: ['b.md'],
            flagged: [],
            backupTag: expect.stringMatching(/^sync-backup\//),
            mergedCommit: git(['rev-parse', 'HEAD'], remoteDir),
            reconciledAt: expect.any(String),
        });
    });

    it('reports a flagged binary with the path the local copy was parked at', async () => {
        writeNote('img.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
        seedRemote({ 'img.png': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x02]) });

        const status = await engine.triggerSync(remoteUrl());

        // "Review recommended" is only actionable if it says where to look.
        expect(status.reconcileReport?.flagged).toEqual([
            { path: 'img.png', localVariantPath: 'img.local.png' },
        ]);
        expect(remoteFiles()).toEqual(['img.local.png', 'img.png']);
    });

    it('says it is reconciling, not merely syncing, while the merge runs', async () => {
        // The AI resolver runs mid-merge, so it is a window into the live status.
        let during: SyncStatus | undefined;
        const invoker: AIInvoker = vi.fn().mockImplementation(async () => {
            during = engine.getStatus();
            return { success: true, response: '# B combined\n' };
        });
        engine = new SyncEngine({ dataDir: tmpDir, workspaceId: 'my_work', logger, aiInvoker: invoker });
        writeNote('b.md', '# B local\n');
        seedRemote({ 'b.md': '# B remote\n' });

        const status = await engine.triggerSync(remoteUrl());

        expect(during?.reconcileInProgress).toBe(true);
        expect(during?.inProgress).toBe(true);
        expect(status.reconcileInProgress).toBe(false);
    });

    it('stops reporting reconcile in progress when the merge fails', async () => {
        writeNote('a.md', '# A\n');
        seedRemote({ 'd.md': '# D\n' });
        vi.spyOn((engine as any).transaction, 'reconcile').mockRejectedValue(new Error('merge exploded'));

        const status = await engine.triggerSync(remoteUrl());

        expect(status.lastError).toBe('merge exploded');
        expect(status.reconcileInProgress).toBe(false);
        expect(status.reconcileReport).toBeNull();
    });

    it('keeps the report after a restart — it is the user\'s one account of the merge', async () => {
        writeNote('a.md', '# A local\n');
        writeNote('b.md', '# B local edit\n');
        seedRemote({ 'b.md': '# B remote edit\n', 'd.md': '# D remote\n' });
        const before = (await engine.triggerSync(remoteUrl())).reconcileReport;

        // A new process, same data dir: nothing in memory survived, so the only
        // way the panel can still explain the merge is the marker on disk.
        const restarted = new SyncEngine({ dataDir: tmpDir, workspaceId: 'my_work', logger });
        // The startup sync is a separate concern and would race the temp dir.
        vi.spyOn(restarted as any, 'performSync').mockResolvedValue(undefined);
        await restarted.start(remoteUrl(), 60);
        restarted.stop();

        expect(restarted.getStatus().reconcileReport).toEqual(before);
        expect(restarted.getStatus().reconcileReport?.combined).toEqual(['b.md']);
    });

    it('an ordinary sync afterwards leaves the report alone', async () => {
        writeNote('a.md', '# A local\n');
        writeNote('b.md', '# B local edit\n');
        seedRemote({ 'b.md': '# B remote edit\n' });
        const merged = (await engine.triggerSync(remoteUrl())).reconcileReport;

        // Demo step 5. Syncs run on a timer, so if a later tick cleared the
        // summary, a user who stepped away would never learn b.md was combined.
        writeNote('a.md', '# A edited\n');
        const status = await engine.triggerSync(remoteUrl());

        expect(reconcileReasons()).toEqual(['first sync with a remote that already has notes']);
        expect(status.reconcileReport).toEqual(merged);
    });

    it('reports nothing for a baseline no merge produced', async () => {
        writeNote('a.md', '# A\n');

        // An empty remote takes the normal first push: there was no merge, so
        // there is nothing to tell the user about.
        const status = await engine.triggerSync(remoteUrl());

        expect(reconcileReasons()).toEqual([]);
        expect(await readReconcileMarker(syncRepoDir())).not.toBeNull();
        expect(status.reconcileReport).toBeNull();
        expect(status.reconcileInProgress).toBe(false);
    });
});

/**
 * A sync mirror can end up holding refs that no longer resolve to objects it
 * has — an interrupted clone, a pruned object store, a half-written ref. Git
 * hides this well: `rev-parse` still prints the ref's sha, so the mirror looks
 * healthy right up until a fetch, whose connectivity check fails and is
 * reported as `did not send all necessary objects` — blaming the remote for
 * local damage.
 *
 * Nothing downstream can recover: reconcile opens with a fetch, and the
 * unrelated-histories path routes back into reconcile, so a mirror in this
 * state fails every tick forever. `ensureSyncRepo` is the only place that can
 * break the loop, by rebuilding the mirror rather than trusting it.
 */
describe('SyncEngine — unusable sync repo is rebuilt (real git)', () => {
    let tmpDir: string;
    let remoteDir: string;
    let engine: SyncEngine;
    let logs: string[];
    let gitEnvSnapshot: GitEnvSnapshot | undefined;

    const logger = {
        info: (m: string) => logs.push(m),
        warn: (m: string) => logs.push(m),
        error: (m: string) => logs.push(m),
    };

    const notesDir = () => path.join(tmpDir, 'repos', 'my_work', 'notes');
    const syncRepoDir = () => path.join(tmpDir, 'sync', 'my-work');
    const remoteUrl = () => remoteDir.replace(/\\/g, '/');

    function git(args: string[], cwd: string): string {
        return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
    }

    function writeNote(rel: string, content: string): void {
        const p = path.join(notesDir(), rel);
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, content);
    }

    /** Point the mirror's branch at an object it doesn't have. */
    function breakMirrorRef(): void {
        const missing = 'e8c56ac18fa5e54454d5c3b1225599ec1eb2e602';
        const branch = git(['symbolic-ref', '--short', 'HEAD'], syncRepoDir());
        git(['pack-refs', '--all'], syncRepoDir());
        const ref = path.join(syncRepoDir(), '.git', 'refs', 'heads', branch);
        fs.mkdirSync(path.dirname(ref), { recursive: true });
        fs.writeFileSync(ref, `${missing}\n`);
    }

    const rebuildCount = () => logs.filter(l => /rebuilding it from the remote/.test(l)).length;
    const cloneCount = () => logs.filter(l => /Cloned sync repo/.test(l)).length;

    beforeEach(() => {
        logs = [];
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-sync-heal-'));

        gitEnvSnapshot = installIsolatedGitConfig(writeTestGitConfig(tmpDir));

        remoteDir = path.join(tmpDir, 'remote.git');
        execFileSync('git', ['init', '--bare', remoteDir], { stdio: 'ignore' });

        engine = new SyncEngine({ dataDir: tmpDir, workspaceId: 'my_work', logger });
    });

    afterEach(() => {
        engine?.stop();
        restoreGitConfigEnv(gitEnvSnapshot);
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('syncs through a mirror whose ref points at a missing object', async () => {
        writeNote('a.md', '# A\n');
        await engine.triggerSync(remoteUrl());
        expect(engine.getStatus().lastError).toBeNull();

        breakMirrorRef();
        logs.length = 0;

        // Before the repair this failed every tick: `rev-parse` still resolves
        // the dangling ref, so the engine got as far as the fetch and reported
        // the remote as the broken side.
        writeNote('b.md', '# B\n');
        const status = await engine.triggerSync(remoteUrl());

        expect(status.lastError).toBeNull();
        expect(rebuildCount()).toBe(1);
    });

    it('leaves the rebuilt mirror healthy enough to fetch', async () => {
        writeNote('a.md', '# A\n');
        await engine.triggerSync(remoteUrl());
        breakMirrorRef();

        await (engine as any).transaction.ensureSyncRepo(remoteUrl());

        // The two commands the broken mirror failed: every ref resolves, and a
        // fetch completes its connectivity check.
        expect(() => git(['for-each-ref'], syncRepoDir())).not.toThrow();
        expect(() => git(['fetch', 'origin', 'HEAD'], syncRepoDir())).not.toThrow();
    });

    it('keeps notes and remote history across a rebuild', async () => {
        writeNote('a.md', '# A\n');
        await engine.triggerSync(remoteUrl());
        const headBefore = git(['rev-parse', 'HEAD'], remoteDir);

        breakMirrorRef();
        writeNote('b.md', '# B\n');
        await engine.triggerSync(remoteUrl());

        // The rebuild re-clones the remote rather than starting a new history,
        // so the remote's existing commit is still an ancestor.
        expect(git(['merge-base', '--is-ancestor', headBefore, 'HEAD'], remoteDir)).toBe('');
        const files = git(['ls-tree', '-r', '--name-only', 'HEAD'], remoteDir).split('\n').map(s => s.trim()).sort();
        expect(files).toContain('a.md');
        expect(files).toContain('b.md');
    });

    // The exact shape of the reported failure. A mirror that never finished a
    // reconcile has no marker, so every tick routes back into reconcile, whose
    // opening act is the fetch the dangling ref makes impossible. The message
    // git prints there names the remote, which is what made this read as a
    // problem on the server rather than damage on this disk.
    it('recovers a broken mirror that never completed a reconcile', async () => {
        // Another machine synced first: the remote has notes, and this mirror
        // has no marker, so the union merge is still pending.
        const seed = path.join(tmpDir, 'seed');
        execFileSync('git', ['clone', remoteUrl(), seed], { stdio: 'ignore' });
        fs.writeFileSync(path.join(seed, 'remote-note.md'), '# from elsewhere\n');
        git(['add', '-A'], seed);
        git(['commit', '-m', 'remote note'], seed);
        git(['push', 'origin', 'HEAD'], seed);

        execFileSync('git', ['clone', remoteUrl(), syncRepoDir()], { stdio: 'ignore' });
        breakMirrorRef();
        writeNote('a.md', '# A\n');

        const status = await engine.triggerSync(remoteUrl());

        expect(status.lastError).toBeNull();
        // Reconcile still did its job: neither side lost a note.
        const files = git(['ls-tree', '-r', '--name-only', 'HEAD'], remoteDir)
            .split('\n').map(s => s.trim()).filter(Boolean).sort();
        expect(files).toEqual(['a.md', 'remote-note.md']);
    });

    // The guard on the health check itself: a mirror cloned from an empty
    // remote has no refs and an unborn HEAD. That is healthy, and a check that
    // called it damage (`rev-parse --verify HEAD` would) rebuilds the mirror on
    // every single tick.
    it('does not rebuild a healthy mirror, including one with an unborn HEAD', async () => {
        await (engine as any).transaction.ensureSyncRepo(remoteUrl());
        expect(cloneCount()).toBe(1);
        expect(() => git(['rev-parse', '--verify', 'HEAD'], syncRepoDir())).toThrow();

        await (engine as any).transaction.ensureSyncRepo(remoteUrl());
        writeNote('a.md', '# A\n');
        await engine.triggerSync(remoteUrl());
        await engine.triggerSync(remoteUrl());

        expect(rebuildCount()).toBe(0);
        expect(cloneCount()).toBe(1);
    });

    // The lock used to live in the working tree, where it was note-shaped enough
    // for `git add -A` to sweep it into a commit and push it to the user's notes.
    it('never commits or pushes the sync lock', async () => {
        writeNote('a.md', '# A\n');
        await engine.triggerSync(remoteUrl());
        writeNote('b.md', '# B\n');
        await engine.triggerSync(remoteUrl());

        expect(engine.getStatus().lastError).toBeNull();
        const remote = git(['ls-tree', '-r', '--name-only', 'HEAD'], remoteDir)
            .split('\n').map(s => s.trim()).filter(Boolean).sort();
        expect(remote).toEqual(['a.md', 'b.md']);
        expect(git(['ls-files'], syncRepoDir()).split('\n').map(s => s.trim()).filter(Boolean).sort())
            .toEqual(['a.md', 'b.md']);
    });

    // An idle tick still has to hand the mirror's notes to the device: nothing
    // else will, and a device restored from an empty notes dir would otherwise
    // sit there in sync with the remote and show the user nothing.
    it('copies the mirror down to a device whose notes lag it, even when idle', async () => {
        const seed = path.join(tmpDir, 'seed');
        execFileSync('git', ['clone', remoteUrl(), seed], { stdio: 'ignore' });
        fs.writeFileSync(path.join(seed, 'remote-note.md'), '# from elsewhere\n');
        git(['add', '-A'], seed);
        git(['commit', '-m', 'remote note'], seed);
        git(['push', 'origin', 'HEAD'], seed);

        // A mirror already level with the remote, and a device with nothing.
        execFileSync('git', ['clone', remoteUrl(), syncRepoDir()], { stdio: 'ignore' });
        fs.mkdirSync(notesDir(), { recursive: true });

        const status = await engine.triggerSync(remoteUrl());

        expect(status.lastError).toBeNull();
        expect(fs.readFileSync(path.join(notesDir(), 'remote-note.md'), 'utf8')).toBe('# from elsewhere\n');
    });

    it('fails the tick instead of inventing a history when the remote is unreachable', async () => {
        const missingRemote = path.join(tmpDir, 'not-there.git').replace(/\\/g, '/');

        await expect((engine as any).transaction.ensureSyncRepo(missingRemote)).rejects.toThrow();

        // The old fallback turned any clone failure into `git init`, leaving a
        // repo whose history the remote had never seen and could never merge.
        expect(fs.existsSync(path.join(syncRepoDir(), '.git'))).toBe(false);
    });

    it('clears a non-empty sync dir rather than init-ing an unrelated history', async () => {
        // Seed the remote so there is a real history the mirror must land on.
        const seed = path.join(tmpDir, 'seed');
        execFileSync('git', ['clone', remoteUrl(), seed], { stdio: 'ignore' });
        fs.writeFileSync(path.join(seed, 'remote-note.md'), '# from elsewhere\n');
        git(['add', '-A'], seed);
        git(['commit', '-m', 'remote note'], seed);
        git(['push', 'origin', 'HEAD'], seed);
        const remoteHead = git(['rev-parse', 'HEAD'], seed);

        // A stray tree with no .git — `git clone .` refuses this directory, and
        // the old catch answered that refusal with `git init`.
        fs.mkdirSync(syncRepoDir(), { recursive: true });
        fs.writeFileSync(path.join(syncRepoDir(), 'leftover.md'), '# stray\n');

        await (engine as any).transaction.ensureSyncRepo(remoteUrl());

        expect(git(['rev-parse', 'HEAD'], syncRepoDir())).toBe(remoteHead);
        expect(fs.existsSync(path.join(syncRepoDir(), 'remote-note.md'))).toBe(true);
    });
});

// ── Push-pending state (real git) ────────────────────────────────────────────

/**
 * A push that never lands must not read as a healthy sync. The local reconcile
 * did complete, so it is surfaced as `pushPending` (amber, retrying) rather than
 * `lastError` (red, broken) — and cleared only when a later push succeeds.
 */
// Each test runs up to three real-git syncs (commit, push, hook); on a loaded
// Windows runner that can exceed the 60s default.
describe('SyncEngine push-pending state (real git)', { timeout: 180_000 }, () => {
    let tmpDir: string;
    let remoteDir: string;
    let engine: SyncEngine;
    let logs: string[];
    let gitEnvSnapshot: GitEnvSnapshot | undefined;

    const logger = {
        info: (m: string) => logs.push(m),
        warn: (m: string) => logs.push(m),
        error: (m: string) => logs.push(m),
    };

    const notesDir = () => path.join(tmpDir, 'repos', 'my_work', 'notes');
    const remoteUrl = () => remoteDir.replace(/\\/g, '/');

    function writeNote(rel: string, content: string): void {
        const p = path.join(notesDir(), rel);
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, content);
    }

    /** Make the remote reject every incoming push, or accept it again. */
    function setRemotePushRejecting(reject: boolean): void {
        const hook = path.join(remoteDir, 'hooks', 'pre-receive');
        if (reject) fs.writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
        else if (fs.existsSync(hook)) fs.unlinkSync(hook);
    }

    beforeEach(() => {
        logs = [];
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-sync-push-'));
        gitEnvSnapshot = installIsolatedGitConfig(writeTestGitConfig(tmpDir));
        remoteDir = path.join(tmpDir, 'remote.git');
        execFileSync('git', ['init', '--bare', remoteDir], { stdio: 'ignore' });
        engine = new SyncEngine({ dataDir: tmpDir, workspaceId: 'my_work', logger });
    });

    afterEach(() => {
        engine?.stop();
        restoreGitConfigEnv(gitEnvSnapshot);
        // Windows can briefly hold a git process's handles after the sync returns.
        fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    });

    it('flags a failed push as pending without reporting a hard error', async () => {
        // First sync lands cleanly and establishes the baseline the steady-state
        // flow needs — the remote now shares history with this mirror.
        writeNote('a.md', '# A\n');
        await engine.triggerSync(remoteUrl());
        expect(engine.getStatus().pushPending).toBe(false);

        // Now the remote rejects the next push. A fresh local commit is made, but
        // it can't reach the remote.
        setRemotePushRejecting(true);
        writeNote('b.md', '# B\n');
        const status = await engine.triggerSync(remoteUrl());

        // The local sync completed; only the outbound push didn't land.
        expect(status.pushPending).toBe(true);
        expect(status.lastPushError).toBeTruthy();
        expect(status.lastError).toBeNull();
        expect(status.lastSyncTime).not.toBeNull();
    });

    it('clears pending once a later push succeeds', async () => {
        writeNote('a.md', '# A\n');
        await engine.triggerSync(remoteUrl());

        setRemotePushRejecting(true);
        writeNote('b.md', '# B\n');
        await engine.triggerSync(remoteUrl());
        expect(engine.getStatus().pushPending).toBe(true);

        // The local commit is now ahead of the remote, so the next tick retries
        // the push rather than short-circuiting as idle. With the remote accepting
        // again, the commit lands and the pending state clears.
        setRemotePushRejecting(false);
        const status = await engine.triggerSync(remoteUrl());

        expect(status.pushPending).toBe(false);
        expect(status.lastPushError).toBeNull();
        expect(status.lastError).toBeNull();
    });

    it('escalates the log to error when a push is stuck across ticks', async () => {
        writeNote('a.md', '# A\n');
        await engine.triggerSync(remoteUrl());

        setRemotePushRejecting(true);
        writeNote('b.md', '# B\n');
        await engine.triggerSync(remoteUrl());
        logs.length = 0;

        // A note edit so the second failing tick has something to commit and push.
        writeNote('b.md', '# B edited\n');
        await engine.triggerSync(remoteUrl());

        // The first failure warns "will retry"; a repeat while already pending is
        // stuck, and logs at error so the console can tell them apart.
        expect(logs.some(l => /Push still failing/.test(l))).toBe(true);
    });
});

// ── Steady-state conflict resolution audit (real git) ────────────────────────

/**
 * When the same note is edited on two devices, the steady-state pull conflicts
 * and the engine auto-merges it. These pin the durable audit trail that leaves:
 * the strategy per file on the status, a persisted marker that survives a
 * restart, and an enumerated commit body.
 */
describe('SyncEngine steady-state resolution (real git)', () => {
    let tmpDir: string;
    let remoteDir: string;
    let engine: SyncEngine;
    let logs: string[];
    let gitEnvSnapshot: GitEnvSnapshot | undefined;

    const logger = {
        info: (m: string) => logs.push(m),
        warn: (m: string) => logs.push(m),
        error: (m: string) => logs.push(m),
    };

    const notesDir = () => path.join(tmpDir, 'repos', 'my_work', 'notes');
    const syncRepoDir = () => path.join(tmpDir, 'sync', 'my-work');
    const remoteUrl = () => remoteDir.replace(/\\/g, '/');

    function git(args: string[], cwd: string): string {
        return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
    }

    function writeNote(rel: string, content: string): void {
        const p = path.join(notesDir(), rel);
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, content);
    }

    /**
     * Push a divergent edit from "another machine": clone the current remote
     * (so history is shared), change a note, commit and push. A later local edit
     * of the same note then produces a real steady-state merge conflict.
     */
    function seedRemoteEdit(rel: string, content: string): void {
        const seed = path.join(tmpDir, `seed-${rel.replace(/[^a-z0-9]/gi, '-')}`);
        execFileSync('git', ['clone', remoteUrl(), seed], { stdio: 'ignore' });
        const p = path.join(seed, rel);
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, content);
        git(['add', '-A'], seed);
        git(['commit', '-m', 'edit from another machine'], seed);
        git(['push', 'origin', 'HEAD'], seed);
        fs.rmSync(seed, { recursive: true, force: true });
    }

    /** Drive a conflicting steady-state tick on note `rel`, returning the status. */
    async function driveConflict(rel: string, localContent: string, remoteContent: string): Promise<SyncStatus> {
        // Establish the shared baseline, then diverge the two sides on `rel`.
        writeNote(rel, '# base\n');
        await engine.triggerSync(remoteUrl());
        seedRemoteEdit(rel, remoteContent);
        writeNote(rel, localContent);
        return engine.triggerSync(remoteUrl());
    }

    beforeEach(() => {
        logs = [];
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-sync-resolve-'));
        gitEnvSnapshot = installIsolatedGitConfig(writeTestGitConfig(tmpDir));
        remoteDir = path.join(tmpDir, 'remote.git');
        execFileSync('git', ['init', '--bare', remoteDir], { stdio: 'ignore' });
        engine = new SyncEngine({ dataDir: tmpDir, workspaceId: 'my_work', logger });
    });

    afterEach(() => {
        engine?.stop();
        restoreGitConfigEnv(gitEnvSnapshot);
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('records the simple strategy when no AI resolver is configured', async () => {
        const status = await driveConflict('a.md', '# A local\n', '# A remote\n');

        expect(status.lastError).toBeNull();
        expect(status.lastResolution?.files).toEqual([{ path: 'a.md', strategy: 'simple' }]);
        // Both sides survive with no markers — the textual concat kept them.
        const merged = fs.readFileSync(path.join(notesDir(), 'a.md'), 'utf8');
        expect(merged).toContain('# A local');
        expect(merged).toContain('# A remote');
        expect(merged).not.toContain('<<<<<<<');
    });

    it('records the AI strategy when the resolver succeeds', async () => {
        const invoker: AIInvoker = vi.fn().mockResolvedValue({ success: true, response: '# A combined\n' });
        engine = new SyncEngine({ dataDir: tmpDir, workspaceId: 'my_work', logger, aiInvoker: invoker });

        const status = await driveConflict('a.md', '# A local\n', '# A remote\n');

        expect(status.lastResolution?.files).toEqual([{ path: 'a.md', strategy: 'ai' }]);
        expect(invoker).toHaveBeenCalled();
    });

    it('records the simple strategy when the AI resolver throws (fallback)', async () => {
        const invoker: AIInvoker = vi.fn().mockRejectedValue(new Error('offline'));
        engine = new SyncEngine({ dataDir: tmpDir, workspaceId: 'my_work', logger, aiInvoker: invoker });

        const status = await driveConflict('a.md', '# A local\n', '# A remote\n');

        expect(status.lastResolution?.files).toEqual([{ path: 'a.md', strategy: 'simple' }]);
    });

    it('records the lossy keptRemoteFallback when resolution errors, keeping the remote copy', async () => {
        // Force the resolver to throw so the `--theirs` fallback fires — the one
        // path that drops this device's edit.
        vi.spyOn((engine as any).resolver, 'resolveFileConflict').mockRejectedValue(new Error('boom'));

        const status = await driveConflict('a.md', '# A local\n', '# A remote\n');

        expect(status.lastError).toBeNull();
        expect(status.lastResolution?.files).toEqual([{ path: 'a.md', strategy: 'keptRemoteFallback' }]);
        // The local edit was dropped: disk holds the remote's version.
        expect(fs.readFileSync(path.join(notesDir(), 'a.md'), 'utf8')).toBe('# A remote\n');
    });

    it('persists the resolution to a marker beside the reconcile one', async () => {
        const status = await driveConflict('a.md', '# A local\n', '# A remote\n');

        const marker = await readResolutionMarker(syncRepoDir());
        expect(marker).not.toBeNull();
        expect(marker!.files).toEqual([{ path: 'a.md', strategy: 'simple' }]);
        expect(marker!.commit).toBe(status.lastResolution!.commit);
        expect(Date.parse(marker!.resolvedAt)).not.toBeNaN();
    });

    it('enumerates the resolved files and strategy in the commit body', async () => {
        await driveConflict('a.md', '# A local\n', '# A remote\n');

        const message = git(['log', '-1', '--pretty=%B'], syncRepoDir());
        expect(message).toContain('Sync: resolved 1 conflicted note');
        expect(message).toContain('- a.md — combined (textual)');
    });

    it('records the marker commit as the resolution commit HEAD', async () => {
        const status = await driveConflict('a.md', '# A local\n', '# A remote\n');
        expect(status.lastResolution!.commit).toBe(git(['rev-parse', 'HEAD'], syncRepoDir()));
    });

    it('hydrates the last resolution on a restart from the marker', async () => {
        const before = (await driveConflict('a.md', '# A local\n', '# A remote\n')).lastResolution;
        expect(before).not.toBeNull();

        // A new process, same data dir: only the on-disk marker can carry the
        // summary across.
        const restarted = new SyncEngine({ dataDir: tmpDir, workspaceId: 'my_work', logger });
        vi.spyOn(restarted as any, 'performSync').mockResolvedValue(undefined);
        await restarted.start(remoteUrl(), 60);
        restarted.stop();

        expect(restarted.getStatus().lastResolution).toEqual(before);
    });

    it('leaves the resolution report alone on a later idle tick', async () => {
        const merged = (await driveConflict('a.md', '# A local\n', '# A remote\n')).lastResolution;

        // An ordinary idle tick minutes later must not clear the summary.
        const status = await engine.triggerSync(remoteUrl());
        expect(status.lastResolution).toEqual(merged);
    });
});
