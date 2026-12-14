import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
    createCommitDiffSource,
    createBranchRangeDiffSource,
    createPrDiffSource,
    fetchDiffUrl,
    loadSourceFileDiff,
    type DiffSource,
    peekDiffCache,
    primeDiffCache,
    clearDiffFetchCache,
    extractFilePathsFromDiff,
    extractFileStatsFromDiff,
    extractFileDiffFromCombined,
} from '../../../src/react/features/git/diff/diffSource';

// diffSource fetches diffs via requestForWorkspace (clone-routed), so mock that
// seam. The path-builder factories (createCommitDiffSource, …) resolve their
// client through getCocClientForWorkspace, which with an empty registry returns
// the default client whose path builders are pure — no mock needed for those.
// getCocClientForWorkspace is wrapped (not replaced) so the real resolution still
// runs while tests can assert WHEN the factories reach for a client.
vi.mock('../../../src/react/repos/cloneRegistry', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../../src/react/repos/cloneRegistry')>();
    return {
        ...actual,
        requestForWorkspace: vi.fn(),
        getCocClientForWorkspace: vi.fn(actual.getCocClientForWorkspace),
    };
});

import { getCocClientForWorkspace, requestForWorkspace, registerCloneBaseUrls, resetCloneRegistryForTests } from '../../../src/react/repos/cloneRegistry';

const mockedRequestForWorkspace = vi.mocked(requestForWorkspace);
const mockedGetCocClientForWorkspace = vi.mocked(getCocClientForWorkspace);
const { getCocClientForWorkspace: actualGetClient } = await vi.importActual<typeof import('../../../src/react/repos/cloneRegistry')>('../../../src/react/repos/cloneRegistry');

/** The URL a URL-backed source requests for one file (mocked transport). */
async function urlOf(source: DiffSource, filePath: string, full?: boolean): Promise<string> {
    mockedRequestForWorkspace.mockResolvedValueOnce({ diff: '' });
    await source.fetchFileDiff(filePath, full ? { full } : undefined);
    return mockedRequestForWorkspace.mock.lastCall![1] as string;
}

async function fullUrlOf(source: DiffSource): Promise<string> {
    mockedRequestForWorkspace.mockResolvedValueOnce({ diff: '' });
    await source.fetchFullDiff!();
    return mockedRequestForWorkspace.mock.lastCall![1] as string;
}

const fileContent = {
    path: 'src/foo.ts',
    fileName: 'foo.ts',
    language: 'typescript',
    base: { content: 'old\n', ref: 'base-sha', exists: true },
    head: { content: 'new\n', ref: 'head-sha', exists: true },
    binary: false,
    tooLarge: false,
};

