import { describe, expect, it } from 'vitest';
import { sandboxBuildWorktreeBranch, sandboxMatchesCopyPattern, sandboxSlugifyBranchComponent } from '../src/sandbox-names';

describe('native sandbox names', () => {
    it('slugifies and builds stable branch names, treating undefined as empty', () => {
        expect(sandboxSlugifyBranchComponent('  Fix: Login Bug!! ')).toBe('fix-login-bug');
        expect(sandboxSlugifyBranchComponent(undefined)).toBe('run');
        expect(sandboxBuildWorktreeBranch('Fix login', 'abc')).toBe('coc/fix-login-a9993e36');
        expect(sandboxBuildWorktreeBranch(undefined, 'abc')).toBe('coc/run-a9993e36');
    });

    it('matches copy patterns by segment rules', () => {
        expect(sandboxMatchesCopyPattern('a/b/.env', '.env')).toBe(true);
        expect(sandboxMatchesCopyPattern('a/b/c.log', 'b/*.log')).toBe(false);
        expect(sandboxMatchesCopyPattern('a/b/c.log', 'a/**')).toBe(true);
        expect(sandboxMatchesCopyPattern('a/b', '../a/b')).toBe(false);
    });
});
