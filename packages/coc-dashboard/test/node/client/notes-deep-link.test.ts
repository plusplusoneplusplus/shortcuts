import { describe, it, expect } from 'vitest';
import { buildNoteHash, parseActivityDeepLink } from '../../../src/react/layout/Router';

describe('buildNoteHash', () => {
    it('builds a hash for a simple note path', () => {
        expect(buildNoteHash('ws-1', 'MyNotebook'))
            .toBe('#repos/ws-1/notes/MyNotebook');
    });

    it('builds a hash for a multi-segment note path', () => {
        expect(buildNoteHash('ws-1', 'MyNotebook/Section/Page.md'))
            .toBe('#repos/ws-1/notes/MyNotebook/Section/Page.md');
    });

    it('encodes special characters per segment', () => {
        expect(buildNoteHash('ws-1', 'My Notebook/Page 1.md'))
            .toBe('#repos/ws-1/notes/My%20Notebook/Page%201.md');
    });

    it('encodes unicode characters', () => {
        expect(buildNoteHash('ws-1', '中文/notes.md'))
            .toBe('#repos/ws-1/notes/%E4%B8%AD%E6%96%87/notes.md');
    });

    it('encodes workspace ID', () => {
        expect(buildNoteHash('ws 1', 'page.md'))
            .toBe('#repos/ws%201/notes/page.md');
    });
});

describe('activity deep-link reserved parent-run segments', () => {
    it('does not treat Ralph subroutes as process ids', () => {
        expect(parseActivityDeepLink('#repos/ws-1/activity/ralph/session-1')).toBeNull();
    });
});