describe('createCommitDiffSource', () => {
    const ws = 'ws1';
    const hash = 'abc1234def5678';

    it('fetchFileDiff requests builds correct path', async () => {
        const source = createCommitDiffSource(ws, hash);
        expect(await urlOf(source, 'src/foo.ts')).toBe(
            '/workspaces/ws1/git/commits/abc1234def5678/files/src%2Ffoo.ts/diff',
        );
    });

    it('fetchFileDiff requests with full=true appends query param', async () => {
        const source = createCommitDiffSource(ws, hash);
        expect(await urlOf(source, 'src/foo.ts', true)).toBe(
            '/workspaces/ws1/git/commits/abc1234def5678/files/src%2Ffoo.ts/diff?full=true',
        );
    });

    it('fetchFileDiff requests names the old path only for a file the commit renamed', async () => {
        const source = createCommitDiffSource(ws, hash, { renames: { 'src/new name.ts': 'lib/old.ts' } });
        expect(await urlOf(source, 'src/new name.ts')).toBe(
            '/workspaces/ws1/git/commits/abc1234def5678/files/src%2Fnew%20name.ts/diff?oldPath=lib%2Fold.ts',
        );
        expect(await urlOf(source, 'src/new name.ts', true)).toBe(
            '/workspaces/ws1/git/commits/abc1234def5678/files/src%2Fnew%20name.ts/diff?full=true&oldPath=lib%2Fold.ts',
        );
        expect(await urlOf(source, 'src/foo.ts')).toBe(
            '/workspaces/ws1/git/commits/abc1234def5678/files/src%2Ffoo.ts/diff',
        );
    });

    it('fetchFileDiff requests encodes special characters', async () => {
        const source = createCommitDiffSource('my workspace', hash);
        expect(await urlOf(source, 'path with spaces/file.ts')).toBe(
            '/workspaces/my%20workspace/git/commits/abc1234def5678/files/path%20with%20spaces%2Ffile.ts/diff',
        );
    });

    it('fetchFullDiff requests the combined endpoint', async () => {
        const source = createCommitDiffSource(ws, hash);
        expect(await fullUrlOf(source)).toBe(
            '/workspaces/ws1/git/commits/abc1234def5678/diff',
        );
    });

    it('commentContext returns hash-based refs', () => {
        const source = createCommitDiffSource(ws, hash);
        const ctx = source.commentContext('src/bar.ts');
        expect(ctx).toEqual({
            repositoryId: 'ws1',
            filePath: 'src/bar.ts',
            oldRef: 'abc1234def5678^',
            newRef: 'abc1234def5678',
        });
    });

    it('label shows short hash (first 7 chars)', () => {
        const source = createCommitDiffSource(ws, hash);
        expect(source.label).toBe('Commit abc1234');
    });

    it('chat is populated with workspaceId, commitHash, and commitMessage', () => {
        const source = createCommitDiffSource(ws, hash, {
            commit: { subject: 'fix: something' },
        });
        expect(source.chat).toEqual({
            workspaceId: 'ws1',
            commitHash: 'abc1234def5678',
            commitMessage: 'fix: something',
        });
    });

    it('chat.commitMessage is undefined when commit not provided', () => {
        const source = createCommitDiffSource(ws, hash);
        expect(source.chat).toEqual({
            workspaceId: 'ws1',
            commitHash: 'abc1234def5678',
            commitMessage: undefined,
        });
    });

    it('supportsTruncation is false', () => {
        const source = createCommitDiffSource(ws, hash);
        expect(source.supportsTruncation).toBe(false);
    });

    it('files defaults to empty array', () => {
        const source = createCommitDiffSource(ws, hash);
        expect(source.files).toEqual([]);
    });

    it('files uses provided array', () => {
        const source = createCommitDiffSource(ws, hash, { files: ['a.ts', 'b.ts'] });
        expect(source.files).toEqual(['a.ts', 'b.ts']);
    });

    it('cacheKey includes hash', () => {
        const source = createCommitDiffSource(ws, hash);
        expect(source.cacheKey).toBe('commit:abc1234def5678');
    });

    it('loads paired content through the workspace client on every call', async () => {
        const firstLoader = vi.fn().mockResolvedValue(fileContent);
        const secondLoader = vi.fn().mockResolvedValue(fileContent);
        mockedGetCocClientForWorkspace.mockClear();
        mockedGetCocClientForWorkspace
            .mockReturnValueOnce({ git: { getCommitFileDiffContent: firstLoader } } as unknown as ReturnType<typeof getCocClientForWorkspace>)
            .mockReturnValueOnce({ git: { getCommitFileDiffContent: secondLoader } } as unknown as ReturnType<typeof getCocClientForWorkspace>);
        const source = createCommitDiffSource(ws, hash);

        await expect(source.fetchFileContent?.('src/foo.ts')).resolves.toBe(fileContent);
        await expect(source.fetchFileContent?.('src/bar.ts')).resolves.toBe(fileContent);

        expect(mockedGetCocClientForWorkspace).toHaveBeenCalledTimes(2);
        expect(mockedGetCocClientForWorkspace).toHaveBeenNthCalledWith(1, ws);
        expect(mockedGetCocClientForWorkspace).toHaveBeenNthCalledWith(2, ws);
        expect(firstLoader).toHaveBeenCalledWith(ws, hash, 'src/foo.ts');
        expect(secondLoader).toHaveBeenCalledWith(ws, hash, 'src/bar.ts');
    });
});

