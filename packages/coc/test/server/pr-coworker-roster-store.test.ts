/**
 * Tests for the Team coworker roster store.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import {
    legacyPullRequestCoworkerRosterPaths,
    PullRequestCoworkerRosterStore,
    validatePullRequestCoworkerRosterInput,
} from '../../src/server/repos/pr-coworker-roster-store';

let tmpDir: string;
let dataDir: string;
let db: SqliteProcessStore;
let store: PullRequestCoworkerRosterStore;

beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-coworker-roster-store-test-'));
    dataDir = path.join(tmpDir, 'data');
    db = new SqliteProcessStore({ dbPath: ':memory:' });
    store = new PullRequestCoworkerRosterStore(db.getDatabase(), dataDir);
});

afterEach(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
});

function writeLegacy(workspaceId: string, repoId: string, contents: unknown, scope?: string): string {
    const paths = legacyPullRequestCoworkerRosterPaths(dataDir, workspaceId, repoId, scope);
    fs.mkdirSync(paths.dir, { recursive: true });
    fs.writeFileSync(paths.filePath, typeof contents === 'string' ? contents : JSON.stringify(contents), 'utf-8');
    return paths.filePath;
}

describe('PullRequestCoworkerRosterStore.list', () => {
    it('returns an empty roster when nothing is stored', () => {
        expect(store.list('ws-1', 'repo-1')).toEqual([]);
    });

    it('imports a legacy file once, dropping invalid entries, and deletes it', () => {
        const file = writeLegacy('ws-1', 'repo-1', {
            entries: [
                { id: '1', displayName: 'Valid Dev', addedAt: '2026-06-05T00:00:00.000Z' },
                { id: '2', addedAt: '2026-06-05T00:00:00.000Z' },
            ],
        });

        expect(store.list('ws-1', 'repo-1')).toEqual([
            { id: '1', displayName: 'Valid Dev', addedAt: '2026-06-05T00:00:00.000Z' },
        ]);
        expect(fs.existsSync(file)).toBe(false);
        expect(new PullRequestCoworkerRosterStore(db.getDatabase(), dataDir).list('ws-1', 'repo-1')).toHaveLength(1);
    });

    it('leaves an unreadable legacy file in place', () => {
        const file = writeLegacy('ws-1', 'repo-1', '{ not json');
        expect(store.list('ws-1', 'repo-1')).toEqual([]);
        expect(fs.existsSync(file)).toBe(true);
    });

    it('merges legacy workspace files into an origin roster, newest addedAt per coworker wins', () => {
        const originFile = writeLegacy('ws-1', 'repo-1', {
            entries: [{ id: '1', displayName: 'Old Name', addedAt: '2026-06-05T00:00:00.000Z' }],
        }, 'gh_org_repo');
        const workspaceFile = writeLegacy('ws-1', 'repo-1', {
            entries: [
                { id: '1', displayName: 'New Name', addedAt: '2026-06-06T00:00:00.000Z' },
                { id: '2', displayName: 'Other', addedAt: '2026-06-07T00:00:00.000Z' },
            ],
        });

        expect(store.list('ws-1', 'repo-1', 'gh_org_repo').map(e => e.displayName)).toEqual(['New Name', 'Other']);
        expect(fs.existsSync(originFile)).toBe(false);
        expect(fs.existsSync(workspaceFile)).toBe(false);
    });

    it('lists oldest first', () => {
        store.add('ws-1', 'repo-1', { id: 'b', displayName: 'Newer' }, { addedAt: '2026-06-06T00:00:00.000Z' });
        store.add('ws-1', 'repo-1', { id: 'a', displayName: 'Older' }, { addedAt: '2026-06-05T00:00:00.000Z' });
        expect(store.list('ws-1', 'repo-1').map(e => e.displayName)).toEqual(['Older', 'Newer']);
    });
});

describe('PullRequestCoworkerRosterStore.add', () => {
    it('persists coworkers in the database and writes no files', () => {
        const entries = store.add('ws-1', 'repo/one', {
            id: '123',
            displayName: 'Mona Dev',
            email: 'mona@example.invalid',
            avatarUrl: 'https://avatars.example.invalid/u/123',
        }, { addedAt: '2026-06-05T00:00:00.000Z' });

        expect(entries).toEqual([
            {
                id: '123',
                displayName: 'Mona Dev',
                email: 'mona@example.invalid',
                avatarUrl: 'https://avatars.example.invalid/u/123',
                addedAt: '2026-06-05T00:00:00.000Z',
            },
        ]);
        expect(new PullRequestCoworkerRosterStore(db.getDatabase(), dataDir).list('ws-1', 'repo/one')).toEqual(entries);
        expect(fs.existsSync(dataDir)).toBe(false);
    });

    it('dedupes by provider id and preserves the original addedAt', () => {
        store.add('ws-1', 'repo-1', {
            id: 'ABC',
            displayName: 'Old Name',
        }, { addedAt: '2026-06-05T00:00:00.000Z' });

        const entries = store.add('ws-1', 'repo-1', {
            id: 'abc',
            displayName: 'New Name',
            email: 'new@example.invalid',
        }, { addedAt: '2026-06-06T00:00:00.000Z' });

        expect(entries).toEqual([
            {
                id: 'abc',
                displayName: 'New Name',
                email: 'new@example.invalid',
                addedAt: '2026-06-05T00:00:00.000Z',
            },
        ]);
    });

    it('dedupes displayName-keyed entries when id is empty', () => {
        store.add('ws-1', 'repo-1', {
            id: '',
            displayName: 'Pat Dev',
        }, { addedAt: '2026-06-05T00:00:00.000Z' });

        const entries = store.add('ws-1', 'repo-1', {
            id: '',
            displayName: 'pat dev',
            avatarUrl: 'https://avatars.example.invalid/pat',
        }, { addedAt: '2026-06-06T00:00:00.000Z' });

        expect(entries).toEqual([
            {
                id: '',
                displayName: 'pat dev',
                avatarUrl: 'https://avatars.example.invalid/pat',
                addedAt: '2026-06-05T00:00:00.000Z',
            },
        ]);
    });

    it('keeps workspace and repo rosters isolated', () => {
        store.add('ws-a', 'repo-1', { id: '1', displayName: 'Workspace A' });
        store.add('ws-b', 'repo-1', { id: '1', displayName: 'Workspace B' });
        store.add('ws-a', 'repo-2', { id: '1', displayName: 'Repo 2' });

        expect(store.list('ws-a', 'repo-1')).toMatchObject([{ displayName: 'Workspace A' }]);
        expect(store.list('ws-b', 'repo-1')).toMatchObject([{ displayName: 'Workspace B' }]);
        expect(store.list('ws-a', 'repo-2')).toMatchObject([{ displayName: 'Repo 2' }]);
    });
});

describe('PullRequestCoworkerRosterStore.remove', () => {
    it('removes coworkers by provider id or displayName fallback key', () => {
        store.add('ws-1', 'repo-1', { id: '123', displayName: 'Mona Dev' });
        store.add('ws-1', 'repo-1', { id: '', displayName: 'Pat Dev' });

        expect(store.remove('ws-1', 'repo-1', '123')).toMatchObject([
            { displayName: 'Pat Dev' },
        ]);
        expect(store.remove('ws-1', 'repo-1', 'pat dev')).toEqual([]);
    });
});

describe('validatePullRequestCoworkerRosterInput', () => {
    it('trims identity fields and strips avatar URL query data', () => {
        expect(validatePullRequestCoworkerRosterInput({
            id: '  123  ',
            displayName: '  Mona Dev  ',
            email: '  mona@example.invalid  ',
            avatarUrl: 'https://avatars.example.invalid/u/123?token=drop#frag',
        })).toEqual({
            ok: true,
            entry: {
                id: '123',
                displayName: 'Mona Dev',
                email: 'mona@example.invalid',
                avatarUrl: 'https://avatars.example.invalid/u/123',
            },
        });
    });

    it('allows empty ids for displayName-keyed coworkers', () => {
        expect(validatePullRequestCoworkerRosterInput({
            id: '   ',
            displayName: 'Pat Dev',
        })).toEqual({
            ok: true,
            entry: {
                id: '',
                displayName: 'Pat Dev',
            },
        });
    });

    it('rejects invalid display names and avatar URLs', () => {
        expect(validatePullRequestCoworkerRosterInput({ id: '1', displayName: '   ' })).toEqual({
            ok: false,
            error: 'displayName must be a non-empty string',
        });
        expect(validatePullRequestCoworkerRosterInput({
            id: '1',
            displayName: 'Mona Dev',
            avatarUrl: 'https://user:token@avatars.example.invalid/u/123',
        })).toEqual({
            ok: false,
            error: 'avatarUrl must not contain credentials',
        });
    });
});
