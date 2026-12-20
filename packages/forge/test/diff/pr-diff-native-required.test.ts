import { describe, expect, it, vi } from 'vitest';

vi.mock('@plusplusoneplusplus/coc-native', async importOriginal => ({
    ...await importOriginal<typeof import('@plusplusoneplusplus/coc-native')>(),
    loadNativeGit: () => { throw new Error('Missing/stale addon; npm run build:native -w packages/coc-native'); },
}));

import { createPullRequestDiffProvider, createPullRequestIterationDiffProvider } from '../../src/diff/pr-diff-provider';
import type { IDiffProvider } from '../../src/diff/types';
import type { PullRequestDiffService } from '../../src/diff/pr-diff-provider';

const operations: Array<[string, (provider: IDiffProvider) => Promise<unknown>]> = [
    ['listFiles', p => p.listFiles()],
    ['getFileDiff', p => p.getFileDiff('file.txt')],
    ['getFullDiff', p => p.getFullDiff()],
    ['prefetchAll', p => p.prefetchAll()],
    ['getSummary', p => p.getSummary()],
];

describe.each(['pr', 'pr-iteration'] as const)('%s requires native processing', kind => {
    it.each(operations)('%s exposes rebuild diagnostics before authenticated I/O', async (_name, call) => {
        const fetch = vi.fn().mockResolvedValue('');
        const source = {
            repositoryRoot: process.cwd(), provider: 'github' as const,
            remoteRepositoryId: 'owner/repo', pullRequestId: 1,
        };
        const context = {
            workspaceId: 'workspace-a', host: 'provider.example', repository: 'github:owner/repo',
        };
        const provider = kind === 'pr'
            ? createPullRequestDiffProvider({ ...source, kind }, { getDiff: fetch } as unknown as PullRequestDiffService, context)
            : createPullRequestIterationDiffProvider({ ...source, kind, iterationId: 3, baseIterationId: 1 }, fetch, context);
        await expect(call(provider)).rejects.toThrow('npm run build:native -w packages/coc-native');
        expect(fetch).not.toHaveBeenCalled();
    });
});