describe('createBranchRangeDiffSource', () => {
    const ws = 'ws1';

    it('fetchFileDiff requests builds correct branch-range path', async () => {
        const source = createBranchRangeDiffSource(ws);
        expect(await urlOf(source, 'src/foo.ts')).toBe(
            '/workspaces/ws1/git/branch-range/files/src%2Ffoo.ts/diff',
        );
    });

    it('fetchFileDiff requests with full=true appends query param', async () => {
        const source = createBranchRangeDiffSource(ws);
        expect(await urlOf(source, 'src/foo.ts', true)).toBe(
            '/workspaces/ws1/git/branch-range/files/src%2Ffoo.ts/diff?full=true',
        );
    });

    it('has no combined diff', () => {
        const source = createBranchRangeDiffSource(ws);
        expect(source.fetchFullDiff).toBeUndefined();
    });

    it('commentContext returns symbolic refs', () => {
        const source = createBranchRangeDiffSource(ws);
        const ctx = source.commentContext('src/bar.ts');
        expect(ctx).toEqual({
            repositoryId: 'ws1',
            filePath: 'src/bar.ts',
            oldRef: 'branch-base',
            newRef: 'branch-head',
        });
    });

    it('label is "Branch diff"', () => {
        const source = createBranchRangeDiffSource(ws);
        expect(source.label).toBe('Branch diff');
    });

    it('chat is null', () => {
        const source = createBranchRangeDiffSource(ws);
        expect(source.chat).toBeNull();
    });

    it('supportsTruncation is true', () => {
        const source = createBranchRangeDiffSource(ws);
        expect(source.supportsTruncation).toBe(true);
    });

    it('files defaults to empty array', () => {
        const source = createBranchRangeDiffSource(ws);
        expect(source.files).toEqual([]);
    });

    it('files uses provided array', () => {
        const source = createBranchRangeDiffSource(ws, { files: ['x.ts', 'y.ts'] });
        expect(source.files).toEqual(['x.ts', 'y.ts']);
    });

    it('cacheKey is "branch-range:default-branch"', () => {
        const source = createBranchRangeDiffSource(ws);
        expect(source.cacheKey).toBe('branch-range:default-branch');
    });

    describe("baseMode 'upstream'", () => {
        const upstream = () => createBranchRangeDiffSource(ws, { baseMode: 'upstream' });

        it('fetchFileDiff requests appends base=upstream', async () => {
            expect(await urlOf(upstream(), 'src/foo.ts')).toBe(
                '/workspaces/ws1/git/branch-range/files/src%2Ffoo.ts/diff?base=upstream',
            );
        });

        it('fetchFileDiff requests combines full and base', async () => {
            expect(await urlOf(upstream(), 'src/foo.ts', true)).toBe(
                '/workspaces/ws1/git/branch-range/files/src%2Ffoo.ts/diff?full=true&base=upstream',
            );
        });

        it('uses its own cache key so modes do not share cached diffs', () => {
            expect(upstream().cacheKey).toBe('branch-range:upstream');
            expect(upstream().cacheKey).not.toBe(createBranchRangeDiffSource(ws).cacheKey);
        });

        it('labels the panel "Unpushed diff"', () => {
            expect(upstream().label).toBe('Unpushed diff');
        });
    });

    it.each([
        ['default-branch', undefined],
        ['upstream', 'upstream'],
    ] as const)('loads %s paired content with the selected base mode', async (expectedBase, configuredBase) => {
        const getBranchRangeFileDiffContent = vi.fn().mockResolvedValue(fileContent);
        mockedGetCocClientForWorkspace.mockReturnValueOnce({
            git: { getBranchRangeFileDiffContent },
        } as unknown as ReturnType<typeof getCocClientForWorkspace>);
        const source = createBranchRangeDiffSource(ws, configuredBase ? { baseMode: configuredBase } : undefined);

        await expect(source.fetchFileContent?.('src/foo.ts')).resolves.toBe(fileContent);

        expect(mockedGetCocClientForWorkspace).toHaveBeenCalledWith(ws);
        expect(getBranchRangeFileDiffContent).toHaveBeenCalledWith(
            ws,
            'src/foo.ts',
            { base: expectedBase },
        );
    });
});

describe('fetchDiffUrl', () => {
    const ws = 'ws1';

    beforeEach(() => {
        mockedRequestForWorkspace.mockReset();
        clearDiffFetchCache();
    });

    it('normalizes standard response with all fields', async () => {
        mockedRequestForWorkspace.mockResolvedValue({
            diff: '--- a/file\n+++ b/file',
            truncated: true,
            totalLines: 8000,
        });
        const result = await fetchDiffUrl(ws, '/some/url');
        // The relative url is routed to the workspace's clone (workspaceId, url).
        expect(mockedRequestForWorkspace).toHaveBeenCalledWith(ws, '/some/url', undefined);
        expect(result).toEqual({
            diff: '--- a/file\n+++ b/file',
            truncated: true,
            totalLines: 8000,
        });
    });

    it('normalizes minimal response without truncation fields', async () => {
        mockedRequestForWorkspace.mockResolvedValue({ diff: 'some diff' });
        expect(await fetchDiffUrl(ws, '/u')).toEqual({ diff: 'some diff', truncated: false, totalLines: 0 });
    });

    it('handles missing diff field', async () => {
        mockedRequestForWorkspace.mockResolvedValue({});
        expect(await fetchDiffUrl(ws, '/u')).toEqual({ diff: '', truncated: false, totalLines: 0 });
    });

    it('propagates request errors', async () => {
        mockedRequestForWorkspace.mockRejectedValue(new Error('API error: 500'));
        await expect(fetchDiffUrl(ws, '/u')).rejects.toThrow('API error: 500');
    });
});

