import { describe, expect, it } from 'vitest';
import { sandboxBaseRefError, sandboxLifecycleRoute, sandboxParseWorktrees, sandboxReleaseAction, sandboxWorktreeHasUncommittedChanges, sandboxWorktreeHoldsWork } from '../src/sandbox-lifecycle';

describe('native sandbox lifecycle routing', () => {
    it('validates base refs using JavaScript UTF-16 lengths and error precedence', () => {
        expect(sandboxBaseRefError(`${'😀'.repeat(127)}a`)).toBeUndefined();
        expect(sandboxBaseRefError('😀'.repeat(128))).toBe('baseRef must be at most 255 characters');
        expect(sandboxBaseRefError('\ud800')).toBeUndefined();
        expect(sandboxBaseRefError('-a ..')).toBe('baseRef must not start with "-"');
        expect(sandboxBaseRefError('a\u007f..')).toBe('baseRef must not contain whitespace or control characters');
        expect(sandboxBaseRefError('a..b')).toBe('baseRef must not contain ".."');
    });

    it('parses worktree listings while ignoring bare and malformed entries', () => {
        expect(sandboxParseWorktrees(
            'worktree /bare.git\r\nbare\r\n\r\nworktree /one\r\nbranch refs/heads/topic\r\n\r\nworktree /two\r\ndetached\r\n\r\nworktree \r\n\r\nworktree /three\nbranch refs/heads/\n',
        )).toEqual([{ dir: '/one', branch: 'topic' }, { dir: '/two' }, { dir: '/three' }]);
    });

    it('ignores an untracked directory only when it contains another worktree', () => {
        expect(sandboxWorktreeHasUncommittedChanges('?? nested/\0', '/sandbox/app', ['/sandbox/app', '/sandbox/app/nested'])).toBe(false);
        expect(sandboxWorktreeHasUncommittedChanges('?? other/\0', '/sandbox/app', ['/sandbox/app', '/sandbox/app/nested'])).toBe(true);
        expect(sandboxWorktreeHasUncommittedChanges(' M README.md\0', '/sandbox/app', ['/sandbox/app', '/sandbox/app/nested'])).toBe(true);
    });

    it('routes ensure-ready based on record status and root presence', () => {
        expect(sandboxLifecycleRoute('ensure-ready', 'ready', true)).toBe('ready');
        expect(sandboxLifecycleRoute('ensure-ready', 'ready', false)).toBe('recover-missing-ready');
        expect(sandboxLifecycleRoute('ensure-ready', 'parked')).toBe('restore-parked');
        expect(sandboxLifecycleRoute('ensure-ready', 'removed')).toBe('revive-removed');
        expect(sandboxLifecycleRoute('ensure-ready', 'preparing')).toBe('not-ready');
        expect(sandboxLifecycleRoute('ensure-ready', undefined)).toBe('not-found');
    });

    it('routes explicit restore and revive requests without changing their status rules', () => {
        expect(sandboxLifecycleRoute('restore', 'ready')).toBe('ready');
        expect(sandboxLifecycleRoute('restore', 'parked')).toBe('restore-parked');
        expect(sandboxLifecycleRoute('restore', 'removed')).toBe('not-found');
        expect(sandboxLifecycleRoute('restore', 'failed')).toBe('invalid-state');
        expect(sandboxLifecycleRoute('revive', 'ready')).toBe('ready');
        expect(sandboxLifecycleRoute('revive', 'removed')).toBe('revive-removed');
        expect(sandboxLifecycleRoute('revive', undefined)).toBe('not-found');
        expect(sandboxLifecycleRoute('revive', 'parked')).toBe('invalid-state');
    });
});

describe('native sandbox release decisions', () => {
    it('parks ready sandboxes only for an explicit always request or work to preserve', () => {
        expect(sandboxReleaseAction({
            status: 'ready', parkMode: 'always', hasUnsavedWork: false, force: false, hasUncommittedWork: false,
        })).toBe('park');
        expect(sandboxReleaseAction({
            status: 'ready', parkMode: 'if-work', hasUnsavedWork: true, force: false, hasUncommittedWork: false,
        })).toBe('park');
        expect(sandboxReleaseAction({
            status: 'ready', parkMode: 'if-work', hasUnsavedWork: false, force: false, hasUncommittedWork: false,
        })).toBe('remove');
        expect(sandboxReleaseAction({
            status: 'failed', parkMode: 'always', hasUnsavedWork: true, force: false, hasUncommittedWork: false,
        })).toBe('remove');
    });

    it('refuses removal of uncommitted work unless forced', () => {
        expect(sandboxReleaseAction({
            status: 'ready', parkMode: 'never', hasUnsavedWork: false, force: false, hasUncommittedWork: true,
        })).toBe('refuse-uncommitted-work');
        expect(sandboxReleaseAction({
            status: 'ready', parkMode: 'never', hasUnsavedWork: false, force: true, hasUncommittedWork: true,
        })).toBe('remove');
    });

    it('counts uncommitted, unpushed, and unmerged work as work to preserve', () => {
        expect(sandboxWorktreeHoldsWork({ uncommitted: true, unpushedCommits: 0, unmergedCommits: 0 })).toBe(true);
        expect(sandboxWorktreeHoldsWork({ uncommitted: false, unpushedCommits: 2, unmergedCommits: 0 })).toBe(true);
        expect(sandboxWorktreeHoldsWork({ uncommitted: false, unpushedCommits: 0, unmergedCommits: 1 })).toBe(true);
        expect(sandboxWorktreeHoldsWork({ uncommitted: false, unpushedCommits: 0, unmergedCommits: 0 })).toBe(false);
    });
});
