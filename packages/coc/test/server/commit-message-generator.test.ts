import { describe, it, expect, vi } from 'vitest';
import * as path from 'path';
import { generateCommitMessage } from '../../src/server/git/commit-message-generator';

const ROOT = path.resolve('/repo');
const ctx = (diff: string, mode: 'staged' | 'all' = 'staged') => ({
    mode,
    files: [{ filePath: path.join(ROOT, 'pkg', 'a.ts'), status: 'modified', stage: 'staged' }] as any,
    diff,
});

describe('commit message generator', () => {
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