describe('loadSourceFileDiff', () => {
    const ws = 'ws1';
    const fakeSource = (cacheKey = 'src') => ({
        cacheKey,
        fetchFileDiff: vi.fn(async (filePath: string, options?: { full?: boolean; fullContext?: boolean }) => ({
            diff: `body ${filePath} ${options?.fullContext ? 'full' : 'hunks'}`,
            truncated: false,
            totalLines: 0,
        })),
    });

    beforeEach(() => clearDiffFetchCache());

    it('caches by source + file: a second load hits no network', async () => {
        const source = fakeSource();
        const first = await loadSourceFileDiff(source, ws, 'a.ts');
        const second = await loadSourceFileDiff(source, ws, 'a.ts');
        expect(second).toEqual(first);
        expect(source.fetchFileDiff).toHaveBeenCalledTimes(1);
        expect(peekDiffCache(ws, 'src', 'a.ts')).toEqual(first);
    });

    it('does not share cache entries across workspaces, sources, files or flags', async () => {
        const source = fakeSource();
        await loadSourceFileDiff(source, 'ws-a', 'a.ts');
        await loadSourceFileDiff(source, 'ws-b', 'a.ts');
        await loadSourceFileDiff(source, 'ws-a', 'b.ts');
        await loadSourceFileDiff(source, 'ws-a', 'a.ts', { fullContext: true });
        await loadSourceFileDiff(source, 'ws-a', 'a.ts', { full: true });
        const other = fakeSource('other');
        await loadSourceFileDiff(other, 'ws-a', 'a.ts');
        expect(source.fetchFileDiff).toHaveBeenCalledTimes(5);
        expect(other.fetchFileDiff).toHaveBeenCalledTimes(1);
    });

    it('toggle hunks → full context → hunks issues one request per mode', async () => {
        const source = fakeSource();
        await loadSourceFileDiff(source, ws, 'a.ts');
        await loadSourceFileDiff(source, ws, 'a.ts', { fullContext: true });
        await loadSourceFileDiff(source, ws, 'a.ts');
        await loadSourceFileDiff(source, ws, 'a.ts', { fullContext: true });
        expect(source.fetchFileDiff).toHaveBeenCalledTimes(2);
    });

    it('does not cache failed fetches', async () => {
        const source = fakeSource();
        source.fetchFileDiff.mockRejectedValueOnce(new Error('boom'));
        await expect(loadSourceFileDiff(source, ws, 'a.ts')).rejects.toThrow('boom');
        expect(peekDiffCache(ws, 'src', 'a.ts')).toBeUndefined();
        expect((await loadSourceFileDiff(source, ws, 'a.ts')).diff).toBe('body a.ts hunks');
        expect(source.fetchFileDiff).toHaveBeenCalledTimes(2);
    });

    it('evicts the oldest entry past the cache cap', async () => {
        const source = fakeSource();
        await loadSourceFileDiff(source, ws, 'f0');
        for (let i = 1; i <= 100; i++) await loadSourceFileDiff(source, ws, `f${i}`);
        expect(peekDiffCache(ws, 'src', 'f0')).toBeUndefined();
        expect(peekDiffCache(ws, 'src', 'f100')).toBeDefined();
    });

    it('primeDiffCache seeds a hit', async () => {
        const source = fakeSource();
        primeDiffCache(ws, 'src', 'a.ts', { diff: 'seeded', truncated: false, totalLines: 0 });
        expect((await loadSourceFileDiff(source, ws, 'a.ts')).diff).toBe('seeded');
        expect(source.fetchFileDiff).not.toHaveBeenCalled();
    });

    it('forwards cancellation and never caches an abandoned patch', async () => {
        let complete!: (value: { diff: string; truncated: boolean; totalLines: number }) => void;
        const source = fakeSource();
        source.fetchFileDiff.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
        const controller = new AbortController();
        const pending = loadSourceFileDiff(source, ws, 'a.ts', { signal: controller.signal });
        controller.abort(new Error('Review closed'));
        complete({ diff: 'obsolete', truncated: false, totalLines: 0 });
        await expect(pending).rejects.toThrow('Review closed');
        expect(peekDiffCache(ws, 'src', 'a.ts')).toBeUndefined();
        expect(source.fetchFileDiff).toHaveBeenLastCalledWith('a.ts', { signal: controller.signal });
    });
});

