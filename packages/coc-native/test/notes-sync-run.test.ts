/**
 * A whole sync through the addon: its steps arrive in order while it runs, and
 * the AI resolver's answers, refusals and exceptions reach it. What a sync
 * does is pinned in Rust (`rust/core/tests/sync_run.rs`).
 */

import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { runNotesSync } from '../src/notes-sync';
import type { NativeNotesSyncHandlers, NativeNotesSyncStatus } from '../src/notes-sync';

const GIT_ENV = ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM'] as const;

describe('runNotesSync', () => {
    let root: string;
    let logs: string[];
    let status: Partial<NativeNotesSyncStatus>;
    const saved = new Map(GIT_ENV.map(name => [name, process.env[name]]));

    const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' });
    const at = (...parts: string[]) => path.join(root, ...parts);

    const sync = (resolve?: NativeNotesSyncHandlers['resolve']) => runNotesSync({
        syncRepoDir: at('mirror'),
        localDir: at('notes'),
        lockPath: at('mirror.lock'),
        gitRemote: at('remote.git'),
        hostname: 'here',
        pushPending: false,
    }, {
        log: (level, message) => logs.push(`${level}: ${message}`),
        status: changes => Object.assign(status, changes),
        resolve,
    });

    beforeEach(() => {
        root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-native-sync-run-')));
        logs = [];
        status = {};
        fs.writeFileSync(at('gitconfig'), '[user]\nname = T\nemail = t@example.test\n[init]\ndefaultBranch = main\n[core]\nautocrlf = false\n');
        process.env.GIT_CONFIG_GLOBAL = at('gitconfig');
        process.env.GIT_CONFIG_NOSYSTEM = '1';
        git(root, 'init', '--bare', '-q', 'remote.git');
        // The remote already has a different a.md.
        git(root, 'clone', '-q', 'remote.git', 'other');
        fs.writeFileSync(at('other', 'a.md'), 'there\n');
        git(at('other'), 'add', '-A');
        git(at('other'), 'commit', '-q', '-m', 'first');
        git(at('other'), 'push', '-q', 'origin', 'HEAD');
        fs.mkdirSync(at('notes'));
        fs.writeFileSync(at('notes', 'a.md'), 'here\n');
    });

    afterEach(() => {
        for (const [name, value] of saved) {
            if (value === undefined) delete process.env[name];
            else process.env[name] = value;
        }
        fs.rmSync(root, { recursive: true, force: true });
    });

    it('asks the resolver mid-run and reports the merge', async () => {
        let during: Partial<NativeNotesSyncStatus> = {};
        await sync(async prompt => {
            during = { ...status };
            expect(prompt).toContain('File: a.md');
            return { success: true, response: 'both\n' };
        });

        expect(during).toMatchObject({ inProgress: true, reconcileInProgress: true });
        expect(status).toMatchObject({ inProgress: false, reconcileInProgress: false, lastError: null });
        expect(status.reconcileReport).toMatchObject({
            counts: { combined: 1 }, combined: ['a.md'],
            mergedCommit: git(at('remote.git'), 'rev-parse', 'HEAD').trim(),
        });
        expect(fs.readFileSync(at('notes', 'a.md'), 'utf8')).toBe('both');
        expect(logs).toContain('info: AI resolved conflict in a.md');
        expect(fs.existsSync(at('mirror.lock'))).toBe(false);
    });

    it.each([
        ['throws', async () => { throw new TypeError('offline'); }, 'TypeError: offline'],
        ['refuses', async () => ({ success: false, error: 'no quota' }), 'Error: no quota'],
    ])('keeps both sides when the resolver %s', async (_name, resolve, reason) => {
        await sync(resolve as NativeNotesSyncHandlers['resolve']);
        expect(logs).toContain(`warn: AI conflict resolution failed for a.md, falling back to simple merge: ${reason}`);
        expect(fs.readFileSync(at('notes', 'a.md'), 'utf8')).toBe('here\n\nthere\n');
    });

    it('runs without a resolver', async () => {
        await sync();
        expect(status.lastError).toBeNull();
        expect(fs.readFileSync(at('notes', 'a.md'), 'utf8')).toBe('here\n\nthere\n');
    });

    it('skips a mirror that is locked', async () => {
        fs.writeFileSync(at('mirror.lock'), String(process.pid));
        await sync();
        expect(logs).toEqual(['warn: Could not acquire sync lock, skipping']);
        expect(status).toEqual({});
        expect(fs.existsSync(at('mirror'))).toBe(false);
    });
});
