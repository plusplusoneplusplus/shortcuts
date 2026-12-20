import { describe, expect, it } from 'vitest';
import { holdsWork } from '../src/manager';

describe('sandbox work preservation', () => {
    it('uses the native worktree decision for uncommitted, unpushed, and unmerged work', () => {
        expect(holdsWork({
            repo: 'app', path: '/app', main: true, uncommitted: true, unpushedCommits: 0, unmergedCommits: 0,
        })).toBe(true);
        expect(holdsWork({
            repo: 'app', path: '/app', main: true, uncommitted: false, unpushedCommits: 1, unmergedCommits: 0,
        })).toBe(true);
        expect(holdsWork({
            repo: 'app', path: '/app', main: true, uncommitted: false, unpushedCommits: 0, unmergedCommits: 1,
        })).toBe(true);
        expect(holdsWork({
            repo: 'app', path: '/app', main: true, uncommitted: false, unpushedCommits: 0, unmergedCommits: 0,
        })).toBe(false);
    });
});