describe('createPrDiffSource', () => {
    const ws = 'ws1';
    const repoId = 'repo1';
    const prId = '42';
    const originId = 'gh_owner_repo';

    it('label uses PR title when provided', () => {
        const source = createPrDiffSource(ws, repoId, prId, { originId, title: 'Fix bug' });
        expect(source.label).toBe('PR: Fix bug');
    });

    it('label falls back to PR number', () => {
        const source = createPrDiffSource(ws, repoId, prId, { originId });
        expect(source.label).toBe('PR #42');
    });

    it('reads file diffs and the combined diff over PullRequestService', async () => {
        const getFileDiffForOrigin = vi.fn().mockResolvedValue({ diff: 'file diff', fullContextUnavailable: true });
        const getDiffForOrigin = vi.fn().mockResolvedValue('whole diff');
        mockedGetCocClientForWorkspace.mockReturnValue({ pullRequests: { getFileDiffForOrigin, getDiffForOrigin } } as unknown as ReturnType<typeof getCocClientForWorkspace>);
        const source = createPrDiffSource(ws, repoId, prId, { originId });

        expect(source.supportsFullContext).toBe(true);
        await expect(source.fetchFileDiff('src/foo.ts', { fullContext: true })).resolves.toEqual({
            diff: 'file diff', fullContextUnavailable: true, truncated: false, totalLines: 0,
        });
        expect(getFileDiffForOrigin).toHaveBeenCalledWith(originId, prId, 'src/foo.ts', {
            workspaceId: ws, repoId, fullContext: true, signal: undefined,
        });
        await expect(source.fetchFullDiff!()).resolves.toBe('whole diff');
        expect(getDiffForOrigin).toHaveBeenCalledWith(originId, prId, { workspaceId: ws, repoId, signal: undefined });
        mockedGetCocClientForWorkspace.mockReset();
        mockedGetCocClientForWorkspace.mockImplementation(actualGetClient);
    });

    it('commentContext returns PR-specific refs', () => {
        const source = createPrDiffSource(ws, repoId, prId, { originId });
        const ctx = source.commentContext('src/bar.ts');
        expect(ctx).toEqual({
            repositoryId: 'ws1',
            filePath: 'src/bar.ts',
            oldRef: 'pr-42-base',
            newRef: 'pr-42-head',
        });
    });

    it('chat is null (PR uses separate binding)', () => {
        const source = createPrDiffSource(ws, repoId, prId, { originId });
        expect(source.chat).toBeNull();
    });

    it('supportsTruncation is false', () => {
        const source = createPrDiffSource(ws, repoId, prId, { originId });
        expect(source.supportsTruncation).toBe(false);
    });

    it('cacheKey includes originId and prId', () => {
        const source = createPrDiffSource(ws, repoId, prId, { originId });
        expect(source.cacheKey).toBe('pr:gh_owner_repo:42');
    });

    it('cacheKey includes the PR head SHA when known', () => {
        const source = createPrDiffSource(ws, repoId, prId, { originId, headSha: 'abc123' });
        expect(source.cacheKey).toBe('pr:gh_owner_repo:42:abc123');
    });

    it('files defaults to empty array', () => {
        const source = createPrDiffSource(ws, repoId, prId, { originId });
        expect(source.files).toEqual([]);
    });

    it('files uses provided array', () => {
        const source = createPrDiffSource(ws, repoId, prId, { originId, files: ['a.ts', 'b.ts'] });
        expect(source.files).toEqual(['a.ts', 'b.ts']);
    });

    // Regression: constructing the source resolved a client eagerly, which both
    // tripped PullRequestDetail's "no local SPA client on the remote PR path"
    // guard at render time and froze the client before the clone registry filled in.
    it('does not resolve a client at construction time', () => {
        mockedGetCocClientForWorkspace.mockClear();

        createPrDiffSource(ws, repoId, prId, { originId, headSha: 'abc123', files: ['a.ts'] });

        expect(mockedGetCocClientForWorkspace).not.toHaveBeenCalled();
    });

    it('resolves a client on every read', async () => {
        const getFileDiffForOrigin = vi.fn().mockResolvedValue({ diff: '' });
        const getDiffForOrigin = vi.fn().mockResolvedValue('');
        const source = createPrDiffSource(ws, repoId, prId, { originId });
        mockedGetCocClientForWorkspace.mockClear();
        mockedGetCocClientForWorkspace.mockReturnValue({ pullRequests: { getFileDiffForOrigin, getDiffForOrigin } } as unknown as ReturnType<typeof getCocClientForWorkspace>);

        await source.fetchFileDiff('src/foo.ts');
        await source.fetchFileDiff('src/foo.ts', { fullContext: true });
        await source.fetchFullDiff!();

        expect(mockedGetCocClientForWorkspace).toHaveBeenCalledTimes(3);
        expect(mockedGetCocClientForWorkspace).toHaveBeenCalledWith(ws);
        mockedGetCocClientForWorkspace.mockReset();
        mockedGetCocClientForWorkspace.mockImplementation(actualGetClient);
    });

    it('loads paired content through the origin API with clone-selection arguments', async () => {
        const firstLoader = vi.fn().mockResolvedValue(fileContent);
        const secondLoader = vi.fn().mockResolvedValue(fileContent);
        mockedGetCocClientForWorkspace.mockClear();
        mockedGetCocClientForWorkspace
            .mockReturnValueOnce({ pullRequests: { getFileDiffContentForOrigin: firstLoader } } as unknown as ReturnType<typeof getCocClientForWorkspace>)
            .mockReturnValueOnce({ pullRequests: { getFileDiffContentForOrigin: secondLoader } } as unknown as ReturnType<typeof getCocClientForWorkspace>);
        const source = createPrDiffSource(ws, repoId, prId, { originId, headSha: 'abc123' });

        await expect(source.fetchFileContent?.('src/foo.ts')).resolves.toBe(fileContent);
        await expect(source.fetchFileContent?.('src/bar.ts')).resolves.toBe(fileContent);

        expect(mockedGetCocClientForWorkspace).toHaveBeenCalledTimes(2);
        expect(firstLoader).toHaveBeenCalledWith(
            originId,
            prId,
            'src/foo.ts',
            { workspaceId: ws, repoId },
        );
        expect(secondLoader).toHaveBeenCalledWith(
            originId,
            prId,
            'src/bar.ts',
            { workspaceId: ws, repoId },
        );
        expect(source.cacheKey).toContain('abc123');
    });
});

