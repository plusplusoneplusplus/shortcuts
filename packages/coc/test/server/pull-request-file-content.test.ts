import { execFileSync } from 'child_process';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GitHubRateLimitError, loadNativeGit, NativeAddonLoadError } from '@plusplusoneplusplus/coc-native';
import type { ProviderPullRequest } from '@plusplusoneplusplus/coc-native';
import {
    clearPullRequestFileContentCache,
    loadPullRequestFileContent,
    PullRequestFileContentError,
    type PullRequestFileReader,
} from '../../src/server/git/pull-request-file-content';

const BASE_SHA = '1111111111111111111111111111111111111111';
const HEAD_SHA = '2222222222222222222222222222222222222222';

const tempDirs: string[] = [];

function tempRepo(): string {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'coc-pr-content-'));
    tempDirs.push(dir);
    execFileSync('git', ['init', '-q'], { cwd: dir });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
    return dir;
}

function writeRepoFile(repo: string, filePath: string, content: string): void {
    const absolutePath = path.join(repo, filePath);
    mkdirSync(path.dirname(absolutePath), { recursive: true });
    writeFileSync(absolutePath, content);
}

function commit(repo: string, message: string): string {
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['commit', '-qm', message], { cwd: repo });
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
}

function pullRequest(baseSha = BASE_SHA, headSha = HEAD_SHA): ProviderPullRequest {
    return { baseSha, headSha } as ProviderPullRequest;
}

function diffFor(filePath: string, options?: { status?: 'added' | 'deleted'; oldPath?: string }): string {
    const oldPath = options?.oldPath ?? filePath;
    const header = [
        `diff --git a/${oldPath} b/${filePath}`,
        ...(options?.oldPath ? [`similarity index 100%`, `rename from ${oldPath}`, `rename to ${filePath}`] : []),
        ...(options?.status === 'added' ? ['new file mode 100644', '--- /dev/null', `+++ b/${filePath}`] : []),
        ...(options?.status === 'deleted' ? ['deleted file mode 100644', `--- a/${filePath}`, '+++ /dev/null'] : []),
        ...(!options?.status && !options?.oldPath ? [`--- a/${filePath}`, `+++ b/${filePath}`, '@@ -1 +1 @@', '-old', '+new'] : []),
    ];
    return header.join('\n');
}

function request(
    repoRoot: string,
    overrides: Partial<Parameters<typeof loadPullRequestFileContent>[0]> = {},
): Parameters<typeof loadPullRequestFileContent>[0] {
    return {
        repoRoot,
        originId: 'origin-a',
        prId: '42',
        filePath: 'src/file.ts',
        pullRequest: pullRequest(),
        getProviderDiff: async () => diffFor('src/file.ts'),
        ...overrides,
    };
}

beforeEach(() => clearPullRequestFileContentCache());

