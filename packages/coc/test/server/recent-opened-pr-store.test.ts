/**
 * Tests for the "Recently opened" pull request store.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import {
    MAX_RECENT_OPENED_PULL_REQUESTS,
    RecentOpenedPullRequestStore,
} from '../../src/server/repos/recent-opened-pr-store';

const ORIGIN = { storageOriginId: 'gh_org_repo' };

describe('RecentOpenedPullRequestStore', () => {
    let db: SqliteProcessStore;
    let store: RecentOpenedPullRequestStore;

    beforeEach(() => {
        db = new SqliteProcessStore({ dbPath: ':memory:' });
        store = new RecentOpenedPullRequestStore(db.getDatabase());
    });

    afterEach(() => {
        db.close();
    });

    const at = (minute: number) => new Date(Date.UTC(2026, 5, 5, 0, minute)).toISOString();

    function storedCount(): number {
        return db.getDatabase()
            .prepare(`SELECT COUNT(*) AS n FROM documents WHERE collection = 'recent-opened-prs'`)
            .get<{ n: number }>()!.n;
    }

    it('lists newest first, moves a reopened PR to the top, and survives a restart', () => {
        store.record('ws', 'repo', { number: 1, title: 'One' }, { openedAt: at(1) }, ORIGIN);
        store.record('ws', 'repo', { number: 2, title: 'Two' }, { openedAt: at(2) }, ORIGIN);
        store.record('ws', 'repo', { number: 1, title: 'One again' }, { openedAt: at(3) }, ORIGIN);
        const restarted = new RecentOpenedPullRequestStore(db.getDatabase());
        expect(restarted.list('ws', 'repo', ORIGIN).map(e => [e.number, e.title])).toEqual([[1, 'One again'], [2, 'Two']]);
    });

    it('keeps only the newest entries per scope and deletes the rest', () => {
        for (let i = 1; i <= MAX_RECENT_OPENED_PULL_REQUESTS + 3; i++) {
            store.record('ws', 'repo', { number: i, title: `PR ${i}` }, { openedAt: at(i) }, ORIGIN);
        }
        const entries = store.list('ws', 'repo', ORIGIN);
        expect(entries).toHaveLength(MAX_RECENT_OPENED_PULL_REQUESTS);
        expect(entries[0].number).toBe(MAX_RECENT_OPENED_PULL_REQUESTS + 3);
        expect(storedCount()).toBe(MAX_RECENT_OPENED_PULL_REQUESTS);
    });

    it('keeps record order when the clock has not moved between records', () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        try {
            vi.setSystemTime(new Date(at(5)));
            for (const number of [8, 9, 10]) store.record('ws', 'repo', { number, title: `PR ${number}` }, undefined, ORIGIN);
            expect(store.list('ws', 'repo', ORIGIN).map(entry => entry.number)).toEqual([10, 9, 8]);
        } finally {
            vi.useRealTimers();
        }
    });

    it('removes an entry and returns what is left', () => {
        store.record('ws', 'repo', { number: 1, title: 'One' }, { openedAt: at(1) }, ORIGIN);
        store.record('ws', 'repo', { number: 2, title: 'Two' }, { openedAt: at(2) }, ORIGIN);
        expect(store.remove('ws', 'repo', 2, ORIGIN).map(e => e.number)).toEqual([1]);
    });

    it('isolates repos that share a workspace when not origin-scoped', () => {
        store.record('ws', 'repo-a', { number: 1, title: 'A' }, { openedAt: at(1) });
        store.record('ws', 'repo-b', { number: 1, title: 'B' }, { openedAt: at(2) });
        expect(store.list('ws', 'repo-a').map(e => e.title)).toEqual(['A']);
        expect(store.list('ws', 'repo-b').map(e => e.title)).toEqual(['B']);
        expect(store.remove('ws', 'repo-a', 1)).toEqual([]);
        expect(store.list('ws', 'repo-b').map(e => e.title)).toEqual(['B']);
    });
});