describe('extractFilePathsFromDiff', () => {
    it('extracts paths from a unified diff', () => {
        const diff = [
            'diff --git a/src/foo.ts b/src/foo.ts',
            '--- a/src/foo.ts',
            '+++ b/src/foo.ts',
            '@@ -1,3 +1,4 @@',
            ' line1',
            '+added',
            'diff --git a/src/bar.ts b/src/bar.ts',
            '--- a/src/bar.ts',
            '+++ b/src/bar.ts',
        ].join('\n');

        expect(extractFilePathsFromDiff(diff)).toEqual(['src/foo.ts', 'src/bar.ts']);
    });

    it('handles renames (extracts new path)', () => {
        const diff = 'diff --git a/old.ts b/new.ts\nrename from old.ts\nrename to new.ts\n';
        expect(extractFilePathsFromDiff(diff)).toEqual(['new.ts']);
    });

    it('returns empty array for empty input', () => {
        expect(extractFilePathsFromDiff('')).toEqual([]);
    });
});

describe('extractFileStatsFromDiff', () => {
    it('computes additions and deletions per file', () => {
        const diff = [
            'diff --git a/src/foo.ts b/src/foo.ts',
            '--- a/src/foo.ts',
            '+++ b/src/foo.ts',
            '@@ -1,3 +1,4 @@',
            ' line1',
            '+added1',
            '+added2',
            'diff --git a/src/bar.ts b/src/bar.ts',
            '--- a/src/bar.ts',
            '+++ b/src/bar.ts',
            '@@ -1,2 +1,2 @@',
            '-old',
            '+new',
        ].join('\n');

        expect(extractFileStatsFromDiff(diff)).toEqual([
            { path: 'src/foo.ts', additions: 2, deletions: 0 },
            { path: 'src/bar.ts', additions: 1, deletions: 1 },
        ]);
    });

    it('does not count --- or +++ header lines', () => {
        const diff = [
            'diff --git a/f.ts b/f.ts',
            '--- a/f.ts',
            '+++ b/f.ts',
            '@@ -1 +1,2 @@',
            ' context',
            '+real addition',
        ].join('\n');

        const stats = extractFileStatsFromDiff(diff);
        expect(stats).toEqual([{ path: 'f.ts', additions: 1, deletions: 0 }]);
    });

    it('returns empty array for empty input', () => {
        expect(extractFileStatsFromDiff('')).toEqual([]);
    });

    it('handles files with no content changes (e.g. mode change)', () => {
        const diff = [
            'diff --git a/script.sh b/script.sh',
            'old mode 100644',
            'new mode 100755',
        ].join('\n');

        expect(extractFileStatsFromDiff(diff)).toEqual([
            { path: 'script.sh', additions: 0, deletions: 0 },
        ]);
    });
});

