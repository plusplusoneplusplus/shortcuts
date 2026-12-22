/**
 * Tests for ReposGrid localStorage persistence helpers.
 * Covers group collapse state persisted across sidebar toggle / page refresh.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import {
    loadGroupExpandedState,
    saveGroupExpandedState,
} from '../../../src/react/repos/ReposGrid';

const KEY = 'coc-git-group-expanded-state';

describe('loadGroupExpandedState', () => {
    beforeEach(() => {
        localStorage.clear();
    });

    it('returns empty object when localStorage has no entry', () => {
        expect(loadGroupExpandedState()).toEqual({});
    });

    it('returns parsed state when a valid JSON entry exists', () => {
        const stored = { 'github.com/user/repo': false, 'github.com/other/repo': true };
        localStorage.setItem(KEY, JSON.stringify(stored));
        expect(loadGroupExpandedState()).toEqual(stored);
    });

    it('returns empty object when localStorage entry is invalid JSON', () => {
        localStorage.setItem(KEY, 'not-json}}}');
        expect(loadGroupExpandedState()).toEqual({});
    });
});

describe('saveGroupExpandedState', () => {
    beforeEach(() => {
        localStorage.clear();
    });

    it('writes state to localStorage as JSON', () => {
        const state = { 'github.com/user/repo': false };
        saveGroupExpandedState(state);
        expect(JSON.parse(localStorage.getItem(KEY)!)).toEqual(state);
    });

    it('overwrites a previous entry', () => {
        saveGroupExpandedState({ 'github.com/a': false });
        saveGroupExpandedState({ 'github.com/b': false });
        expect(JSON.parse(localStorage.getItem(KEY)!)).toEqual({ 'github.com/b': false });
    });
});

describe('round-trip: save then load', () => {
    beforeEach(() => {
        localStorage.clear();
    });

    it('survives a save/load cycle with multiple groups', () => {
        const state: Record<string, boolean> = {
            'github.com/a/repo': false,
            'github.com/b/repo': true,
            'github.com/c/repo': false,
        };
        saveGroupExpandedState(state);
        expect(loadGroupExpandedState()).toEqual(state);
    });
});
