import { describe, it, expect, vi } from 'vitest';
import * as path from 'path';
import {
    buildCommitMessagePrompt,
    cleanCommitMessage,
    generateCommitMessage,
    COMMIT_DIFF_MAX_CHARS,
    COMMIT_MESSAGE_STYLE_RULES,
} from '../../src/server/git/commit-message-generator';

const ROOT = path.resolve('/repo');
const ctx = (diff: string, mode: 'staged' | 'all' = 'staged') => ({
    mode,
    files: [{ filePath: path.join(ROOT, 'pkg', 'a.ts'), status: 'modified', stage: 'staged' }] as any,
    diff,
});

describe('commit message generator', () => {
    it('prompt carries the Conventional Commits style rules', () => {
        const prompt = buildCommitMessagePrompt(ROOT, ctx('+x\n'));
        for (const rule of COMMIT_MESSAGE_STYLE_RULES) expect(prompt).toContain(rule);
        expect(prompt).toContain('type(scope): subject');
        expect(prompt).toMatch(/imperative/);
        expect(prompt).toMatch(/72 characters/);
        expect(prompt).toMatch(/blank line/);
    });

    it('prompt lists files with forward-slash repo-relative paths and states the mode', () => {
        expect(buildCommitMessagePrompt(ROOT, ctx('+x\n'))).toContain('- modified pkg/a.ts');
        expect(buildCommitMessagePrompt(ROOT, ctx('+x\n'))).toContain('only the staged changes');
        expect(buildCommitMessagePrompt(ROOT, ctx('+x\n', 'all'))).toContain('including untracked');
    });

    it('truncates very large diffs', () => {
        const big = 'y'.repeat(COMMIT_DIFF_MAX_CHARS + 5000);
        const prompt = buildCommitMessagePrompt(ROOT, ctx(big));
        expect(prompt).toContain('[diff truncated');
        expect(prompt.length).toBeLessThan(COMMIT_DIFF_MAX_CHARS + 4000);
    });

    it('cleans fences, CRLF and extra blank lines', () => {
        expect(cleanCommitMessage('```text\r\nfix(a): b  \r\n\r\n\r\n\r\nbody\r\n```')).toBe('fix(a): b\n\nbody');
        expect(cleanCommitMessage('feat: only subject\n')).toBe('feat: only subject');
        expect(cleanCommitMessage('feat: s\nbody right after')).toBe('feat: s\n\nbody right after');
    });

    it('returns failures and empty output as errors', async () => {
        const fail = vi.fn().mockResolvedValue({ success: false, error: 'boom', unavailable: true });
        expect(await generateCommitMessage(ROOT, ctx('+x'), { invoke: fail })).toEqual({ success: false, error: 'boom', unavailable: true });
        const empty = vi.fn().mockResolvedValue({ success: true, response: '  ' });
        expect((await generateCommitMessage(ROOT, ctx('+x'), { invoke: empty })).success).toBe(false);
    });

    it('passes the model through', async () => {
        const ok = vi.fn().mockResolvedValue({ success: true, response: 'chore: x' });
        expect(await generateCommitMessage(ROOT, ctx('+x'), { invoke: ok, model: 'm' })).toEqual({ success: true, message: 'chore: x' });
        expect(ok).toHaveBeenCalledWith(expect.any(String), 'm');
    });
});