describe('extractFileDiffFromCombined', () => {
    const combined = [
        'diff --git a/src/foo.ts b/src/foo.ts',
        '--- a/src/foo.ts',
        '+++ b/src/foo.ts',
        '@@ -1,3 +1,4 @@',
        ' line1',
        '+added',
        'diff --git a/src/bar.ts b/src/bar.ts',
        '--- a/src/bar.ts',
        '+++ b/src/bar.ts',
        '@@ -1,2 +1,2 @@',
        '-old',
        '+new',
    ].join('\n');

    it('extracts the diff section for a specific file', () => {
        const result = extractFileDiffFromCombined(combined, 'src/foo.ts');
        expect(result).toContain('diff --git a/src/foo.ts b/src/foo.ts');
        expect(result).toContain('+added');
        expect(result).not.toContain('src/bar.ts');
    });

    it('extracts the last file correctly', () => {
        const result = extractFileDiffFromCombined(combined, 'src/bar.ts');
        expect(result).toContain('diff --git a/src/bar.ts b/src/bar.ts');
        expect(result).toContain('+new');
        expect(result).not.toContain('src/foo.ts');
    });

    it('returns null for a non-existent file', () => {
        expect(extractFileDiffFromCombined(combined, 'src/nope.ts')).toBeNull();
    });

    it('returns null for empty diff', () => {
        expect(extractFileDiffFromCombined('', 'src/foo.ts')).toBeNull();
    });
});