afterEach(() => {
    vi.restoreAllMocks();
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('pull request file content', () => {
    it('reads both sides from local git objects without calling the provider', async () => {
        const repo = tempRepo();
        writeRepoFile(repo, 'src/file.ts', 'before\r\n');
        const baseSha = commit(repo, 'base');
        writeRepoFile(repo, 'src/file.ts', 'after\r\n');
        const headSha = commit(repo, 'head');
        const getProviderDiff = vi.fn(async () => '');
        const readFile = vi.fn<PullRequestFileReader>();

        const result = await loadPullRequestFileContent(request(repo, {
            pullRequest: pullRequest(baseSha, headSha),
            getProviderDiff,
            readFile,
        }));

        expect(result.base).toEqual({ content: 'before\r\n', ref: baseSha, exists: true });
        expect(result.head).toEqual({ content: 'after\r\n', ref: headSha, exists: true });
        expect(getProviderDiff).not.toHaveBeenCalled();
        expect(readFile).not.toHaveBeenCalled();
    });

    it('falls back to the provider file API for missing local objects', async () => {
        const repo = tempRepo();
        const readFile = vi.fn<PullRequestFileReader>(async (_file, sha) => Buffer.from(sha === BASE_SHA ? 'base\r\n' : 'head\r\n'));

        const result = await loadPullRequestFileContent(request(repo, { readFile }));

        expect(result.base.content).toBe('base\r\n');
        expect(result.head.content).toBe('head\r\n');
        expect(readFile.mock.calls).toEqual([['src/file.ts', BASE_SHA], ['src/file.ts', HEAD_SHA]]);
    });

    it('reports provider-not-supported when the provider cannot read files', async () => {
        const repo = tempRepo();
        await expect(loadPullRequestFileContent(request(repo))).rejects.toMatchObject({ code: 'provider-not-supported' });
    });

    it('returns a typed failure when local and provider reads fail', async () => {
        const repo = tempRepo();
        const readFile = vi.fn<PullRequestFileReader>(async () => {
            throw new Error('provider unavailable');
        });

        await expect(loadPullRequestFileContent(request(repo, { readFile }))).rejects.toMatchObject({
            name: 'PullRequestFileContentError',
            code: 'content-unavailable',
        } satisfies Partial<PullRequestFileContentError>);
    });

    it.each(['diff', 'file'])('preserves rate-limit errors from provider %s reads', async source => {
        const repo = tempRepo();
        const limited = new GitHubRateLimitError(1_893_456_000_000);
        const fail = async () => { throw limited; };
        await expect(loadPullRequestFileContent(request(repo, {
            ...(source === 'diff' ? { getProviderDiff: fail } : { readFile: fail }),
        }))).rejects.toBe(limited);
    });

    it('uses the original path for the base side of a renamed file', async () => {
        const repo = tempRepo();
        const paths: string[] = [];
        const readFile = vi.fn<PullRequestFileReader>(async filePath => {
            paths.push(filePath);
            return Buffer.from('same\n');
        });

        const result = await loadPullRequestFileContent(request(repo, {
            filePath: 'src/new.ts',
            getProviderDiff: async () => diffFor('src/new.ts', { oldPath: 'src/old.ts' }),
            readFile,
        }));

        expect(result.base.content).toBe('same\n');
        expect(result.head.content).toBe('same\n');
        expect(paths).toEqual(['src/old.ts', 'src/new.ts']);
    });

    it('decodes quoted rename paths before fetching either snapshot', async () => {
        const repo = tempRepo();
        const readFile = vi.fn<PullRequestFileReader>(async () => Buffer.from('same\n'));
        const result = await loadPullRequestFileContent(request(repo, {
            filePath: 'src/new café.ts',
            getProviderDiff: async () => [
                'diff --git "a/src/old caf\\303\\251.ts" "b/src/new caf\\303\\251.ts"',
                'similarity index 100%',
                'rename from "src/old caf\\303\\251.ts"',
                'rename to "src/new caf\\303\\251.ts"',
                '',
            ].join('\n'),
            readFile,
        }));
        expect(result.base).toEqual({ content: 'same\n', ref: BASE_SHA, exists: true });
        expect(result.head).toEqual({ content: 'same\n', ref: HEAD_SHA, exists: true });
        expect(readFile.mock.calls.map(call => call[0])).toEqual(['src/old café.ts', 'src/new café.ts']);
    });

    it.each(['added', 'deleted'] as const)('recognizes an empty %s file without fetching its absent side', async status => {
        const repo = tempRepo();
        const readFile = vi.fn<PullRequestFileReader>(async () => Buffer.alloc(0));
        const result = await loadPullRequestFileContent(request(repo, {
            getProviderDiff: async () => `diff --git a/src/file.ts b/src/file.ts\n${status === 'added' ? 'new' : 'deleted'} file mode 100644\n`,
            readFile,
        }));
        expect(result.base.exists).toBe(status === 'deleted');
        expect(result.head.exists).toBe(status === 'added');
        expect(result.base.content).toBe('');
        expect(result.head.content).toBe('');
        expect(result.binary).toBe(false);
        expect(readFile).toHaveBeenCalledTimes(1);
        expect(readFile.mock.calls[0][1]).toBe(status === 'added' ? HEAD_SHA : BASE_SHA);
    });

    it('loads both text snapshots for a mode-only change', async () => {
        const repo = tempRepo();
        const readFile = vi.fn<PullRequestFileReader>(async () => Buffer.from('text\n'));
        const result = await loadPullRequestFileContent(request(repo, {
            getProviderDiff: async () => 'diff --git a/src/file.ts b/src/file.ts\nold mode 100644\nnew mode 100755\n',
            readFile,
        }));
        expect(result.binary).toBe(false);
        expect(result.base.content).toBe('text\n');
        expect(result.head.content).toBe('text\n');
        expect(readFile).toHaveBeenCalledTimes(2);
    });

    it('propagates unavailable native patch processing before fetching content', async () => {
        const repo = tempRepo();
        const readFile = vi.fn<PullRequestFileReader>();
        const error = new NativeAddonLoadError('Missing patch capability; npm run build:native -w packages/coc-native');
        // Patch parsing runs in the addon's git services (`parseFullDiffAsync`).
        vi.spyOn(loadNativeGit() as unknown as { forgeGitServices: () => Promise<string> }, 'forgeGitServices')
            .mockRejectedValueOnce(error);
        await expect(loadPullRequestFileContent(request(repo, { readFile }))).rejects.toBe(error);
        expect(readFile).not.toHaveBeenCalled();
    });

    it('returns empty content for binary provider files', async () => {
        const repo = tempRepo();
        const readFile = vi.fn<PullRequestFileReader>(async () => Buffer.from([0, 1, 2, 3]));

        const result = await loadPullRequestFileContent(request(repo, { readFile }));

        expect(result.binary).toBe(true);
        expect(result.tooLarge).toBe(false);
        expect(result.base.content).toBe('');
        expect(result.head.content).toBe('');
    });

    it('returns empty content for provider files over the 10MB guard', async () => {
        const repo = tempRepo();
        const bytes = Buffer.alloc(10 * 1024 * 1024 + 1, 65);
        const readFile = vi.fn<PullRequestFileReader>(async () => bytes);

        const result = await loadPullRequestFileContent(request(repo, { readFile }));

        expect(result.tooLarge).toBe(true);
        expect(result.binary).toBe(false);
        expect(result.base.content).toBe('');
        expect(result.head.content).toBe('');
    });

    it('handles added and deleted files without fetching the absent side', async () => {
        const repo = tempRepo();
        const addedReader = vi.fn<PullRequestFileReader>(async () => Buffer.from('added\n'));
        const added = await loadPullRequestFileContent(request(repo, {
            filePath: 'added.ts',
            getProviderDiff: async () => diffFor('added.ts', { status: 'added' }),
            readFile: addedReader,
        }));
        expect(added.base.exists).toBe(false);
        expect(added.head.content).toBe('added\n');
        expect(addedReader).toHaveBeenCalledTimes(1);

        const deletedReader = vi.fn<PullRequestFileReader>(async () => Buffer.from('deleted\n'));
        const deleted = await loadPullRequestFileContent(request(repo, {
            filePath: 'deleted.ts',
            getProviderDiff: async () => diffFor('deleted.ts', { status: 'deleted' }),
            readFile: deletedReader,
        }));
        expect(deleted.base.content).toBe('deleted\n');
        expect(deleted.head.exists).toBe(false);
        expect(deletedReader).toHaveBeenCalledTimes(1);
    });

    it('keys the cache by origin, PR id, head SHA, and path', async () => {
        const repo = tempRepo();
        const readFile = vi.fn<PullRequestFileReader>(async () => Buffer.from('text\n'));
        const base = request(repo, { readFile });

        await loadPullRequestFileContent(base);
        await loadPullRequestFileContent(base);
        expect(readFile).toHaveBeenCalledTimes(2);

        await loadPullRequestFileContent({ ...base, originId: 'origin-b' });
        await loadPullRequestFileContent({ ...base, prId: '43' });
        await loadPullRequestFileContent({ ...base, pullRequest: pullRequest(BASE_SHA, '3333333333333333333333333333333333333333') });
        await loadPullRequestFileContent({ ...base, filePath: 'src/other.ts', getProviderDiff: async () => diffFor('src/other.ts') });
        expect(readFile).toHaveBeenCalledTimes(10);
    });
});
