import { describe, expect, it, vi } from 'vitest';
import { readRepoGitSummaries } from '../../src/server/workspaces/repo-git-summary';
import type { GitInfoCacheRead } from '../../src/server/git/git-info-cache';

const READ: GitInfoCacheRead = {
    data: { branch: 'main', dirty: false, isGitRepo: true, remoteUrl: null },
    outcome: 'hit', gitProcessCount: 0, gitDurationMs: 0,
};

describe('repo Git summary scheduling', () => {
    it('uses free slots for later repos without waiting for a slow repo or hiding errors', async () => {
        const gates = new Map<string, () => void>();
        let running = 0;
        let peak = 0;
        const getOrFetchWithOutcome = vi.fn((id: string) => new Promise<GitInfoCacheRead>((resolve, reject) => {
            peak = Math.max(peak, ++running);
            gates.set(id, () => {
                running--;
                if (id === 'broken') reject(new Error('status failed'));
                else resolve(READ);
            });
        }));
        const ids = ['slow', 'b', 'c', 'd', 'later', 'broken'];
        const result = readRepoGitSummaries(ids, { cache: { getOrFetchWithOutcome } });
        expect([...gates.keys()]).toEqual(ids.slice(0, 4));
        gates.get('b')!();
        await vi.waitFor(() => expect(gates.has('later')).toBe(true));
        expect(running).toBe(4);
        gates.get('later')!();
        await vi.waitFor(() => expect(gates.has('broken')).toBe(true));
        for (const id of ['slow', 'c', 'd', 'broken']) gates.get(id)!();
        const summaries = await result;
        expect(peak).toBe(4);
        expect(summaries.get('later')?.branch).toBe('main');
        expect(summaries.get('broken')?.error).toBe(true);
    });
});