describe('focused review source lifetimes', () => {
    beforeEach(() => { clearDiffFetchCache(); vi.clearAllMocks(); resetCloneRegistryForTests(); });
    afterEach(() => resetCloneRegistryForTests());
    it('includes resolved comparison identity in mutable range URLs and editor keys', async () => {
        const first = createBranchRangeDiffSource('ws1', { revision: 'base:head-one', baseMode: 'upstream' });
        const second = createBranchRangeDiffSource('ws1', { revision: 'base:head-two', baseMode: 'upstream' });
        expect(await urlOf(first, 'a.ts')).not.toBe(await urlOf(second, 'a.ts'));
        expect(first.cacheKey).not.toBe(second.cacheKey);
        expect(await urlOf(first, 'a.ts', true)).toContain('full=true');
        expect(await urlOf(first, 'a.ts')).toContain('base=upstream');
    });
    it('forwards request cancellation to the transport', async () => {
        let complete!: (value: any) => void;
        mockedRequestForWorkspace.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
        const controller = new AbortController();
        const pending = fetchDiffUrl('ws1', '/cancelled', controller.signal);
        controller.abort(new Error('Review closed'));
        complete({ diff: 'obsolete' });
        await expect(pending).rejects.toThrow('Review closed');
        expect(mockedRequestForWorkspace).toHaveBeenLastCalledWith('ws1', '/cancelled', { signal: controller.signal });
    });
    it('keeps an owner endpoint change out of the previous endpoint cache', async () => {
        const owner = 'remote:one:ws1';
        registerCloneBaseUrls([{ workspaceId: 'ws1', cloneKey: owner, baseUrl: 'https://one.example' }]);
        const source = { cacheKey: 'k', fetchFileDiff: vi.fn().mockResolvedValueOnce({ diff: 'first host', truncated: false, totalLines: 0 }) };
        await loadSourceFileDiff(source, owner, 'a.ts');
        registerCloneBaseUrls([{ workspaceId: 'ws1', cloneKey: owner, baseUrl: 'https://replacement.example' }]);
        expect(peekDiffCache(owner, 'k', 'a.ts')).toBeUndefined();
        source.fetchFileDiff.mockResolvedValueOnce({ diff: 'new host', truncated: false, totalLines: 0 });
        expect((await loadSourceFileDiff(source, owner, 'a.ts')).diff).toBe('new host');
    });
    it('pins paired content to the concrete owner while keeping raw workspace payloads', async () => {
        const owner = 'remote:one:ws1';
        registerCloneBaseUrls([{ workspaceId: 'ws1', cloneKey: owner, baseUrl: 'https://one.example' }]);
        const content = vi.fn().mockResolvedValue(fileContent);
        mockedGetCocClientForWorkspace.mockReturnValueOnce({ git: { getCommitFileDiffContent: content } } as any);
        const source = createCommitDiffSource('ws1', 'abc123', { routingTarget: owner });
        await source.fetchFileContent!('src/foo.ts');
        expect(mockedGetCocClientForWorkspace).toHaveBeenLastCalledWith(owner);
        expect(content).toHaveBeenCalledWith('ws1', 'abc123', 'src/foo.ts');
    });
    it('rejects an unresolved concrete owner before sending a local request', async () => {
        await expect(fetchDiffUrl('remote:missing:ws1', '/diff')).rejects.toThrow('owner is unavailable');
        expect(mockedRequestForWorkspace).not.toHaveBeenCalled();
    });

    it('pins PR content to its exact clone, retains origin metadata and invalidates a changed base', async () => {
        const owner = 'remote:one:ws1';
        registerCloneBaseUrls([
            { workspaceId: 'ws1', cloneKey: owner, baseUrl: 'https://one.example' },
            { workspaceId: 'ws1', cloneKey: 'remote:two:ws1', baseUrl: 'https://two.example' },
        ]);
        const client = getCocClientForWorkspace(owner);
        const content = vi.fn().mockResolvedValue(fileContent);
        (client.pullRequests as unknown as Record<string, unknown>).getFileDiffContentForOrigin = content;
        const source = createPrDiffSource('ws1', 'provider-qualified-repo', '42', {
            originId: 'origin-1', routingTarget: owner, baseSha: 'base-one', headSha: 'head',
        });
        await source.fetchFileContent?.('src/foo.ts');
        expect(mockedGetCocClientForWorkspace).toHaveBeenLastCalledWith(owner);
        expect(content).toHaveBeenCalledWith('origin-1', '42', 'src/foo.ts', { workspaceId: 'ws1', repoId: 'provider-qualified-repo' });
        expect(source.fileContextRefs).toEqual({ baseRef: 'base-one', headRef: 'head' });
        expect(source.cacheKey).not.toBe(createPrDiffSource('ws1', 'provider-qualified-repo', '42', {
            originId: 'origin-1', baseSha: 'base-two', headSha: 'head',
        }).cacheKey);
        resetCloneRegistryForTests();
        expect(() => source.fetchFileContent?.('src/foo.ts')).toThrow('owner is unavailable');
        delete (client.pullRequests as unknown as Record<string, unknown>).getFileDiffContentForOrigin;
    });

});

describe('current-code definition support', () => {
    it('is offered by local commit and branch-range sources, never PR sources', () => {
        expect(createCommitDiffSource('ws1', 'abc1234').supportsCurrentCodeDefinitions).toBe(true);
        expect(createBranchRangeDiffSource('ws1').supportsCurrentCodeDefinitions).toBe(true);
        expect(createPrDiffSource('ws1', 'repo-1', '42', { originId: 'origin-1' }).supportsCurrentCodeDefinitions).toBeUndefined();
    });

    it('lets local commit and branch-range heads use the working-copy language server, never PR heads', () => {
        expect(createCommitDiffSource('ws1', 'abc1234').supportsWorkingCopyLanguage).toBe(true);
        expect(createBranchRangeDiffSource('ws1').supportsWorkingCopyLanguage).toBe(true);
        expect(createPrDiffSource('ws1', 'repo-1', '42', { originId: 'origin-1' }).supportsWorkingCopyLanguage).toBeUndefined();
    });

    it('exposes a short revision for the definition back chip', () => {
        expect(createCommitDiffSource('ws1', 'abc1234def5678').shortRef).toBe('abc1234');
        expect(createBranchRangeDiffSource('ws1', { range: { baseRef: 'main', headRef: 'feat', headSha: 'fedcba9876543' } }).shortRef).toBe('fedcba9');
        expect(createBranchRangeDiffSource('ws1').shortRef).toBeUndefined();
    });
});
