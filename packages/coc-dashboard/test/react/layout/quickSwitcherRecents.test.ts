/** @vitest-environment jsdom */
import { beforeEach, describe, expect, it } from 'vitest';
import {
    addRecent,
    formatLastUsed,
    loadQuickSwitcherRecents,
    normalizeRecentHash,
    QUICK_SWITCHER_RECENTS_KEY,
    recordQuickSwitcherVisit,
    resolveLastUsed,
} from '../../../src/react/layout/quick-switcher/quickSwitcherRecents';

describe('normalizeRecentHash', () => {
    it('drops queries and trailing slashes and ignores empty hashes', () => {
        expect(normalizeRecentHash('#repos/w1/chats?view=agents')).toBe('#repos/w1/chats');
        expect(normalizeRecentHash('#admin/')).toBe('#admin');
        expect(normalizeRecentHash('')).toBeNull();
        expect(normalizeRecentHash('#')).toBeNull();
    });

    it('rewrites other chat routes to the owner chat route', () => {
        expect(normalizeRecentHash('#repos/w1/activity/p1')).toBe('#repos/w1/chats/p1');
        expect(normalizeRecentHash('#repos/group-team/chats/member/w1/p%201')).toBe('#repos/w1/chats/p%201');
    });
});

describe('addRecent', () => {
    it('moves a revisited hash to the front and respects the cap', () => {
        let list = addRecent([], '#a', 1);
        list = addRecent(list, '#b', 2);
        list = addRecent(list, '#a?x=1', 3);
        expect(list).toEqual([{ hash: '#a', at: 3 }, { hash: '#b', at: 2 }]);
        expect(addRecent(list, '#c', 4, 2).map(e => e.hash)).toEqual(['#c', '#a']);
    });
});

describe('storage', () => {
    beforeEach(() => localStorage.clear());

    it('records visits and reads them back', () => {
        recordQuickSwitcherVisit('#repos/w1', 10);
        recordQuickSwitcherVisit('#admin', 20);
        expect(loadQuickSwitcherRecents()).toEqual([{ hash: '#admin', at: 20 }, { hash: '#repos/w1', at: 10 }]);
    });

    it('survives corrupt storage', () => {
        localStorage.setItem(QUICK_SWITCHER_RECENTS_KEY, '{not json');
        expect(loadQuickSwitcherRecents()).toEqual([]);
        localStorage.setItem(QUICK_SWITCHER_RECENTS_KEY, JSON.stringify([{ hash: '#a', at: 'x' }, { hash: '#b', at: 5 }]));
        expect(loadQuickSwitcherRecents()).toEqual([{ hash: '#b', at: 5 }]);
    });
});

describe('resolveLastUsed', () => {
    const hashes = ['#repos', '#repos/w1', '#repos/w1/chats/p1', '#admin'];

    it('credits the longest matching item and keeps the newest visit', () => {
        const map = resolveLastUsed(hashes, [
            { hash: '#repos/w1/chats/p1', at: 5 },
            { hash: '#repos/w1/git', at: 3 },
            { hash: '#repos/w1/files', at: 4 },
            { hash: '#admin/server', at: 2 },
        ]);
        expect(Object.fromEntries(map)).toEqual({ '#repos/w1/chats/p1': 5, '#repos/w1': 4, '#admin': 2 });
    });

    it('does not credit the Repos page for a gone workspace', () => {
        expect(resolveLastUsed(hashes, [{ hash: '#repos/gone/chats', at: 1 }]).size).toBe(0);
        expect(resolveLastUsed(hashes, [{ hash: '#repos', at: 1 }]).get('#repos')).toBe(1);
    });

    it('does not treat a longer name as a sub-route', () => {
        expect(resolveLastUsed(['#admin'], [{ hash: '#admin-x', at: 1 }]).size).toBe(0);
    });
});

describe('formatLastUsed', () => {
    const now = 100 * 24 * 60 * 60 * 1000;
    it('formats short relative times', () => {
        expect(formatLastUsed(now - 10_000, now)).toBe('just now');
        expect(formatLastUsed(now - 5 * 60_000, now)).toBe('5m ago');
        expect(formatLastUsed(now - 3 * 3_600_000, now)).toBe('3h ago');
        expect(formatLastUsed(now - 30 * 3_600_000, now)).toBe('yesterday');
        expect(formatLastUsed(now - 4 * 86_400_000, now)).toBe('4d ago');
        expect(formatLastUsed(now - 21 * 86_400_000, now)).toBe('3w ago');
    });
});
