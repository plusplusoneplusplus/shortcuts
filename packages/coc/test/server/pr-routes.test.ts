/**
 * Tests for pr-routes — HTTP handler unit tests using in-process HTTP.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as http from 'http';
import { Socket } from 'node:net';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { createRouter } from '../../src/server/shared/router';
import { Code } from '@connectrpc/connect';
import { toConnectError } from '../../src/server/rpc/pull-request-service';
import { registerPrRoutes, type PullRequestActions, clearPrListCache, clearPrDetailCache, clearPrThreadsCache, clearPrCommitsCache, clearPrReviewersCache, clearPrChecksCache, warmPullRequestWorkspaceCache, dedupePrFetch, fetchOriginPullRequestChecksHeadless } from '../../src/server/repos/pr-routes';
import { legacyPullRequestCoworkerRosterPaths } from '../../src/server/repos/pr-coworker-roster-store';
import type { Route } from '../../src/server/types';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { resolveCanonicalOriginId } from '@plusplusoneplusplus/coc-shared';
import { type IPullRequestsService } from '@plusplusoneplusplus/coc-git-providers';
import type { CommentThread } from '@plusplusoneplusplus/forge';
import type { ProviderPullRequest, Reviewer } from '@plusplusoneplusplus/coc-git-providers';
import type { ProviderPullRequestCheck, ProviderPullRequestCommit } from '@plusplusoneplusplus/coc-git-providers';
import { safeRm } from '../helpers/safe-rm';
import { clearPullRequestFileContentCache } from '../../src/server/git/pull-request-file-content';

vi.mock('@plusplusoneplusplus/coc-native', async importOriginal => {
    const actual = await importOriginal<typeof import('@plusplusoneplusplus/coc-native')>();
    return { ...actual, loadNativeGit: vi.fn(actual.loadNativeGit) };
});
import { AuthError, loadNativeGit, NativeAddonLoadError } from '@plusplusoneplusplus/coc-native';

// ── Mock ProviderFactory and RepoTreeService ─────────────────────────────────

vi.mock('@plusplusoneplusplus/coc-git-providers', async function (importOriginal) { return ({
    ...(await importOriginal<typeof import('@plusplusoneplusplus/coc-git-providers')>()),
    ProviderFactory: {
        detectProviderType: vi.fn().mockReturnValue('github'),
        parseGitHubRemote: vi.fn().mockReturnValue({ owner: 'org', repo: 'repo' }),
        parseAdoRemote: vi.fn(),
        createPullRequestsService: vi.fn(),
    },
}); });

vi.mock('../../src/server/repos/tree-service', function () { return ({
    RepoTreeService: vi.fn().mockImplementation(function () { return ({
        resolveRepo: vi.fn(),
    }); }),
}); });

vi.mock('../../src/server/providers/providers-config', function () { return ({
    readProvidersConfig: vi.fn().mockResolvedValue({ providers: {} }),
}); });

import { ProviderFactory } from '@plusplusoneplusplus/coc-git-providers';
import { RepoTreeService } from '../../src/server/repos/tree-service';

// ── Test fixtures ─────────────────────────────────────────────────────────────

const REPO_ID = 'repo-abc123';
const REMOTE_URL = 'https://github.com/org/repo.git';
const ORIGIN_ID = 'gh_org_repo';

const mockRepoInfo = {
    id: REPO_ID,
    name: 'repo',
    localPath: path.join(os.tmpdir(), 'pr-route-placeholder'),
    headSha: 'abc1234',
    clonedAt: new Date().toISOString(),
    remoteUrl: REMOTE_URL,
};

function makeMockRepoInfo(repoId: string, remoteUrl = REMOTE_URL): typeof mockRepoInfo {
    return {
        ...mockRepoInfo,
        id: repoId,
        name: repoId,
        remoteUrl,
    };
}

const mockPr: ProviderPullRequest = {
    id: 42,
    number: 42,
    title: 'Add feature X',
    description: 'This adds feature X',
    author: { id: 'user1', displayName: 'Alice', email: 'alice@example.com' },
    sourceBranch: 'feature/x',
    targetBranch: 'main',
    status: 'open',
    isDraft: false,
    createdAt: new Date('2024-01-01'),
    updatedAt: new Date('2024-01-02'),
    url: 'https://github.com/org/repo/pull/42',
    repositoryId: REPO_ID,
    reviewers: [],
    labels: [],
};

const mockThread: CommentThread = {
    id: 1,
    comments: [],
    status: 'active',
    createdAt: new Date('2024-01-01'),
};

const mockReviewer: Reviewer = {
    identity: { id: 'user2', displayName: 'Bob' },
    vote: 'approved',
    isRequired: false,
};

const mockCommit: ProviderPullRequestCommit = {
    id: 'abc1234deadbeef0000000000000000000000000',
    shortId: 'abc1234',
    message: 'feat: stream JSONL parser\n\nMore details',
    subject: 'feat: stream JSONL parser',
    author: { id: 'user1', displayName: 'Alice', email: 'alice@example.com' },
    authoredAt: new Date('2024-01-04T12:34:56Z'),
    url: 'https://github.com/org/repo/commit/abc1234',
};

const mockCheck: ProviderPullRequestCheck = {
    id: 'check-1',
    name: 'build',
    status: 'success',
    source: 'check',
    description: 'All targets built.',
    detailsUrl: 'https://github.com/org/repo/runs/1',
    startedAt: new Date('2024-01-04T12:00:00Z'),
    completedAt: new Date('2024-01-04T12:03:18Z'),
    durationMs: 198000,
};

// ── Server helpers ────────────────────────────────────────────────────────────

let tmpDir: string;
let dataDir: string;
let server: http.Server;
let baseUrl: string;
let mockSvc: Partial<IPullRequestsService>;
let mockResolveRepo: ReturnType<typeof vi.fn>;
const execFileAsync = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<string> {
    const { stdout } = await execFileAsync('git', args, { cwd, encoding: 'utf-8' });
    return stdout.trim();
}

async function writeAndCommitFile(repoPath: string, filePath: string, content: string, message: string): Promise<string> {
    const fullPath = path.join(repoPath, filePath);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, content, 'utf-8');
    await git(repoPath, ['add', filePath]);
    await git(repoPath, ['commit', '-m', message]);
    return git(repoPath, ['rev-parse', 'HEAD']);
}

async function initGitRepo(repoPath: string): Promise<void> {
    await git(repoPath, ['init', '-b', 'main']);
    await git(repoPath, ['config', 'core.autocrlf', 'false']);
    await git(repoPath, ['config', 'user.email', 'test@example.com']);
    await git(repoPath, ['config', 'user.name', 'Test User']);
}

let prActions: PullRequestActions;

const HTTP_STATUS: Partial<Record<Code, number>> = {
    [Code.InvalidArgument]: 400, [Code.Unauthenticated]: 401, [Code.NotFound]: 404, [Code.Unimplemented]: 501,
};

/**
 * Reads a pull request subresource the way PullRequestService does (through the
 * actions the routes return and its Connect error mapping), answered as a
 * status plus a JSON body so the cache and error cases read like the old routes.
 */
async function readSub(sub: 'threads' | 'reviewers' | 'commits' | 'checks', repoId: string, force = false) {
    try {
        const body = sub === 'threads' ? await prActions.threads(repoId, '42')
            : sub === 'reviewers' ? await prActions.reviewers(repoId, '42', force)
                : sub === 'commits' ? await prActions.commits(repoId, '42')
                    : await prActions.checks(repoId, '42', force);
        return { status: 200, json: async () => body as unknown };
    } catch (error) {
        const err = toConnectError(error);
        return { status: HTTP_STATUS[err.code] ?? 500, json: async () => ({ error: err.rawMessage }) as unknown };
    }
}

function makeServer(
    dir: string,
    autoClassification?: Parameters<typeof registerPrRoutes>[5],
    aiService?: Parameters<typeof registerPrRoutes>[4],
): http.Server {
    const routes: Route[] = [];
    prActions = registerPrRoutes(routes, dir, undefined, processStore, aiService, autoClassification);
    const handler = createRouter({ routes, spaHtml: '' });
    return http.createServer(handler);
}

async function startServer(): Promise<void> {
    return new Promise((resolve, reject) => {
        server.on('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const addr = server.address() as { port: number };
            baseUrl = `http://127.0.0.1:${addr.port}`;
            resolve();
        });
    });
}

async function stopServer(): Promise<void> {
    return new Promise(resolve => server.close(() => resolve()));
}

async function restartServer(
    autoClassification?: Parameters<typeof registerPrRoutes>[5],
    aiService?: Parameters<typeof registerPrRoutes>[4],
): Promise<void> {
    await stopServer();
    server = makeServer(dataDir, autoClassification, aiService);
    await startServer();
}

function originPullRequestsUrl(pathAndQuery = '', repoId = REPO_ID, originId = ORIGIN_ID): string {
    const separatorIndex = pathAndQuery.indexOf('?');
    const pathPart = separatorIndex === -1 ? pathAndQuery : pathAndQuery.slice(0, separatorIndex);
    const queryPart = separatorIndex === -1 ? '' : pathAndQuery.slice(separatorIndex + 1);
    const params = new URLSearchParams(queryPart);
    if (!params.has('workspaceId')) params.set('workspaceId', repoId);
    if (!params.has('repoId')) params.set('repoId', repoId);
    const query = params.toString();
    return `${baseUrl}/api/origins/${originId}/pull-requests${pathPart}${query ? `?${query}` : ''}`;
}

function makeAutoClassificationBridge(options?: { throwOnEnqueue?: boolean }) {
    let nextId = 1;
    const tasks = new Map<string, any>();
    const queue = {
        enqueue: vi.fn((task: any) => {
            if (options?.throwOnEnqueue) {
                throw new Error('classification queue down');
            }
            const id = `auto-task-${nextId++}`;
            tasks.set(id, { ...task, id, status: 'queued' });
            return id;
        }),
    };
    const bridge = {
        getOrCreateBridge: vi.fn(),
        getRepoIdForPath: vi.fn(() => REPO_ID),
        getTask: vi.fn((id: string) => tasks.get(id)),
        registry: {
            getQueueForRepo: vi.fn(() => queue),
        },
    } as any;
    return { bridge, queue };
}

let processStore: SqliteProcessStore;

/**
 * Seed the Team roster for a workspace/repo the way a pre-SQLite install held
 * it: as a legacy file, which the server imports on first access.
 */
function seedLegacyRoster(
    dir: string,
    workspaceId: string,
    repoId: string,
    entry: { id: string; displayName: string; login?: string; email?: string; avatarUrl?: string },
): void {
    const { dir: rosterDir, filePath } = legacyPullRequestCoworkerRosterPaths(dir, workspaceId, repoId);
    const entries = fs.existsSync(filePath) ? JSON.parse(fs.readFileSync(filePath, 'utf-8')).entries : [];
    entries.push({ ...entry, addedAt: new Date(Date.UTC(2026, 0, 1, 0, entries.length)).toISOString() });
    fs.mkdirSync(rosterDir, { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify({ entries }), 'utf-8');
}

beforeEach(async () => {
    processStore = new SqliteProcessStore({ dbPath: ':memory:' });
    clearPrListCache();
    clearPrDetailCache();
    clearPrThreadsCache();
    clearPrCommitsCache();
    clearPrReviewersCache();
    clearPrChecksCache();
    clearPullRequestFileContentCache();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-routes-test-'));
    dataDir = path.join(tmpDir, 'data');
    fs.mkdirSync(dataDir, { recursive: true });

    // Default mocks: repo found, service available
    mockSvc = {
        listPullRequests: vi.fn().mockResolvedValue([mockPr]),
        getPullRequest: vi.fn().mockResolvedValue(mockPr),
        getThreads: vi.fn().mockResolvedValue([mockThread]),
        getReviewers: vi.fn().mockResolvedValue([mockReviewer]),
        getCommits: vi.fn().mockResolvedValue([mockCommit]),
        getDiff: vi.fn().mockResolvedValue('diff --git a/foo.ts b/foo.ts\n'),
        getCommits: vi.fn().mockResolvedValue([mockCommit]),
        getChecks: vi.fn().mockResolvedValue([mockCheck]),
    };

    (RepoTreeService as ReturnType<typeof vi.fn>).mockImplementation(function () { return ({
        resolveRepo: mockResolveRepo = vi.fn().mockResolvedValue(mockRepoInfo),
    }); });
    (ProviderFactory.createPullRequestsService as ReturnType<typeof vi.fn>).mockResolvedValue(mockSvc);

    server = makeServer(dataDir);
    await startServer();
});

afterEach(async () => {
    vi.clearAllMocks();
    await stopServer();
    processStore.close();
    await safeRm(tmpDir);
});

// ── GET /api/origins/:originId/pull-requests ─────────────────────────────────────────

describe('authoritative PR repair snapshots', () => {
    const options = () => ({ dataDir, workspaceId: REPO_ID, originId: ORIGIN_ID, prId: '42' });
    const pr = () => ({ ...mockPr, headSha: 'head', baseSha: 'base', mergeability: { state: 'conflicting' as const } });

    it('polls mergeability even with green checks and pins them to the provider head', async () => {
        mockSvc.getPullRequest.mockResolvedValue(pr());
        mockSvc.getChecks.mockResolvedValue([{ ...mockCheck, status: 'success' }]);
        const snapshot = await fetchOriginPullRequestChecksHeadless(options());
        expect(snapshot).toMatchObject({ headSha: 'head', baseSha: 'base', checksHeadSha: 'head',
            mergeability: { state: 'conflicting' }, prKey: '["github","github.com","org/repo",42]' });
        expect(mockSvc.getChecks).toHaveBeenCalledWith(REPO_ID, '42', 'head');
        expect(mockSvc.getPullRequest).toHaveBeenCalledWith(REPO_ID, '42', { freshRefs: true });
    });

    it.each(['headSha', 'baseSha'] as const)('discards stale green checks when %s changes during provider reads', async field => {
        mockSvc.getPullRequest.mockResolvedValueOnce(pr()).mockResolvedValueOnce({ ...pr(), [field]: 'new' });
        const snapshot = await fetchOriginPullRequestChecksHeadless(options());
        expect(snapshot).toMatchObject({ checks: [], mergeability: { state: 'unknown' }, [field]: 'new' });
        expect(snapshot.checksHeadSha).toBeUndefined();
    });

    it.each(['merged', 'closed'] as const)('stops reading checks when the PR is %s', async status => {
        mockSvc.getPullRequest.mockResolvedValue({ ...pr(), status });
        expect(await fetchOriginPullRequestChecksHeadless(options())).toMatchObject({ prStatus: status, checks: [] });
        expect(mockSvc.getChecks).not.toHaveBeenCalled();
    });

    it('propagates provider permission blockers without interpreting them as conflicts', async () => {
        mockSvc.getPullRequest.mockRejectedValue(new Error('Permission denied'));
        await expect(fetchOriginPullRequestChecksHeadless(options())).rejects.toThrow('Permission denied');
    });

    it('reads a caller-resolved sandbox repo without looking up a registered workspace', async () => {
        const repo = { ...makeMockRepoInfo('sandbox-sb1'), localPath: path.join(tmpDir, 'sb1', 'repo') };
        mockSvc.getPullRequest.mockResolvedValue(pr());
        expect(await fetchOriginPullRequestChecksHeadless({ ...options(), workspaceId: 'sandbox-sb1', repo }))
            .toMatchObject({ prNumber: 42, headSha: 'head' });
        expect(mockResolveRepo).not.toHaveBeenCalled();
        expect(ProviderFactory.createPullRequestsService).toHaveBeenCalledWith(REMOTE_URL, expect.anything(), expect.anything());
        expect(mockSvc.getPullRequest).toHaveBeenCalledWith('sandbox-sb1', '42', { freshRefs: true });
    });

    it('rejects a caller-resolved repo whose remote is another origin', async () => {
        const repo = makeMockRepoInfo('sandbox-sb1', 'https://github.com/other/repo.git');
        await expect(fetchOriginPullRequestChecksHeadless({ ...options(), workspaceId: 'sandbox-sb1', repo }))
            .rejects.toThrow(/not gh_org_repo/);
        expect(mockSvc.getPullRequest).not.toHaveBeenCalled();
    });
});

describe('production PR Rust scope wiring', () => {
    it.each([
        ['', '42'],
        ['/42/diff', '42'],
        ['/42/diff/files/foo.ts', '42'],
        ['/42/diff/files/foo.ts?fullContext=true', '42'],
    ])('scopes %s by selected workspace, not origin or transport alias', async (route, sourceId) => {
        const open = vi.spyOn(loadNativeGit(), 'openRemoteGitPatchStore');
        try {
            const separator = route.includes('?') ? '&' : '?';
            const res = await fetch(originPullRequestsUrl(`${route}${separator}workspaceId=selected-workspace`));
            expect(res.status).toBe(200);
            expect(open).toHaveBeenCalledWith('selected-workspace', mockRepoInfo.localPath, {
                provider: 'github', host: 'github.com', repository: 'github:org/repo', sourceId,
            }, undefined);
            expect(() => open.mock.results[0].value.beginTransport()).toThrow(/closed/i);
            expect(mockSvc.getDiff).toHaveBeenCalledWith(REPO_ID, route === '' ? 42 : '42');
        } finally {
            open.mockRestore();
        }
    });

    it('combined patches surface native errors before authenticated diff transport', async () => {
        vi.mocked(loadNativeGit).mockImplementationOnce(() => {
            throw new NativeAddonLoadError('Rebuild with npm run build:native -w packages/coc-native');
        });
        const res = await fetch(originPullRequestsUrl('/42/diff'));
        expect(res.status).toBe(500);
        expect(await res.text()).toContain('npm run build:native');
        expect(mockSvc.getDiff).not.toHaveBeenCalled();
    });
});

describe('PR patch HTTP abandonment', () => {
    it.each([
        ['/42/diff', 'aborted'], ['/42/diff', 'destroyed'],
        ['/42/diff/files/foo.ts', 'aborted'], ['/42/diff/files/foo.ts', 'destroyed'],
    ])('does not resolve a workspace for an already %s %s connection', async (endpoint, state) => {
        const routes: Route[] = [];
        registerPrRoutes(routes, dataDir);
        const req = new http.IncomingMessage(new Socket());
        req.url = originPullRequestsUrl(endpoint);
        const res = new http.ServerResponse(req);
        const write = vi.spyOn(res, 'end');
        if (state === 'aborted') req.aborted = true;
        else res.destroy();
        const pathname = new URL(req.url).pathname;
        const route = routes.find(candidate => candidate.pattern instanceof RegExp && candidate.pattern.test(pathname))!;
        await route.handler(req, res, pathname.match(route.pattern)!);
        expect(mockResolveRepo).not.toHaveBeenCalled();
        expect(mockSvc.getDiff).not.toHaveBeenCalled();
        expect(write).not.toHaveBeenCalled();
        expect(req.listenerCount('aborted')).toBe(0);
        expect(res.listenerCount('close')).toBe(0);
    });

    it.each([
        ['/42/diff', false],
        ['/42/diff', true],
        ['/42/diff/files/foo.ts', false],
        ['/42/diff/files/foo.ts', true],
        ['/42/diff/files/foo.ts?fullContext=true', false],
        ['/42/diff/files/foo.ts?fullContext=true', true],
    ])('cancels %s before delayed transport settles (failure=%s)', async (endpoint, failure) => {
        let release!: () => void;
        let started!: () => void;
        const pending = new Promise<void>(resolve => { release = resolve; });
        const fetching = new Promise<void>(resolve => { started = resolve; });
        (mockSvc.getDiff as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
            started();
            await pending;
            if (failure) throw new Error('late provider failure');
            return 'diff --git a/foo.ts b/foo.ts\n';
        });
        const addon = loadNativeGit();
        const original = addon.openRemoteGitPatchStore.bind(addon);
        const tickets: Array<{
            process: ReturnType<typeof vi.spyOn>;
            cancel: ReturnType<typeof vi.spyOn>;
            dispose: ReturnType<typeof vi.spyOn>;
        }> = [];
        const open = vi.spyOn(addon, 'openRemoteGitPatchStore').mockImplementation((...args) => {
            const scope = original(...args);
            const begin = scope.beginTransport.bind(scope);
            const dispose = vi.spyOn(scope, 'dispose');
            vi.spyOn(scope, 'beginTransport').mockImplementation(() => {
                const ticket = begin();
                tickets.push({ process: vi.spyOn(ticket, 'process'), cancel: vi.spyOn(ticket, 'cancel'), dispose });
                return ticket;
            });
            return scope;
        });
        let request!: http.IncomingMessage;
        let response!: http.ServerResponse;
        let write!: ReturnType<typeof vi.spyOn>;
        server.once('request', (req, res) => {
            request = req;
            response = res;
            write = vi.spyOn(res, 'end');
        });
        const client = http.get(originPullRequestsUrl(endpoint));
        client.on('error', () => undefined);
        try {
            await fetching;
            // Normal completion of a GET body must not cancel its patch.
            request.emit('close');
            expect(tickets[0].cancel).not.toHaveBeenCalled();
            client.destroy();
            await vi.waitFor(() => expect(tickets[0].cancel).toHaveBeenCalledTimes(1));
            const live = await fetch(originPullRequestsUrl('/42/diff/files/foo.ts'));
            expect(live.status).toBe(200);
            expect((await live.json()).diff).toContain('diff --git');
            release();
            await vi.waitFor(() => expect(request.listenerCount('aborted')).toBe(0));
            expect(response.listenerCount('close')).toBe(0);
            expect(write).not.toHaveBeenCalled();
            expect(tickets[0].process).not.toHaveBeenCalled();
            expect(tickets[0].dispose).toHaveBeenCalledTimes(1);
            expect(tickets[1].process).toHaveBeenCalledTimes(1);
            expect(tickets[1].dispose).toHaveBeenCalledTimes(1);
        } finally {
            release();
            client.destroy();
            open.mockRestore();
        }
    });

    it('does not cache delayed PR detail or start fallback after abandonment', async () => {
        let release!: (pr: ProviderPullRequest) => void;
        let started!: () => void;
        const pending = new Promise<ProviderPullRequest>(resolve => { release = resolve; });
        const fetching = new Promise<void>(resolve => { started = resolve; });
        (mockSvc.getPullRequest as ReturnType<typeof vi.fn>).mockImplementationOnce(() => {
            started();
            return pending;
        });
        let request!: http.IncomingMessage;
        let response!: http.ServerResponse;
        let write!: ReturnType<typeof vi.spyOn>;
        server.once('request', (req, res) => {
            request = req;
            response = res;
            write = vi.spyOn(res, 'end');
        });
        const client = http.get(originPullRequestsUrl('/42/diff/files/foo.ts?fullContext=true'));
        client.on('error', () => undefined);
        try {
            await fetching;
            client.destroy();
            await new Promise<void>(resolve => response.once('close', resolve));
            release({ ...mockPr, title: 'abandoned detail' });
            await vi.waitFor(() => expect(request.listenerCount('aborted')).toBe(0));
            expect(response.listenerCount('close')).toBe(0);
            expect(write).not.toHaveBeenCalled();
            expect(mockSvc.getDiff).not.toHaveBeenCalled();
            const detail = await fetch(originPullRequestsUrl('/42'));
            expect((await detail.json()).title).toBe(mockPr.title);
            expect(mockSvc.getPullRequest).toHaveBeenCalledTimes(2);
        } finally {
            release(mockPr);
            client.destroy();
        }
    });
});

describe('GET /api/origins/:originId/pull-requests', () => {
    it('returns pullRequests array on success', async () => {
        const res = await fetch(originPullRequestsUrl(``, REPO_ID));
        expect(res.status).toBe(200);
        const body = await res.json() as { pullRequests: unknown[]; total: number; fetchedAt?: number };
        expect(Array.isArray(body.pullRequests)).toBe(true);
        expect(body.pullRequests).toHaveLength(1);
        expect(body.total).toBe(1);
        expect(body.fetchedAt).toEqual(expect.any(Number));
    });

    it('enriches list rows with real diff stats from the provider diff', async () => {
        const diff = [
            'diff --git a/src/foo.ts b/src/foo.ts',
            '--- a/src/foo.ts',
            '+++ b/src/foo.ts',
            '@@ -1,2 +1,3 @@',
            ' keep',
            '+added',
            '+another',
            'diff --git a/src/bar.ts b/src/bar.ts',
            '--- a/src/bar.ts',
            '+++ b/src/bar.ts',
            '@@ -1 +1 @@',
            '-old',
            '+new',
        ].join('\n');
        (mockSvc.listPullRequests as ReturnType<typeof vi.fn>).mockResolvedValue([
            { ...mockPr, headSha: 'head-42' },
        ]);
        (mockSvc.getDiff as ReturnType<typeof vi.fn>).mockResolvedValue(diff);

        const res = await fetch(originPullRequestsUrl(``, REPO_ID));
        expect(res.status).toBe(200);
        const body = await res.json() as { pullRequests: Array<{ diffStats?: { additions: number; deletions: number; changedFiles: number } }> };
        expect(body.pullRequests[0].diffStats).toEqual({
            additions: 3,
            deletions: 1,
            changedFiles: 2,
        });
        expect(mockSvc.getDiff).toHaveBeenCalledWith(REPO_ID, 42);
    });

    it('counts quoted paths, header-like hunk lines and metadata-only files through Rust', async () => {
        (mockSvc.getDiff as ReturnType<typeof vi.fn>).mockResolvedValue([
            'diff --git "a/tab\\tname.ts" "b/tab\\tname.ts"',
            '--- "a/tab\\tname.ts"',
            '+++ "b/tab\\tname.ts"',
            '@@ -1 +1 @@',
            '---removed text',
            '+++added text',
            'diff --git a/empty b/empty',
            'new file mode 100644',
            'diff --git a/image b/image',
            'Binary files a/image and b/image differ',
            '',
        ].join('\n'));

        const res = await fetch(originPullRequestsUrl(``, REPO_ID));
        expect(res.status).toBe(200);
        const body = await res.json() as { pullRequests: Array<{ diffStats: unknown }> };
        expect(body.pullRequests[0].diffStats).toEqual({ additions: 1, deletions: 1, changedFiles: 3 });
    });

    it('reports missing native processing rather than silently omitting diff stats', async () => {
        vi.mocked(loadNativeGit).mockImplementationOnce(() => {
            throw new NativeAddonLoadError('Rebuild with npm run build:native -w packages/coc-native');
        });
        const res = await fetch(originPullRequestsUrl(``, REPO_ID));
        expect(res.status).toBe(500);
        expect(await res.text()).toContain('npm run build:native');
    });

    it('refreshes Rust statistics when the base moves with an unchanged head', async () => {
        const repoPath = path.join(tmpDir, 'stats-base-change');
        fs.mkdirSync(repoPath);
        await initGitRepo(repoPath);
        const oldBase = await writeAndCommitFile(repoPath, 'file.txt', 'base\n', 'base');
        const newBase = await writeAndCommitFile(repoPath, 'file.txt', 'base\nfirst\n', 'advance base');
        const head = await writeAndCommitFile(repoPath, 'file.txt', 'base\nfirst\nsecond\n', 'head');
        (mockSvc.listPullRequests as ReturnType<typeof vi.fn>)
            .mockResolvedValueOnce([{ ...mockPr, baseSha: oldBase, headSha: head }])
            .mockResolvedValueOnce([{ ...mockPr, baseSha: newBase, headSha: head }]);
        (mockSvc.getDiff as ReturnType<typeof vi.fn>)
            .mockResolvedValueOnce(await git(repoPath, ['diff', oldBase, head]))
            .mockResolvedValueOnce(await git(repoPath, ['diff', newBase, head]));

        const first = await fetch(originPullRequestsUrl('', REPO_ID));
        expect(first.status).toBe(200);
        expect((await first.json()).pullRequests[0].diffStats).toEqual({
            additions: 2, deletions: 0, changedFiles: 1,
        });
        const refreshed = await fetch(originPullRequestsUrl('?force=true', REPO_ID));
        expect(refreshed.status).toBe(200);
        expect((await refreshed.json()).pullRequests[0].diffStats).toEqual({
            additions: 1, deletions: 0, changedFiles: 1,
        });
        expect(mockSvc.getDiff).toHaveBeenCalledTimes(2);
    });

    it('reuses Rust statistics while the PR list cache is fresh', async () => {
        (mockSvc.listPullRequests as ReturnType<typeof vi.fn>).mockResolvedValue([
            { ...mockPr, headSha: 'same-head' },
        ]);
        (mockSvc.getDiff as ReturnType<typeof vi.fn>).mockResolvedValue([
            'diff --git a/src/foo.ts b/src/foo.ts',
            '--- a/src/foo.ts',
            '+++ b/src/foo.ts',
            '@@ -1 +1,2 @@',
            ' keep',
            '+added',
        ].join('\n'));

        await fetch(originPullRequestsUrl(``, REPO_ID));
        await fetch(originPullRequestsUrl(``, REPO_ID));

        expect(mockSvc.listPullRequests).toHaveBeenCalledTimes(1);
        expect(mockSvc.getDiff).toHaveBeenCalledTimes(1);
    });

    it.each([
        ['a changed head', { headSha: 'old-head' }, { headSha: 'new-head' }],
        ['unchanged revisions', { baseSha: 'base', headSha: 'head' }, { baseSha: 'base', headSha: 'head' }],
        ['missing revisions', {}, {}],
    ])('reads current patch statistics on forced refresh with %s', async (_case, before, after) => {
        (mockSvc.listPullRequests as ReturnType<typeof vi.fn>)
            .mockResolvedValueOnce([{ ...mockPr, ...before }])
            .mockResolvedValueOnce([{ ...mockPr, ...after }]);
        (mockSvc.getDiff as ReturnType<typeof vi.fn>)
            .mockResolvedValueOnce([
                'diff --git a/src/foo.ts b/src/foo.ts',
                '--- a/src/foo.ts',
                '+++ b/src/foo.ts',
                '@@ -1 +1,2 @@',
                ' keep',
                '+old',
            ].join('\n'))
            .mockResolvedValueOnce([
                'diff --git a/src/foo.ts b/src/foo.ts',
                '--- a/src/foo.ts',
                '+++ b/src/foo.ts',
                '@@ -1,2 +1 @@',
                ' keep',
                '-removed',
                'diff --git a/src/bar.ts b/src/bar.ts',
                '--- a/src/bar.ts',
                '+++ b/src/bar.ts',
                '@@ -0,0 +1 @@',
                '+new',
            ].join('\n'));

        const first = await fetch(originPullRequestsUrl(``, REPO_ID));
        const firstBody = await first.json() as { pullRequests: Array<{ diffStats?: { additions: number; deletions: number; changedFiles: number } }> };
        expect(firstBody.pullRequests[0].diffStats).toEqual({
            additions: 1,
            deletions: 0,
            changedFiles: 1,
        });

        const second = await fetch(originPullRequestsUrl(`?force=true`, REPO_ID));
        const secondBody = await second.json() as { pullRequests: Array<{ diffStats?: { additions: number; deletions: number; changedFiles: number } }> };
        expect(secondBody.pullRequests[0].diffStats).toEqual({
            additions: 1,
            deletions: 1,
            changedFiles: 2,
        });
        expect(mockSvc.getDiff).toHaveBeenCalledTimes(2);
    });

    it('omits failed refreshed statistics and retries current provider data', async () => {
        (mockSvc.listPullRequests as ReturnType<typeof vi.fn>).mockResolvedValue([
            { ...mockPr, baseSha: 'base', headSha: 'head' },
        ]);
        const getDiff = mockSvc.getDiff as ReturnType<typeof vi.fn>;
        getDiff.mockResolvedValueOnce('diff --git a/old b/old\n')
            .mockRejectedValueOnce(new Error('provider unavailable'))
            .mockResolvedValueOnce('');
        await fetch(originPullRequestsUrl('', REPO_ID));

        const failed = await fetch(originPullRequestsUrl('?force=true', REPO_ID));
        expect(failed.status).toBe(200);
        expect((await failed.json()).pullRequests[0].diffStats).toBeUndefined();
        const retried = await fetch(originPullRequestsUrl('?force=true', REPO_ID));
        expect(retried.status).toBe(200);
        expect((await retried.json()).pullRequests[0].diffStats).toEqual({
            additions: 0, deletions: 0, changedFiles: 0,
        });
        expect(getDiff).toHaveBeenCalledTimes(3);
    });

    it('reports native failure on refresh after an earlier successful summary', async () => {
        (mockSvc.listPullRequests as ReturnType<typeof vi.fn>).mockResolvedValue([
            { ...mockPr, baseSha: 'base', headSha: 'head' },
        ]);
        await fetch(originPullRequestsUrl('', REPO_ID));
        vi.mocked(loadNativeGit).mockImplementationOnce(() => {
            throw new NativeAddonLoadError('Rebuild with npm run build:native -w packages/coc-native');
        });
        const refreshed = await fetch(originPullRequestsUrl('?force=true', REPO_ID));
        expect(refreshed.status).toBe(500);
        expect(await refreshed.text()).toContain('npm run build:native');
    });

    it('refreshes concurrent same-origin clones through their selected transports', async () => {
        const cloneId = 'same-origin-clone';
        mockResolveRepo.mockImplementation(async (id: string) => makeMockRepoInfo(id));
        (mockSvc.listPullRequests as ReturnType<typeof vi.fn>).mockResolvedValue([
            { ...mockPr, baseSha: 'base', headSha: 'head' },
        ]);
        (mockSvc.getDiff as ReturnType<typeof vi.fn>).mockImplementation(async (id: string) => (
            id === REPO_ID ? 'diff --git a/file.txt b/file.txt\n' : [
                'diff --git a/file.txt b/file.txt',
                '--- a/file.txt',
                '+++ b/file.txt',
                '@@ -1 +1 @@',
                '-old',
                '+new',
                '',
            ].join('\n')
        ));
        await fetch(originPullRequestsUrl('', REPO_ID));
        const [first, clone] = await Promise.all([
            fetch(originPullRequestsUrl('?force=true', REPO_ID)),
            fetch(originPullRequestsUrl('?force=true', cloneId)),
        ]);
        expect(first.status).toBe(200);
        expect(clone.status).toBe(200);
        expect((await first.json()).pullRequests[0].diffStats).toEqual({
            additions: 0, deletions: 0, changedFiles: 1,
        });
        expect((await clone.json()).pullRequests[0].diffStats).toEqual({
            additions: 1, deletions: 1, changedFiles: 1,
        });
        expect(mockSvc.getDiff).toHaveBeenCalledWith(cloneId, 42);
        expect(mockSvc.getDiff).toHaveBeenCalledTimes(3);
    });

    it('omits diff stats when the provider does not support pull request diffs', async () => {
        const svcWithoutDiff = { ...mockSvc };
        delete (svcWithoutDiff as any).getDiff;
        (ProviderFactory.createPullRequestsService as ReturnType<typeof vi.fn>).mockResolvedValue(svcWithoutDiff);

        const res = await fetch(originPullRequestsUrl(``, REPO_ID));
        expect(res.status).toBe(200);
        const body = await res.json() as { pullRequests: Array<{ diffStats?: unknown }> };
        expect(body.pullRequests[0].diffStats).toBeUndefined();
    });

    it('passes status to upstream and always fetches top 100', async () => {
        await fetch(originPullRequestsUrl(`?status=closed&top=10&skip=5`, REPO_ID));
        expect(mockSvc.listPullRequests).toHaveBeenCalledWith(REPO_ID, { status: 'closed', top: 100, scope: 'mine' });
    });

    it('always fetches top 100 from upstream regardless of client top', async () => {
        await fetch(originPullRequestsUrl(`?top=200`, REPO_ID));
        expect(mockSvc.listPullRequests).toHaveBeenCalledWith(REPO_ID, { status: 'open', top: 100, scope: 'mine' });
    });

    it('defaults status=open and fetches top 100 from upstream', async () => {
        await fetch(originPullRequestsUrl(``, REPO_ID));
        expect(mockSvc.listPullRequests).toHaveBeenCalledWith(REPO_ID, { status: 'open', top: 100, scope: 'mine' });
    });

    it('returns 401 with unconfigured body when no provider config', async () => {
        (ProviderFactory.createPullRequestsService as ReturnType<typeof vi.fn>).mockResolvedValue(null);
        (ProviderFactory.detectProviderType as ReturnType<typeof vi.fn>).mockReturnValue('github');

        const res = await fetch(originPullRequestsUrl(``, REPO_ID));
        expect(res.status).toBe(401);
        const body = await res.json() as { error: string; detected: string; remoteUrl: string };
        expect(body.error).toBe('unconfigured');
        expect(body.detected).toBe('github');
        expect(body.remoteUrl).toBe(REMOTE_URL);
    });

    it.each(['LoginRequired', 'AccountMismatch', 'TokenExpired', 'AccessDenied'] as const)(
        'returns 401 with the native %s error without retrying auth',
        async code => {
            (ProviderFactory.createPullRequestsService as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new AuthError(code));
            const res = await fetch(`${baseUrl}/api/origins/${ORIGIN_ID}/pull-requests?workspaceId=${REPO_ID}&repoId=${REPO_ID}`);
            expect(res.status).toBe(401);
            expect(await res.json()).toMatchObject({ error: `Authentication failed: ${code}.` });
            expect(ProviderFactory.createPullRequestsService).toHaveBeenCalledOnce();
        },
    );

    it('returns 401 with no-ado-credentials when ADO organization is missing', async () => {
        (ProviderFactory.createPullRequestsService as ReturnType<typeof vi.fn>).mockResolvedValue({ error: 'no-ado-credentials' });

        const res = await fetch(originPullRequestsUrl(``, REPO_ID));
        expect(res.status).toBe(401);
        const body = await res.json() as { error: string };
        expect(body.error).toBe('no-ado-credentials');
    });

    it('returns 404 when repo not found', async () => {
        mockResolveRepo.mockResolvedValueOnce(null);
        const res = await fetch(originPullRequestsUrl(``, 'unknown'));
        expect(res.status).toBe(404);
        const body = await res.json() as { error: string };
        expect(body.error).toMatch(/unknown/);
    });

    it('filters by author display name', async () => {
        const pr2 = { ...mockPr, id: 43, number: 43, title: 'PR by Bob', author: { id: 'user2', displayName: 'Bob' } };
        (mockSvc.listPullRequests as ReturnType<typeof vi.fn>).mockResolvedValue([mockPr, pr2]);

        const res = await fetch(originPullRequestsUrl(`?author=alice`, REPO_ID));
        expect(res.status).toBe(200);
        const body = await res.json() as { pullRequests: unknown[]; total: number };
        expect(body.pullRequests).toHaveLength(1);
        expect(body.total).toBe(1);
    });

    it('filters by search title', async () => {
        const pr2 = { ...mockPr, id: 43, number: 43, title: 'Fix bug Y' };
        (mockSvc.listPullRequests as ReturnType<typeof vi.fn>).mockResolvedValue([mockPr, pr2]);

        const res = await fetch(originPullRequestsUrl(`?search=feature`, REPO_ID));
        expect(res.status).toBe(200);
        const body = await res.json() as { pullRequests: unknown[]; total: number };
        expect(body.pullRequests).toHaveLength(1);
    });

    it('returns 500 on unexpected error', async () => {
        (mockSvc.listPullRequests as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('network failure'));
        const res = await fetch(originPullRequestsUrl(``, REPO_ID));
        expect(res.status).toBe(500);
    });

    it('serves from cache on second call without hitting upstream', async () => {
        await fetch(originPullRequestsUrl(``, REPO_ID));
        expect(mockSvc.listPullRequests).toHaveBeenCalledTimes(1);

        const res2 = await fetch(originPullRequestsUrl(``, REPO_ID));
        expect(res2.status).toBe(200);
        const body = await res2.json() as { pullRequests: unknown[] };
        expect(body.pullRequests).toHaveLength(1);
        // Still only one upstream call
        expect(mockSvc.listPullRequests).toHaveBeenCalledTimes(1);
    });

    it('shares PR list cache entries across same-origin repo ids', async () => {
        const cloneRepoId = 'repo-clone-same-origin';
        mockResolveRepo.mockImplementation(async (repoId: string) => makeMockRepoInfo(repoId, REMOTE_URL));
        (mockSvc.listPullRequests as ReturnType<typeof vi.fn>).mockImplementation(async (repoId: string) => [
            { ...mockPr, repositoryId: repoId, title: `from ${repoId}` },
        ]);

        const first = await fetch(originPullRequestsUrl(``, REPO_ID));
        const firstBody = await first.json() as { pullRequests: Array<{ title: string }> };
        expect(firstBody.pullRequests[0].title).toBe(`from ${REPO_ID}`);

        const second = await fetch(originPullRequestsUrl(``, cloneRepoId));
        const secondBody = await second.json() as { pullRequests: Array<{ title: string }> };
        expect(second.status).toBe(200);
        expect(secondBody.pullRequests[0].title).toBe(`from ${REPO_ID}`);
        expect(mockSvc.listPullRequests).toHaveBeenCalledTimes(1);
    });

    it('keeps PR list cache entries isolated for distinct origins', async () => {
        const otherRepoId = 'repo-other-origin';
        mockResolveRepo.mockImplementation(async (repoId: string) => makeMockRepoInfo(
            repoId,
            repoId === otherRepoId ? 'https://github.com/org/other.git' : REMOTE_URL,
        ));
        (mockSvc.listPullRequests as ReturnType<typeof vi.fn>).mockImplementation(async (repoId: string) => [
            { ...mockPr, repositoryId: repoId, title: `from ${repoId}` },
        ]);

        await fetch(originPullRequestsUrl(``, REPO_ID));
        const other = await fetch(originPullRequestsUrl(``, otherRepoId, 'gh_org_other'));
        const otherBody = await other.json() as { pullRequests: Array<{ title: string }> };

        expect(other.status).toBe(200);
        expect(otherBody.pullRequests[0].title).toBe(`from ${otherRepoId}`);
        expect(mockSvc.listPullRequests).toHaveBeenCalledTimes(2);
    });

    it('force=true bypasses cache and repopulates', async () => {
        // Warm the cache
        await fetch(originPullRequestsUrl(``, REPO_ID));
        expect(mockSvc.listPullRequests).toHaveBeenCalledTimes(1);

        // Force refresh
        const res = await fetch(originPullRequestsUrl(`?force=true`, REPO_ID));
        expect(res.status).toBe(200);
        expect(mockSvc.listPullRequests).toHaveBeenCalledTimes(2);
    });

    it('re-fetches PR lists after the 60-minute cache TTL expires', async () => {
        await fetch(originPullRequestsUrl(``, REPO_ID));
        expect(mockSvc.listPullRequests).toHaveBeenCalledTimes(1);

        const realNow = Date.now;
        Date.now = () => realNow() + 61 * 60 * 1000;
        try {
            const res = await fetch(originPullRequestsUrl(``, REPO_ID));
            expect(res.status).toBe(200);
            expect(mockSvc.listPullRequests).toHaveBeenCalledTimes(2);
        } finally {
            Date.now = realNow;
        }
    });

    it('serves PR list data warmed by the background cache without an upstream call', async () => {
        await warmPullRequestWorkspaceCache({
            dataDir,
            workspaceId: REPO_ID,
            repoId: REPO_ID,
            service: new RepoTreeService(dataDir),
            suggestionsEnabled: true,
        });
        expect(mockSvc.listPullRequests).toHaveBeenCalledTimes(1);

        const res = await fetch(originPullRequestsUrl(``, REPO_ID));

        expect(res.status).toBe(200);
        const body = await res.json() as { pullRequests: unknown[]; fetchedAt?: number };
        expect(body.pullRequests).toHaveLength(1);
        expect(body.fetchedAt).toEqual(expect.any(Number));
        expect(mockSvc.listPullRequests).toHaveBeenCalledTimes(1);
    });

    it('preserves stale warmed PR list cache when a background refresh fails', async () => {
        await warmPullRequestWorkspaceCache({
            dataDir,
            workspaceId: REPO_ID,
            repoId: REPO_ID,
            service: new RepoTreeService(dataDir),
        });
        expect(mockSvc.listPullRequests).toHaveBeenCalledTimes(1);
        (mockSvc.listPullRequests as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('provider down'));

        await expect(warmPullRequestWorkspaceCache({
            dataDir,
            workspaceId: REPO_ID,
            repoId: REPO_ID,
            service: new RepoTreeService(dataDir),
        })).rejects.toThrow('provider down');

        const res = await fetch(originPullRequestsUrl(``, REPO_ID));

        expect(res.status).toBe(200);
        const body = await res.json() as { pullRequests: Array<{ number: number }> };
        expect(body.pullRequests).toHaveLength(1);
        expect(body.pullRequests[0].number).toBe(42);
        expect(mockSvc.listPullRequests).toHaveBeenCalledTimes(2);
    });

    it('does not auto-enqueue Team PR classification from list loads when the auto flag is disabled', async () => {
        const { bridge, queue } = makeAutoClassificationBridge();
        seedLegacyRoster(dataDir, REPO_ID, REPO_ID, {
            id: 'user1',
            displayName: 'Alice',
        });
        (mockSvc.listPullRequests as ReturnType<typeof vi.fn>).mockResolvedValue([
            { ...mockPr, headSha: 'head-auto' },
        ]);
        await restartServer({
            store: processStore,
            bridge,
            getEnabled: () => false,
        });

        const res = await fetch(originPullRequestsUrl(`?workspaceId=${REPO_ID}`, REPO_ID));

        expect(res.status).toBe(200);
        expect(queue.enqueue).not.toHaveBeenCalled();
    });

    it('auto-enqueues missing Team PR classifications from list loads when enabled', async () => {
        const { bridge, queue } = makeAutoClassificationBridge();
        seedLegacyRoster(dataDir, REPO_ID, REPO_ID, {
            id: 'user1',
            displayName: 'Alice',
        });
        (mockSvc.listPullRequests as ReturnType<typeof vi.fn>).mockResolvedValue([
            { ...mockPr, headSha: 'head-auto' },
        ]);
        await restartServer({
            store: processStore,
            bridge,
            getEnabled: () => true,
        });

        const res = await fetch(originPullRequestsUrl(`?workspaceId=${REPO_ID}`, REPO_ID));

        expect(res.status).toBe(200);
        expect(queue.enqueue).toHaveBeenCalledTimes(1);
        expect(queue.enqueue).toHaveBeenCalledWith(expect.objectContaining({
            priority: 'low',
            payload: expect.objectContaining({
                workspaceId: REPO_ID,
                repoId: REPO_ID,
                classificationStorageOriginId: ORIGIN_ID,
                classificationIdentifier: '42:head-auto',
                skills: ['classify-diff'],
            }),
        }));
    });

    it('keeps PR list loading non-blocking when auto-classification enqueue fails', async () => {
        const { bridge, queue } = makeAutoClassificationBridge({ throwOnEnqueue: true });
        seedLegacyRoster(dataDir, REPO_ID, REPO_ID, {
            id: 'user1',
            displayName: 'Alice',
        });
        (mockSvc.listPullRequests as ReturnType<typeof vi.fn>).mockResolvedValue([
            { ...mockPr, headSha: 'head-auto' },
        ]);
        await restartServer({
            store: processStore,
            bridge,
            getEnabled: () => true,
        });

        const res = await fetch(originPullRequestsUrl(`?workspaceId=${REPO_ID}`, REPO_ID));
        const body = await res.json() as { pullRequests: unknown[] };

        expect(res.status).toBe(200);
        expect(body.pullRequests).toHaveLength(1);
        expect(queue.enqueue).toHaveBeenCalledTimes(1);
    });

    it('rejects manual Team auto-classification trigger when the flag is disabled', async () => {
        const { bridge, queue } = makeAutoClassificationBridge();
        await restartServer({
            store: processStore,
            bridge,
            getEnabled: () => false,
        });

        const res = await fetch(originPullRequestsUrl(`/team-auto-classification`, REPO_ID), {
            method: 'POST',
            body: JSON.stringify({
                workspaceId: REPO_ID,
                pullRequests: [{ ...mockPr, headSha: 'head-manual' }],
            }),
        });

        expect(res.status).toBe(403);
        expect(queue.enqueue).not.toHaveBeenCalled();
    });

    it('manual Team auto-classification trigger reuses the bounded low-priority enqueue helper', async () => {
        const { bridge, queue } = makeAutoClassificationBridge();
        seedLegacyRoster(dataDir, REPO_ID, REPO_ID, {
            id: 'user1',
            displayName: 'Alice',
        });
        await restartServer({
            store: processStore,
            bridge,
            getEnabled: () => true,
        });

        const res = await fetch(originPullRequestsUrl(`/team-auto-classification`, REPO_ID), {
            method: 'POST',
            body: JSON.stringify({
                workspaceId: REPO_ID,
                pullRequests: [{ ...mockPr, headSha: 'head-manual' }],
            }),
        });
        const body = await res.json() as { eligible: number; started: number; ready: number; running: number };

        expect(res.status).toBe(200);
        expect(body).toMatchObject({ eligible: 1, started: 1, ready: 0, running: 0 });
        expect(queue.enqueue).toHaveBeenCalledTimes(1);
        expect(queue.enqueue).toHaveBeenCalledWith(expect.objectContaining({
            priority: 'low',
            payload: expect.objectContaining({
                workspaceId: REPO_ID,
                repoId: REPO_ID,
                classificationStorageOriginId: ORIGIN_ID,
                classificationIdentifier: '42:head-manual',
                skills: ['classify-diff'],
            }),
        }));
    });

    it('manual Team auto-classification can target the canonical origin with an explicit workspace', async () => {
        const { bridge, queue } = makeAutoClassificationBridge();
        seedLegacyRoster(dataDir, REPO_ID, REPO_ID, {
            id: 'user1',
            displayName: 'Alice',
        });
        await restartServer({
            store: processStore,
            bridge,
            getEnabled: () => true,
        });

        const res = await fetch(`${baseUrl}/api/origins/${ORIGIN_ID}/pull-requests/team-auto-classification`, {
            method: 'POST',
            body: JSON.stringify({
                workspaceId: REPO_ID,
                repoId: REPO_ID,
                pullRequests: [{ ...mockPr, headSha: 'head-origin-manual' }],
            }),
        });
        const body = await res.json() as { eligible: number; started: number };

        expect(res.status).toBe(200);
        expect(body).toMatchObject({ eligible: 1, started: 1 });
        expect(queue.enqueue).toHaveBeenCalledWith(expect.objectContaining({
            payload: expect.objectContaining({
                workspaceId: REPO_ID,
                repoId: REPO_ID,
                classificationStorageOriginId: ORIGIN_ID,
                classificationIdentifier: '42:head-origin-manual',
            }),
        }));
    });

    it('rejects origin Team auto-classification without a concrete workspace', async () => {
        const { bridge } = makeAutoClassificationBridge();
        await restartServer({
            store: processStore,
            bridge,
            getEnabled: () => true,
        });

        const res = await fetch(`${baseUrl}/api/origins/${ORIGIN_ID}/pull-requests/team-auto-classification`, {
            method: 'POST',
            body: JSON.stringify({
                pullRequests: [{ ...mockPr, headSha: 'head-origin-manual' }],
            }),
        });

        expect(res.status).toBe(400);
        await expect(res.text()).resolves.toContain('workspaceId is required');
    });

    it('background warm can request Team auto-classification only when enabled', async () => {
        const { bridge, queue } = makeAutoClassificationBridge();
        seedLegacyRoster(dataDir, REPO_ID, REPO_ID, {
            id: 'user1',
            displayName: 'Alice',
        });
        (mockSvc.listPullRequests as ReturnType<typeof vi.fn>).mockResolvedValue([
            { ...mockPr, headSha: 'head-auto' },
        ]);

        await warmPullRequestWorkspaceCache({
            dataDir,
            workspaceId: REPO_ID,
            repoId: REPO_ID,
            service: new RepoTreeService(dataDir),
            store: processStore,
            bridge,
            autoClassifyTeamEnabled: false,
        });
        expect(queue.enqueue).not.toHaveBeenCalled();
        expect(mockSvc.listPullRequests).toHaveBeenCalledTimes(1);

        clearPrListCache();
        await warmPullRequestWorkspaceCache({
            dataDir,
            workspaceId: REPO_ID,
            repoId: REPO_ID,
            service: new RepoTreeService(dataDir),
            store: processStore,
            bridge,
            autoClassifyTeamEnabled: true,
        });

        expect(mockSvc.listPullRequests).toHaveBeenCalledWith(REPO_ID, { status: 'open', top: 100, scope: 'all' });
        expect(queue.enqueue).toHaveBeenCalledTimes(1);
    });

    it('background warm uses the explicit workspace id for Team roster matching and classification state', async () => {
        const workspaceId = 'workspace-other-than-repo';
        const { bridge, queue } = makeAutoClassificationBridge();
        seedLegacyRoster(dataDir, workspaceId, REPO_ID, {
            id: 'user1',
            displayName: 'Alice',
        });
        seedLegacyRoster(dataDir, REPO_ID, REPO_ID, {
            id: 'other-user',
            displayName: 'Other User',
        });
        (mockSvc.listPullRequests as ReturnType<typeof vi.fn>).mockResolvedValue([
            { ...mockPr, headSha: 'head-workspace-scoped' },
        ]);

        await warmPullRequestWorkspaceCache({
            dataDir,
            workspaceId,
            repoId: REPO_ID,
            service: new RepoTreeService(dataDir),
            store: processStore,
            bridge,
            autoClassifyTeamEnabled: true,
        });

        expect(queue.enqueue).toHaveBeenCalledTimes(1);
        expect(queue.enqueue).toHaveBeenCalledWith(expect.objectContaining({
            payload: expect.objectContaining({
                workspaceId,
                repoId: REPO_ID,
                classificationStorageOriginId: ORIGIN_ID,
                classificationIdentifier: '42:head-workspace-scoped',
            }),
        }));
    });

    it('paginates from cache without upstream call', async () => {
        const prs = Array.from({ length: 50 }, (_, i) => ({ ...mockPr, id: i, number: i, title: `PR ${i}` }));
        (mockSvc.listPullRequests as ReturnType<typeof vi.fn>).mockResolvedValue(prs);

        // First call warms cache
        const res1 = await fetch(originPullRequestsUrl(`?top=25&skip=0`, REPO_ID));
        expect(res1.status).toBe(200);
        const body1 = await res1.json() as { pullRequests: any[] };
        expect(body1.pullRequests).toHaveLength(25);

        // Second page from cache
        const res2 = await fetch(originPullRequestsUrl(`?top=25&skip=25`, REPO_ID));
        expect(res2.status).toBe(200);
        const body2 = await res2.json() as { pullRequests: any[] };
        expect(body2.pullRequests).toHaveLength(25);
        // Fixture PRs share a createdAt, so the tie-break (number desc) drives order.
        expect(body2.pullRequests[0].title).toBe('PR 24');

        // Only one upstream call total
        expect(mockSvc.listPullRequests).toHaveBeenCalledTimes(1);
    });

    it('uses separate cache entries per status filter', async () => {
        await fetch(originPullRequestsUrl(`?status=open`, REPO_ID));
        await fetch(originPullRequestsUrl(`?status=closed`, REPO_ID));
        expect(mockSvc.listPullRequests).toHaveBeenCalledTimes(2);

        // Both are now cached — no additional calls
        await fetch(originPullRequestsUrl(`?status=open`, REPO_ID));
        await fetch(originPullRequestsUrl(`?status=closed`, REPO_ID));
        expect(mockSvc.listPullRequests).toHaveBeenCalledTimes(2);
    });

    it('passes scope=all to upstream when requested', async () => {
        await fetch(originPullRequestsUrl(`?scope=all`, REPO_ID));
        expect(mockSvc.listPullRequests).toHaveBeenCalledWith(REPO_ID, { status: 'open', top: 100, scope: 'all' });
    });

    it('defaults scope to mine when not specified', async () => {
        await fetch(originPullRequestsUrl(``, REPO_ID));
        expect(mockSvc.listPullRequests).toHaveBeenCalledWith(REPO_ID, { status: 'open', top: 100, scope: 'mine' });
    });

    it('ignores invalid scope values and defaults to mine', async () => {
        await fetch(originPullRequestsUrl(`?scope=invalid`, REPO_ID));
        expect(mockSvc.listPullRequests).toHaveBeenCalledWith(REPO_ID, { status: 'open', top: 100, scope: 'mine' });
    });

    it('uses separate cache entries per scope', async () => {
        await fetch(originPullRequestsUrl(`?scope=mine`, REPO_ID));
        await fetch(originPullRequestsUrl(`?scope=all`, REPO_ID));
        expect(mockSvc.listPullRequests).toHaveBeenCalledTimes(2);

        // Both are now cached
        await fetch(originPullRequestsUrl(`?scope=mine`, REPO_ID));
        await fetch(originPullRequestsUrl(`?scope=all`, REPO_ID));
        expect(mockSvc.listPullRequests).toHaveBeenCalledTimes(2);
    });

    it('scope=team fetches with scope=all and filters by coworker roster', async () => {
        const prAlice = { ...mockPr, id: 1, number: 1, title: 'PR by Alice', author: { id: 'user1', displayName: 'Alice' } };
        const prBob = { ...mockPr, id: 2, number: 2, title: 'PR by Bob', author: { id: 'user2', displayName: 'Bob' } };
        const prCharlie = { ...mockPr, id: 3, number: 3, title: 'PR by Charlie', author: { id: 'user3', displayName: 'Charlie' } };
        const allPrs = [prAlice, prBob, prCharlie];
        (mockSvc.listPullRequests as ReturnType<typeof vi.fn>).mockImplementation((_repoId: string, criteria?: any) => {
            if (criteria?.authorId) {
                return Promise.resolve(allPrs.filter(pr => pr.author.id === criteria.authorId));
            }
            return Promise.resolve(allPrs);
        });

        // Add only Alice and Charlie to the roster
        seedLegacyRoster(dataDir, REPO_ID, REPO_ID, { id: 'user1', displayName: 'Alice' });
        seedLegacyRoster(dataDir, REPO_ID, REPO_ID, { id: 'user3', displayName: 'Charlie' });

        const res = await fetch(originPullRequestsUrl(`?scope=team`, REPO_ID));
        expect(res.status).toBe(200);
        const body = await res.json() as { pullRequests: Array<{ title: string }>; total: number };
        expect(body.pullRequests).toHaveLength(2);
        expect(body.pullRequests.map(pr => pr.title)).toEqual(['PR by Charlie', 'PR by Alice']);
        expect(body.total).toBe(2);
        // Internally fetches with scope=all first, then per-member
        expect(mockSvc.listPullRequests).toHaveBeenCalledWith(REPO_ID, { status: 'open', top: 100, scope: 'all' });
        expect(mockSvc.listPullRequests).toHaveBeenCalledWith(REPO_ID, { status: 'open', top: 25, authorId: 'user1' });
        expect(mockSvc.listPullRequests).toHaveBeenCalledWith(REPO_ID, { status: 'open', top: 25, authorId: 'user3' });
    });

    it('scope=team returns empty list when no roster entries exist', async () => {
        const prAlice = { ...mockPr, id: 1, number: 1, title: 'PR by Alice', author: { id: 'user1', displayName: 'Alice' } };
        (mockSvc.listPullRequests as ReturnType<typeof vi.fn>).mockResolvedValue([prAlice]);

        const res = await fetch(originPullRequestsUrl(`?scope=team`, REPO_ID));
        expect(res.status).toBe(200);
        const body = await res.json() as { pullRequests: unknown[]; total: number };
        expect(body.pullRequests).toHaveLength(0);
        expect(body.total).toBe(0);
    });

    it('scope=team reuses cached scope=all data and supplements with per-member fetches', async () => {
        const prAlice = { ...mockPr, id: 1, number: 1, title: 'PR by Alice', author: { id: 'user1', displayName: 'Alice' } };
        (mockSvc.listPullRequests as ReturnType<typeof vi.fn>).mockImplementation((_repoId: string, criteria?: any) => {
            if (criteria?.authorId === 'user1') {
                return Promise.resolve([prAlice]);
            }
            return Promise.resolve([prAlice]);
        });
        seedLegacyRoster(dataDir, REPO_ID, REPO_ID, { id: 'user1', displayName: 'Alice' });

        // First call with scope=all populates cache
        await fetch(originPullRequestsUrl(`?scope=all`, REPO_ID));
        expect(mockSvc.listPullRequests).toHaveBeenCalledTimes(1);

        // scope=team reuses the scope=all cache but adds per-member fetch
        const res = await fetch(originPullRequestsUrl(`?scope=team`, REPO_ID));
        expect(res.status).toBe(200);
        // 1 (initial all) + 1 (per-member for user1) = 2
        expect(mockSvc.listPullRequests).toHaveBeenCalledTimes(2);
        const body = await res.json() as { pullRequests: Array<{ title: string }> };
        expect(body.pullRequests).toHaveLength(1);
        expect(body.pullRequests[0].title).toBe('PR by Alice');
    });

    it('scope=team paginates the filtered roster results', async () => {
        // Create 5 PRs from team members
        const teamPrs = Array.from({ length: 5 }, (_, i) => ({
            ...mockPr,
            id: i + 1,
            number: i + 1,
            title: `Team PR ${i + 1}`,
            author: { id: 'team-user', displayName: 'TeamUser' },
        }));
        // Intersperse with non-team PRs
        const otherPrs = Array.from({ length: 5 }, (_, i) => ({
            ...mockPr,
            id: i + 100,
            number: i + 100,
            title: `Other PR ${i + 1}`,
            author: { id: 'other-user', displayName: 'OtherUser' },
        }));
        // Interleave: other, team, other, team, ...
        const allPrs: any[] = [];
        for (let i = 0; i < 5; i++) {
            allPrs.push(otherPrs[i], teamPrs[i]);
        }
        (mockSvc.listPullRequests as ReturnType<typeof vi.fn>).mockImplementation((_repoId: string, criteria?: any) => {
            if (criteria?.authorId === 'team-user') {
                return Promise.resolve(teamPrs);
            }
            return Promise.resolve(allPrs);
        });
        seedLegacyRoster(dataDir, REPO_ID, REPO_ID, { id: 'team-user', displayName: 'TeamUser' });

        // Request page of 3
        const res = await fetch(originPullRequestsUrl(`?scope=team&top=3&skip=0`, REPO_ID));
        const body = await res.json() as { pullRequests: Array<{ title: string }>; total: number };
        expect(body.pullRequests).toHaveLength(3);
        expect(body.total).toBe(5); // total team PRs
        expect(body.pullRequests.map(pr => pr.title)).toEqual(['Team PR 5', 'Team PR 4', 'Team PR 3']);

        // Second page
        const res2 = await fetch(originPullRequestsUrl(`?scope=team&top=3&skip=3`, REPO_ID));
        const body2 = await res2.json() as { pullRequests: Array<{ title: string }>; total: number };
        expect(body2.pullRequests).toHaveLength(2);
        expect(body2.total).toBe(5);
        expect(body2.pullRequests.map(pr => pr.title)).toEqual(['Team PR 2', 'Team PR 1']);
    });

    it('orders the list by createdAt descending across pages', async () => {
        // Deliberately unsorted upstream data with distinct creation times.
        const prs = [
            { ...mockPr, id: 1, number: 1, title: 'oldest', createdAt: new Date('2024-01-01') },
            { ...mockPr, id: 2, number: 2, title: 'newest', createdAt: new Date('2024-06-01') },
            { ...mockPr, id: 3, number: 3, title: 'middle', createdAt: new Date('2024-03-01') },
            { ...mockPr, id: 4, number: 4, title: 'undated', createdAt: undefined },
        ];
        (mockSvc.listPullRequests as ReturnType<typeof vi.fn>).mockResolvedValue(prs);

        const res1 = await fetch(originPullRequestsUrl(`?top=2&skip=0`, REPO_ID));
        const body1 = await res1.json() as { pullRequests: Array<{ title: string }> };
        expect(body1.pullRequests.map(pr => pr.title)).toEqual(['newest', 'middle']);

        const res2 = await fetch(originPullRequestsUrl(`?top=2&skip=2`, REPO_ID));
        const body2 = await res2.json() as { pullRequests: Array<{ title: string }> };
        expect(body2.pullRequests.map(pr => pr.title)).toEqual(['oldest', 'undated']);
    });
});

describe('GET /api/origins/:originId/pull-requests/coworker-candidates', () => {
    it('validates minimum query length before resolving the provider', async () => {
        const res = await fetch(originPullRequestsUrl(`/coworker-candidates?workspaceId=ws-1&repoId=${REPO_ID}&query=a`));

        expect(res.status).toBe(400);
        const body = await res.json() as { error: string; minimumQueryLength: number };
        expect(body.error).toContain('at least 2 characters');
        expect(body.minimumQueryLength).toBe(2);
        expect(mockSvc.listPullRequests).not.toHaveBeenCalled();
        expect(mockSvc.getDiff).not.toHaveBeenCalled();
    });

    it('dedupes matching authors, reports PR counts, and excludes existing roster entries by workspace', async () => {
        seedLegacyRoster(dataDir, 'ws-a', REPO_ID, {
            id: 'alice-id',
            displayName: 'Alice Old',
        });
        (mockSvc.listPullRequests as ReturnType<typeof vi.fn>).mockResolvedValue([
            {
                ...mockPr,
                id: 1,
                number: 1,
                author: {
                    id: 'alice-id',
                    displayName: 'Alice Dev',
                    email: 'alice@example.invalid',
                    avatarUrl: 'https://avatars.example.invalid/alice',
                },
            },
            { ...mockPr, id: 2, number: 2, author: { id: 'alice-id', displayName: 'Alice Dev' } },
            { ...mockPr, id: 3, number: 3, author: { id: 'alex-id', displayName: 'Alex Dev' } },
            { ...mockPr, id: 4, number: 4, author: { id: 'mona-id', displayName: 'Mona Dev' } },
        ]);

        const excluded = await fetch(originPullRequestsUrl(`/coworker-candidates?workspaceId=ws-a&repoId=${REPO_ID}&query=al&top=10`));
        expect(excluded.status).toBe(200);
        const excludedBody = await excluded.json() as { candidates: Array<{ id: string; displayName: string; prCount: number; isInRoster: boolean }> };
        expect(excludedBody.candidates).toEqual([
            { id: 'alex-id', displayName: 'Alex Dev', prCount: 1, isInRoster: false },
        ]);

        const included = await fetch(originPullRequestsUrl(`/coworker-candidates?workspaceId=ws-a&repoId=${REPO_ID}&query=al&includeRoster=true`));
        expect(included.status).toBe(200);
        const includedBody = await included.json() as { candidates: Array<{ id: string; displayName: string; email?: string; avatarUrl?: string; prCount: number; isInRoster: boolean }> };
        expect(includedBody.candidates).toEqual([
            {
                id: 'alice-id',
                displayName: 'Alice Dev',
                email: 'alice@example.invalid',
                avatarUrl: 'https://avatars.example.invalid/alice',
                prCount: 2,
                isInRoster: true,
            },
            { id: 'alex-id', displayName: 'Alex Dev', prCount: 1, isInRoster: false },
        ]);

        const otherWorkspace = await fetch(originPullRequestsUrl(`/coworker-candidates?workspaceId=ws-b&repoId=${REPO_ID}&query=al`));
        expect(otherWorkspace.status).toBe(200);
        const otherWorkspaceBody = await otherWorkspace.json() as { candidates: Array<{ id: string; isInRoster: boolean }> };
        expect(otherWorkspaceBody.candidates.map(candidate => candidate.id)).toEqual(['alex-id']);
        expect(otherWorkspaceBody.candidates.every(candidate => candidate.isInRoster === false)).toBe(true);

        expect(mockSvc.listPullRequests).toHaveBeenCalledWith(REPO_ID, { status: 'open', top: 100, skip: 0, scope: 'all' });
        expect(mockSvc.listPullRequests).toHaveBeenCalledTimes(2);
        expect(mockSvc.getDiff).not.toHaveBeenCalled();
    });

    it('uses provider pagination and caches repeated searches without diff enrichment', async () => {
        const firstPage = Array.from({ length: 100 }, (_, index) => ({
            ...mockPr,
            id: index + 1,
            number: index + 1,
            author: { id: `user-${index + 1}`, displayName: `User ${index + 1}` },
        }));
        const secondPage = [
            {
                ...mockPr,
                id: 101,
                number: 101,
                author: { id: 'zoe-id', displayName: 'Zoe Zebra' },
            },
        ];
        (mockSvc.listPullRequests as ReturnType<typeof vi.fn>)
            .mockResolvedValueOnce(firstPage)
            .mockResolvedValueOnce(secondPage);

        const first = await fetch(originPullRequestsUrl(`/coworker-candidates?workspaceId=ws-1&repoId=${REPO_ID}&query=zo`));
        expect(first.status).toBe(200);
        const firstBody = await first.json() as { candidates: Array<{ id: string; displayName: string; prCount: number; isInRoster: boolean }>; scannedPullRequests: number; truncated: boolean };
        expect(firstBody.candidates).toEqual([
            { id: 'zoe-id', displayName: 'Zoe Zebra', prCount: 1, isInRoster: false },
        ]);
        expect(firstBody.scannedPullRequests).toBe(101);
        expect(firstBody.truncated).toBe(false);

        const second = await fetch(originPullRequestsUrl(`/coworker-candidates?workspaceId=ws-1&repoId=${REPO_ID}&query=zo`));
        expect(second.status).toBe(200);
        const secondBody = await second.json() as { candidates: Array<{ id: string; displayName: string; prCount: number; isInRoster: boolean }> };
        expect(secondBody.candidates).toEqual([
            { id: 'zoe-id', displayName: 'Zoe Zebra', prCount: 1, isInRoster: false },
        ]);

        expect(mockSvc.listPullRequests).toHaveBeenNthCalledWith(1, REPO_ID, { status: 'open', top: 100, skip: 0, scope: 'all' });
        expect(mockSvc.listPullRequests).toHaveBeenNthCalledWith(2, REPO_ID, { status: 'open', top: 100, skip: 100, scope: 'all' });
        expect(mockSvc.listPullRequests).toHaveBeenCalledTimes(2);
        expect(mockSvc.getDiff).not.toHaveBeenCalled();
    });
});

describe('GET /api/origins/:originId/pull-requests', () => {
    it('does not register repo-scoped pull request aliases', async () => {
        const list = await fetch(`${baseUrl}/api/repos/${REPO_ID}/pull-requests`);
        const detail = await fetch(`${baseUrl}/api/repos/${REPO_ID}/pull-requests/42`);
        const diff = await fetch(`${baseUrl}/api/repos/${REPO_ID}/pull-requests/42/diff`);
        const candidates = await fetch(`${baseUrl}/api/repos/${REPO_ID}/pull-requests/coworker-candidates?workspaceId=ws-1&query=al`);

        expect(list.status).toBe(404);
        expect(detail.status).toBe(404);
        expect(diff.status).toBe(404);
        expect(candidates.status).toBe(404);
        expect(mockSvc.listPullRequests).not.toHaveBeenCalled();
        expect(mockSvc.getPullRequest).not.toHaveBeenCalled();
        expect(mockSvc.getDiff).not.toHaveBeenCalled();
    });

    it('lists PRs through an explicit workspace that resolves to the origin', async () => {
        const res = await fetch(`${baseUrl}/api/origins/${ORIGIN_ID}/pull-requests?workspaceId=${REPO_ID}&repoId=${REPO_ID}&scope=all`);
        expect(res.status).toBe(200);
        const body = await res.json() as { pullRequests: unknown[]; total: number; fetchedAt?: number };
        expect(body.pullRequests).toHaveLength(1);
        expect(body.total).toBe(1);
        expect(body.fetchedAt).toEqual(expect.any(Number));
        expect(mockSvc.listPullRequests).toHaveBeenCalledWith(REPO_ID, { status: 'open', top: 100, scope: 'all' });
    });

    it('rejects origin list requests without a concrete workspace', async () => {
        const res = await fetch(`${baseUrl}/api/origins/${ORIGIN_ID}/pull-requests`);
        expect(res.status).toBe(400);
        await expect(res.text()).resolves.toContain('workspaceId is required');
        expect(mockSvc.listPullRequests).not.toHaveBeenCalled();
    });

    it('rejects origin list requests when the workspace resolves to a different origin', async () => {
        mockResolveRepo.mockResolvedValueOnce(makeMockRepoInfo(REPO_ID, 'https://github.com/other/repo.git'));

        const res = await fetch(`${baseUrl}/api/origins/${ORIGIN_ID}/pull-requests?workspaceId=${REPO_ID}&repoId=${REPO_ID}`);
        expect(res.status).toBe(400);
        await expect(res.text()).resolves.toContain('not gh_org_repo');
        expect(mockSvc.listPullRequests).not.toHaveBeenCalled();
    });
});

// ── GET /api/origins/:originId/pull-requests/:prId ───────────────────────────────────

describe('GET /api/origins/:originId/pull-requests/:prId', () => {
    it('returns single PR on success', async () => {
        const res = await fetch(originPullRequestsUrl(`/42`, REPO_ID));
        expect(res.status).toBe(200);
        const body = await res.json() as { number: number };
        expect(body.number).toBe(42);
    });

    it('returns 404 when repo not found', async () => {
        mockResolveRepo.mockResolvedValueOnce(null);
        const res = await fetch(originPullRequestsUrl(`/42`, 'unknown'));
        expect(res.status).toBe(404);
    });

    it('returns 404 when PR not found', async () => {
        (mockSvc.getPullRequest as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('PR 999 not found'));
        const res = await fetch(originPullRequestsUrl(`/999`, REPO_ID));
        expect(res.status).toBe(404);
    });

    it('returns 401 when unconfigured', async () => {
        (ProviderFactory.createPullRequestsService as ReturnType<typeof vi.fn>).mockResolvedValue(null);
        const res = await fetch(originPullRequestsUrl(`/42`, REPO_ID));
        expect(res.status).toBe(401);
        const body = await res.json() as { error: string };
        expect(body.error).toBe('unconfigured');
    });

    it('returns 500 on unexpected error', async () => {
        (mockSvc.getPullRequest as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('oops'));
        const res = await fetch(originPullRequestsUrl(`/42`, REPO_ID));
        expect(res.status).toBe(500);
    });
});

describe('GET /api/origins/:originId/pull-requests/:prId', () => {
    it('gets a single PR through an explicit workspace that resolves to the origin', async () => {
        const res = await fetch(`${baseUrl}/api/origins/${ORIGIN_ID}/pull-requests/42?workspaceId=${REPO_ID}&repoId=${REPO_ID}`);
        expect(res.status).toBe(200);
        const body = await res.json() as { number: number };
        expect(body.number).toBe(42);
        expect(mockSvc.getPullRequest).toHaveBeenCalledWith(REPO_ID, '42');
    });

    it('rejects origin detail requests without a concrete workspace', async () => {
        const res = await fetch(`${baseUrl}/api/origins/${ORIGIN_ID}/pull-requests/42`);
        expect(res.status).toBe(400);
        await expect(res.text()).resolves.toContain('workspaceId is required');
        expect(mockSvc.getPullRequest).not.toHaveBeenCalled();
    });
});

describe('GET /api/origins/:originId/pull-requests/:prId provider subresources', () => {
    it('reads threads, reviewers, commits, and checks through PullRequestService actions', async () => {
        const threads = await readSub('threads', REPO_ID);
        const reviewers = await readSub('reviewers', REPO_ID);
        const commits = await readSub('commits', REPO_ID);
        const checks = await readSub('checks', REPO_ID);

        expect([threads.status, reviewers.status, commits.status, checks.status]).toEqual([200, 200, 200, 200]);
        const threadsBody = await threads.json() as { threads: Array<{ id: number }> };
        const reviewersBody = await reviewers.json() as { reviewers: unknown[] };
        const commitsBody = await commits.json() as { commits: Array<{ id: string }> };
        const checksBody = await checks.json() as { checks: Array<{ id: string }> };
        expect(threadsBody.threads).toHaveLength(1);
        expect(threadsBody.threads[0].id).toBe(1);
        expect(reviewersBody.reviewers).toHaveLength(1);
        expect(commitsBody.commits).toHaveLength(1);
        expect(commitsBody.commits[0].id).toBe(mockCommit.id);
        expect(checksBody.checks).toHaveLength(1);
        expect(checksBody.checks[0].id).toBe(mockCheck.id);
        expect(mockSvc.getThreads).toHaveBeenCalledWith(REPO_ID, '42');
        expect(mockSvc.getReviewers).toHaveBeenCalledWith(REPO_ID, '42');
        expect(mockSvc.getCommits).toHaveBeenCalledWith(REPO_ID, '42');
        expect(mockSvc.getChecks).toHaveBeenCalledWith(REPO_ID, '42');
    });

    it('no longer serves the replaced REST subresource routes', async () => {
        const query = `workspaceId=${REPO_ID}&repoId=${REPO_ID}`;
        for (const sub of ['threads', 'reviewers', 'commits', 'checks']) {
            const res = await fetch(`${baseUrl}/api/origins/${ORIGIN_ID}/pull-requests/42/${sub}?${query}`);
            expect(res.status).not.toBe(200);
        }
        const autoMerge = await fetch(`${baseUrl}/api/origins/${ORIGIN_ID}/pull-requests/42/auto-merge`, {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ workspaceId: REPO_ID, enabled: true }),
        });
        expect(autoMerge.status).not.toBe(200);
        expect(mockSvc.getThreads).not.toHaveBeenCalled();
        expect(mockSvc.getChecks).not.toHaveBeenCalled();
    });

    it('serves current combined and per-file diffs through origin routes', async () => {
        const combinedDiff = [
            'diff --git a/src/foo.ts b/src/foo.ts',
            '--- a/src/foo.ts',
            '+++ b/src/foo.ts',
            '@@ -1 +1 @@',
            '-old',
            '+new',
        ].join('\n');
        (mockSvc.getDiff as ReturnType<typeof vi.fn>).mockResolvedValue(combinedDiff);

        const query = `workspaceId=${REPO_ID}&repoId=${REPO_ID}`;
        const diffRes = await fetch(`${baseUrl}/api/origins/${ORIGIN_ID}/pull-requests/42/diff?${query}`);
        const fileRes = await fetch(`${baseUrl}/api/origins/${ORIGIN_ID}/pull-requests/42/diff/files/${encodeURIComponent('src/foo.ts')}?${query}`);

        expect(diffRes.status).toBe(200);
        await expect(diffRes.text()).resolves.toBe(combinedDiff);
        expect(fileRes.status).toBe(200);
        const fileBody = await fileRes.json() as { diff: string };
        expect(fileBody.diff).toContain('diff --git a/src/foo.ts b/src/foo.ts');
        expect(mockSvc.getDiff).toHaveBeenCalledTimes(2);
    });

    it('rejects subresource reads without a repo or number', async () => {
        await expect(prActions.threads('', '42')).rejects.toMatchObject({ statusCode: 400 });
        await expect(prActions.checks(REPO_ID, '')).rejects.toMatchObject({ statusCode: 400 });
        expect(mockSvc.getThreads).not.toHaveBeenCalled();
    });

    it('sets auto-merge through the provider and reports providers without it as unimplemented', async () => {
        const setAutoMerge = vi.fn().mockResolvedValue(undefined);
        (mockSvc as Record<string, unknown>).setAutoMerge = setAutoMerge;
        await prActions.setAutoMerge(REPO_ID, '42', true, 'squash');
        expect(setAutoMerge).toHaveBeenCalledWith(REPO_ID, '42', true, { mergeMethod: 'squash' });
        delete (mockSvc as Record<string, unknown>).setAutoMerge;
        await expect(prActions.setAutoMerge(REPO_ID, '42', true)).rejects.toMatchObject({ statusCode: 501 });
    });
});

// ── PullRequestService threads action ───────────────────────────

describe('PullRequestService threads action', () => {
    it('returns threads array on success', async () => {
        const res = await readSub('threads', REPO_ID);
        expect(res.status).toBe(200);
        const body = await res.json() as { threads: unknown[] };
        expect(Array.isArray(body.threads)).toBe(true);
        expect(body.threads).toHaveLength(1);
    });

    it('returns 404 when repo not found', async () => {
        mockResolveRepo.mockResolvedValueOnce(null);
        const res = await readSub('threads', 'unknown');
        expect(res.status).toBe(404);
    });

    it('returns 500 on unexpected error', async () => {
        (mockSvc.getThreads as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('network'));
        const res = await readSub('threads', REPO_ID);
        expect(res.status).toBe(500);
    });
});

// ── PullRequestService reviewers action ─────────────────────────

describe('PullRequestService reviewers action', () => {
    it('returns reviewers array on success', async () => {
        const res = await readSub('reviewers', REPO_ID);
        expect(res.status).toBe(200);
        const body = await res.json() as { reviewers: unknown[] };
        expect(Array.isArray(body.reviewers)).toBe(true);
        expect(body.reviewers).toHaveLength(1);
    });

    it('returns 404 when repo not found', async () => {
        mockResolveRepo.mockResolvedValueOnce(null);
        const res = await readSub('reviewers', 'unknown');
        expect(res.status).toBe(404);
    });

    it('returns 500 on unexpected error', async () => {
        (mockSvc.getReviewers as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('network'));
        const res = await readSub('reviewers', REPO_ID);
        expect(res.status).toBe(500);
    });
});

// ── PullRequestService commits action ──────────────────────────

describe('PullRequestService commits action', () => {
    it('returns commits array on success', async () => {
        const res = await readSub('commits', REPO_ID);
        expect(res.status).toBe(200);
        const body = await res.json() as { commits: unknown[] };
        expect(Array.isArray(body.commits)).toBe(true);
        expect(body.commits).toHaveLength(1);
        expect(mockSvc.getCommits).toHaveBeenCalledWith(REPO_ID, '42');
    });

    it('returns empty array when getCommits is not implemented', async () => {
        const svcWithoutCommits = { ...mockSvc };
        delete (svcWithoutCommits as any).getCommits;
        (ProviderFactory.createPullRequestsService as ReturnType<typeof vi.fn>).mockResolvedValue(svcWithoutCommits);

        const res = await readSub('commits', REPO_ID);
        expect(res.status).toBe(200);
        const body = await res.json() as { commits: unknown[] };
        expect(body.commits).toEqual([]);
    });

    it('returns 404 when repo not found', async () => {
        mockResolveRepo.mockResolvedValueOnce(null);
        const res = await readSub('commits', 'unknown');
        expect(res.status).toBe(404);
    });

    it('returns 401 when unconfigured', async () => {
        (ProviderFactory.createPullRequestsService as ReturnType<typeof vi.fn>).mockResolvedValue(null);
        const res = await readSub('commits', REPO_ID);
        expect(res.status).toBe(401);
        const body = await res.json() as { error: string };
        expect(body.error).toBe('unconfigured');
    });

    it('returns 500 on unexpected error', async () => {
        (mockSvc.getCommits as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('network'));
        const res = await readSub('commits', REPO_ID);
        expect(res.status).toBe(500);
    });
});

// ── GET /api/origins/:originId/pull-requests/:prId/diff ───────────────────────────────

describe('GET /api/origins/:originId/pull-requests/:prId/diff', () => {
    it('returns diff text on success', async () => {
        const res = await fetch(originPullRequestsUrl(`/42/diff`, REPO_ID));
        expect(res.status).toBe(200);
        const text = await res.text();
        expect(text).toContain('diff --git');
    });

    it('returns empty string when getDiff is not implemented', async () => {
        const svcWithoutDiff = { ...mockSvc };
        delete (svcWithoutDiff as any).getDiff;
        (ProviderFactory.createPullRequestsService as ReturnType<typeof vi.fn>).mockResolvedValue(svcWithoutDiff);

        const res = await fetch(originPullRequestsUrl(`/42/diff`, REPO_ID));
        expect(res.status).toBe(200);
        const text = await res.text();
        expect(text).toBe('');
    });

    it('returns 404 when repo not found', async () => {
        mockResolveRepo.mockResolvedValueOnce(null);
        const res = await fetch(originPullRequestsUrl(`/42/diff`, 'unknown'));
        expect(res.status).toBe(404);
    });

    it('returns 401 when unconfigured', async () => {
        (ProviderFactory.createPullRequestsService as ReturnType<typeof vi.fn>).mockResolvedValue(null);
        const res = await fetch(originPullRequestsUrl(`/42/diff`, REPO_ID));
        expect(res.status).toBe(401);
        const body = await res.json() as { error: string };
        expect(body.error).toBe('unconfigured');
    });

    it('returns 500 on unexpected error', async () => {
        (mockSvc.getDiff as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('network'));
        const res = await fetch(originPullRequestsUrl(`/42/diff`, REPO_ID));
        expect(res.status).toBe(500);
    });
});

// ── PullRequestService commits action ────────────────────────────

describe('PullRequestService commits action', () => {
    it('returns commits array on success', async () => {
        const res = await readSub('commits', REPO_ID);
        expect(res.status).toBe(200);
        const body = await res.json() as { commits: Array<{ id: string; shortId: string; subject: string }> };
        expect(Array.isArray(body.commits)).toBe(true);
        expect(body.commits).toHaveLength(1);
        expect(body.commits[0].shortId).toBe('abc1234');
        expect(body.commits[0].subject).toBe('feat: stream JSONL parser');
    });

    it('returns empty array when getCommits is not implemented', async () => {
        const svcWithoutCommits = { ...mockSvc };
        delete (svcWithoutCommits as any).getCommits;
        (ProviderFactory.createPullRequestsService as ReturnType<typeof vi.fn>).mockResolvedValue(svcWithoutCommits);

        const res = await readSub('commits', REPO_ID);
        expect(res.status).toBe(200);
        const body = await res.json() as { commits: unknown[] };
        expect(body.commits).toEqual([]);
    });

    it('returns 404 when repo not found', async () => {
        mockResolveRepo.mockResolvedValueOnce(null);
        const res = await readSub('commits', 'unknown');
        expect(res.status).toBe(404);
    });

    it('returns 401 when unconfigured', async () => {
        (ProviderFactory.createPullRequestsService as ReturnType<typeof vi.fn>).mockResolvedValue(null);
        const res = await readSub('commits', REPO_ID);
        expect(res.status).toBe(401);
        const body = await res.json() as { error: string };
        expect(body.error).toBe('unconfigured');
    });

    it('returns 401 with no-ado-credentials when ADO az CLI fails', async () => {
        (ProviderFactory.createPullRequestsService as ReturnType<typeof vi.fn>).mockResolvedValue({ error: 'no-ado-credentials' });
        const res = await readSub('commits', REPO_ID);
        expect(res.status).toBe(401);
        const body = await res.json() as { error: string };
        expect(body.error).toBe('no-ado-credentials');
    });

    it('returns 500 on unexpected error', async () => {
        (mockSvc.getCommits as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('network'));
        const res = await readSub('commits', REPO_ID);
        expect(res.status).toBe(500);
    });
});

// ── GET /api/origins/:originId/pull-requests/:prId/diff/files/:filePath ─────────────

describe('GET /api/origins/:originId/pull-requests/:prId/diff/files/:filePath', () => {
    const combinedDiff = [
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

    it('returns extracted file diff as JSON on success', async () => {
        (mockSvc.getDiff as ReturnType<typeof vi.fn>).mockResolvedValue(combinedDiff);
        const res = await fetch(originPullRequestsUrl(`/42/diff/files/${encodeURIComponent('src/foo.ts')}`, REPO_ID));
        expect(res.status).toBe(200);
        const body = await res.json() as { diff: string };
        expect(body.diff).toContain('diff --git a/src/foo.ts b/src/foo.ts');
        expect(body.diff).toContain('+added');
        expect(body.diff).not.toContain('src/bar.ts');
    });

    it('returns empty diff when file not found in combined diff', async () => {
        (mockSvc.getDiff as ReturnType<typeof vi.fn>).mockResolvedValue(combinedDiff);
        const res = await fetch(originPullRequestsUrl(`/42/diff/files/${encodeURIComponent('src/missing.ts')}`, REPO_ID));
        expect(res.status).toBe(200);
        const body = await res.json() as { diff: string };
        expect(body.diff).toBe('');
    });

    it('returns empty diff when getDiff is not implemented', async () => {
        const svcWithoutDiff = { ...mockSvc };
        delete (svcWithoutDiff as any).getDiff;
        (ProviderFactory.createPullRequestsService as ReturnType<typeof vi.fn>).mockResolvedValue(svcWithoutDiff);

        const res = await fetch(originPullRequestsUrl(`/42/diff/files/${encodeURIComponent('src/foo.ts')}`, REPO_ID));
        expect(res.status).toBe(200);
        const body = await res.json() as { diff: string };
        expect(body.diff).toBe('');
    });

    it('returns 404 when repo not found', async () => {
        mockResolveRepo.mockResolvedValueOnce(null);
        const res = await fetch(originPullRequestsUrl(`/42/diff/files/${encodeURIComponent('src/foo.ts')}`, 'unknown'));
        expect(res.status).toBe(404);
    });

    it('returns 401 when unconfigured', async () => {
        (ProviderFactory.createPullRequestsService as ReturnType<typeof vi.fn>).mockResolvedValue(null);
        const res = await fetch(originPullRequestsUrl(`/42/diff/files/${encodeURIComponent('src/foo.ts')}`, REPO_ID));
        expect(res.status).toBe(401);
        const body = await res.json() as { error: string };
        expect(body.error).toBe('unconfigured');
    });

    it('returns 401 with no-ado-credentials when ADO az CLI fails', async () => {
        (ProviderFactory.createPullRequestsService as ReturnType<typeof vi.fn>).mockResolvedValue({ error: 'no-ado-credentials' });
        const res = await fetch(originPullRequestsUrl(`/42/diff/files/${encodeURIComponent('src/foo.ts')}`, REPO_ID));
        expect(res.status).toBe(401);
        const body = await res.json() as { error: string };
        expect(body.error).toBe('no-ado-credentials');
    });

    it('returns 500 on unexpected error', async () => {
        (mockSvc.getDiff as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('network'));
        const res = await fetch(originPullRequestsUrl(`/42/diff/files/${encodeURIComponent('src/foo.ts')}`, REPO_ID));
        expect(res.status).toBe(500);
    });

    it.each([false, true])('returns exact quoted rename bytes with fullContext=%s', async fullContext => {
        const quotedPatch = [
            'diff --git "a/old\\tname.ts" "b/new\\tname.ts"',
            'similarity index 80%',
            'rename from "old\\tname.ts"',
            'rename to "new\\tname.ts"',
            '--- "a/old\\tname.ts"',
            '+++ "b/new\\tname.ts"',
            '@@ -1 +1 @@',
            '-old',
            '+new',
            '',
        ].join('\n');
        (mockSvc.getDiff as ReturnType<typeof vi.fn>).mockResolvedValue(quotedPatch + combinedDiff);
        const suffix = fullContext ? '?fullContext=true' : '';
        const res = await fetch(originPullRequestsUrl(`/42/diff/files/${encodeURIComponent('new\tname.ts')}${suffix}`, REPO_ID));
        expect(res.status).toBe(200);
        const body = await res.json() as { diff: string; fullContextUnavailable?: boolean };
        expect(body.diff).toBe(quotedPatch);
        expect(body.fullContextUnavailable).toBe(fullContext ? true : undefined);

        const oldPath = await fetch(originPullRequestsUrl(`/42/diff/files/${encodeURIComponent('old\tname.ts')}`, REPO_ID));
        expect(await oldPath.json()).toEqual({ diff: '' });
    });

    it('keeps binary and mode-only per-file patch bytes', async () => {
        const binary = 'diff --git a/image b/image\nBinary files a/image and b/image differ\n';
        const mode = 'diff --git a/script b/script\nold mode 100644\nnew mode 100755\n';
        (mockSvc.getDiff as ReturnType<typeof vi.fn>).mockResolvedValue(binary + mode);
        for (const [file, diff] of [['image', binary], ['script', mode]]) {
            const res = await fetch(originPullRequestsUrl(`/42/diff/files/${file}`, REPO_ID));
            expect(res.status).toBe(200);
            expect(await res.json()).toEqual({ diff });
        }
    });

    it('reports missing native processing rather than returning an empty file patch', async () => {
        (mockSvc.getDiff as ReturnType<typeof vi.fn>).mockResolvedValue(combinedDiff);
        vi.mocked(loadNativeGit).mockImplementationOnce(() => {
            throw new NativeAddonLoadError('Rebuild with npm run build:native -w packages/coc-native');
        });
        const res = await fetch(originPullRequestsUrl(`/42/diff/files/src/foo.ts`, REPO_ID));
        expect(res.status).toBe(500);
        expect(await res.text()).toContain('npm run build:native');
    });

    it('decodes URL-encoded file paths', async () => {
        const diffWithSpaces = 'diff --git a/path with spaces/file.ts b/path with spaces/file.ts\n--- a/path with spaces/file.ts\n+++ b/path with spaces/file.ts\n@@ -1 +1 @@\n-old\n+new\n';
        (mockSvc.getDiff as ReturnType<typeof vi.fn>).mockResolvedValue(diffWithSpaces);
        const res = await fetch(originPullRequestsUrl(`/42/diff/files/${encodeURIComponent('path with spaces/file.ts')}`, REPO_ID));
        expect(res.status).toBe(200);
        const body = await res.json() as { diff: string };
        expect(body.diff).toContain('path with spaces/file.ts');
    });
});

// ── GET /api/origins/:originId/pull-requests/:prId/diff/files/:path?fullContext=true (AC-02) ──

describe('GET .../diff/files/:path?fullContext=true (AC-02)', () => {
    const combinedDiff = [
        'diff --git a/src/foo.ts b/src/foo.ts',
        '--- a/src/foo.ts',
        '+++ b/src/foo.ts',
        '@@ -1,3 +1,4 @@',
        ' line1',
        '+added',
    ].join('\n');

    beforeEach(() => {
        (mockSvc.getDiff as ReturnType<typeof vi.fn>).mockResolvedValue(combinedDiff);
    });

    it('without ?fullContext: returns normal diff, no fullContextUnavailable field', async () => {
        const res = await fetch(originPullRequestsUrl(`/42/diff/files/${encodeURIComponent('src/foo.ts')}`, REPO_ID));
        expect(res.status).toBe(200);
        const body = await res.json() as { diff: string; fullContextUnavailable?: boolean };
        expect(body.diff).toContain('diff --git a/src/foo.ts');
        expect(body.fullContextUnavailable).toBeUndefined();
    });

    it('with ?fullContext=true and no cached PR detail: returns hunk diff with fullContextUnavailable=true', async () => {
        // No prior GET /pull-requests/42 call, so prDetailCache is empty
        const res = await fetch(originPullRequestsUrl(`/42/diff/files/${encodeURIComponent('src/foo.ts')}?fullContext=true`, REPO_ID));
        expect(res.status).toBe(200);
        const body = await res.json() as { diff: string; fullContextUnavailable: boolean };
        expect(body.fullContextUnavailable).toBe(true);
        // Should still include the hunk diff as fallback
        expect(body.diff).toContain('diff --git a/src/foo.ts');
        expect(mockSvc.getPullRequest).toHaveBeenCalledWith(REPO_ID, '42');
    });

    it('with ?fullContext=true and cached PR detail missing SHAs: returns fullContextUnavailable=true', async () => {
        // Warm the PR detail cache (mockPr has no baseSha/headSha)
        await fetch(originPullRequestsUrl(`/42`, REPO_ID));

        const res = await fetch(originPullRequestsUrl(`/42/diff/files/${encodeURIComponent('src/foo.ts')}?fullContext=true`, REPO_ID));
        expect(res.status).toBe(200);
        const body = await res.json() as { diff: string; fullContextUnavailable: boolean };
        expect(body.fullContextUnavailable).toBe(true);
        // Fallback hunk diff still returned
        expect(body.diff).toContain('diff --git a/src/foo.ts');
    });

    it('with ?fullContext=true and cached PR detail has SHAs but git fails: returns fullContextUnavailable=true', async () => {
        // Override getPullRequest to return a PR with SHAs
        const prWithShas = { ...mockPr, headSha: 'deadbeef111', baseSha: 'cafebabe222' };
        (mockSvc.getPullRequest as ReturnType<typeof vi.fn>).mockResolvedValue(prWithShas);

        // Warm the PR detail cache with SHAs
        await fetch(originPullRequestsUrl(`/42`, REPO_ID));

        // The placeholder path is not a Git repo, so local full-context rendering fails.
        const res = await fetch(originPullRequestsUrl(`/42/diff/files/${encodeURIComponent('src/foo.ts')}?fullContext=true`, REPO_ID));
        expect(res.status).toBe(200);
        const body = await res.json() as { diff: string; fullContextUnavailable: boolean };
        expect(body.fullContextUnavailable).toBe(true);
        expect(body.diff).toContain('diff --git a/src/foo.ts');
    });

    it('with ?fullContext=true and PR detail fetch fails: returns hunk diff fallback', async () => {
        (mockSvc.getPullRequest as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('detail unavailable'));

        const res = await fetch(originPullRequestsUrl(`/42/diff/files/${encodeURIComponent('src/foo.ts')}?fullContext=true`, REPO_ID));
        expect(res.status).toBe(200);
        const body = await res.json() as { diff: string; fullContextUnavailable: boolean; fullContextUnavailableReason?: string };
        expect(body.fullContextUnavailable).toBe(true);
        expect(body.fullContextUnavailableReason).toBe('pr-detail-unavailable');
        expect(body.diff).toContain('diff --git a/src/foo.ts');
    });

    it('with ?fullContext=true fetches a missing PR head commit and returns full context', async () => {
        const remotePath = path.join(tmpDir, 'remote.git');
        const sourcePath = path.join(tmpDir, 'source');
        const localPath = path.join(tmpDir, 'local');

        fs.mkdirSync(sourcePath, { recursive: true });
        await initGitRepo(sourcePath);
        const baseSha = await writeAndCommitFile(
            sourcePath,
            'src/foo.ts',
            ['line1', 'line2', 'line3', 'line4', 'line5', ''].join('\n'),
            'base',
        );
        await git(sourcePath, ['clone', '--bare', sourcePath, remotePath]);
        await git(tmpDir, ['clone', remotePath, localPath]);
        await git(localPath, ['rev-parse', `${baseSha}^{commit}`]);

        await git(sourcePath, ['checkout', '-b', 'feature/full-context']);
        const headSha = await writeAndCommitFile(
            sourcePath,
            'src/foo.ts',
            ['line1', 'line2 changed', 'line3', 'line4', 'line5', ''].join('\n'),
            'feature',
        );
        await git(sourcePath, ['push', remotePath, 'feature/full-context']);

        await expect(execFileAsync('git', ['rev-parse', `${headSha}^{commit}`], { cwd: localPath, encoding: 'utf-8' })).rejects.toThrow();

        mockResolveRepo.mockResolvedValueOnce({
            ...mockRepoInfo,
            localPath,
            remoteUrl: remotePath,
        });
        (mockSvc.getPullRequest as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
            ...mockPr,
            baseSha,
            headSha,
            sourceBranch: 'feature/full-context',
            targetBranch: 'main',
        });

        const localOriginId = resolveCanonicalOriginId({ workspaceId: REPO_ID, remoteUrl: remotePath });
        const res = await fetch(originPullRequestsUrl(`/42/diff/files/${encodeURIComponent('src/foo.ts')}?fullContext=true`, REPO_ID, localOriginId));
        expect(res.status).toBe(200);
        const body = await res.json() as { diff: string; fullContextUnavailable: boolean; fullContextUnavailableReason?: string };
        expect(body.fullContextUnavailable).toBe(false);
        expect(body.fullContextUnavailableReason).toBeUndefined();
        expect(body.diff).toContain('@@ -1,5 +1,5 @@');
        expect(body.diff).toContain('-line2');
        expect(body.diff).toContain('+line2 changed');
        expect(body.diff).toContain(' line5');
        expect(mockSvc.getPullRequest).toHaveBeenCalledWith(REPO_ID, '42');
        // #1 regression: local git is the source of truth for full context, so the
        // whole-PR combined diff is never fetched from the provider on this path.
        expect(mockSvc.getDiff).not.toHaveBeenCalled();
        await git(localPath, ['rev-parse', `${headSha}^{commit}`]);
        expect(await git(localPath, ['branch', '--show-current'])).toBe('main');
        expect(await git(localPath, ['status', '--porcelain'])).toBe('');
    });

    it('with ?fullContext=true and no localPath: falls back to combined diff with missing-local-path', async () => {
        const prWithShas = { ...mockPr, headSha: 'deadbeef111', baseSha: 'cafebabe222' };
        (mockSvc.getPullRequest as ReturnType<typeof vi.fn>).mockResolvedValue(prWithShas);
        // Repo without a local clone: full context can't be produced from git.
        mockResolveRepo.mockResolvedValueOnce({ ...mockRepoInfo, localPath: undefined });

        const res = await fetch(originPullRequestsUrl(`/42/diff/files/${encodeURIComponent('src/foo.ts')}?fullContext=true`, REPO_ID));
        expect(res.status).toBe(200);
        const body = await res.json() as { diff: string; fullContextUnavailable: boolean; fullContextUnavailableReason?: string };
        expect(body.fullContextUnavailable).toBe(true);
        expect(body.fullContextUnavailableReason).toBe('missing-local-path');
        // Fallback path DOES compute the combined diff.
        expect(body.diff).toContain('diff --git a/src/foo.ts');
        expect(mockSvc.getDiff).toHaveBeenCalledTimes(1);
    });
});

describe('GET /api/origins/:originId/pull-requests/:prId/files/:path/content', () => {
    const baseSha = '1111111111111111111111111111111111111111';
    const headSha = '2222222222222222222222222222222222222222';
    const providerDiff = [
        'diff --git a/src/foo.ts b/src/foo.ts',
        '--- a/src/foo.ts',
        '+++ b/src/foo.ts',
        '@@ -1 +1 @@',
        '-base',
        '+head',
    ].join('\n');

    it('uses the selected clone and the provider file API as fallback', async () => {
        const repoPath = path.join(tmpDir, 'content-clone');
        fs.mkdirSync(repoPath, { recursive: true });
        await initGitRepo(repoPath);
        const getFileBytes = vi.fn(async (_repo: string, _file: string, sha: string) => Buffer.from(sha === baseSha ? 'base\r\n' : 'head\r\n'));
        (mockSvc as { getFileBytes?: unknown }).getFileBytes = getFileBytes;
        (mockSvc.getPullRequest as ReturnType<typeof vi.fn>).mockResolvedValue({ ...mockPr, baseSha, headSha });
        (mockSvc.getDiff as ReturnType<typeof vi.fn>).mockResolvedValue(providerDiff);
        mockResolveRepo.mockResolvedValue({ ...mockRepoInfo, localPath: repoPath });

        const res = await fetch(originPullRequestsUrl(`/42/files/${encodeURIComponent('src/foo.ts')}/content`));
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({
            path: 'src/foo.ts',
            base: { content: 'base\r\n', ref: baseSha, exists: true },
            head: { content: 'head\r\n', ref: headSha, exists: true },
            binary: false,
            tooLarge: false,
        });
        expect(getFileBytes).toHaveBeenCalledTimes(2);
        expect(getFileBytes).toHaveBeenCalledWith(REPO_ID, 'src/foo.ts', baseSha);
        expect(mockResolveRepo).toHaveBeenCalledWith(REPO_ID);
    });

    it('returns a typed failure when local objects and provider content are unavailable', async () => {
        const repoPath = path.join(tmpDir, 'content-failure-clone');
        fs.mkdirSync(repoPath, { recursive: true });
        await initGitRepo(repoPath);
        (mockSvc as { getFileBytes?: unknown }).getFileBytes = vi.fn(async () => {
            throw new Error('404 Not Found');
        });
        (mockSvc.getPullRequest as ReturnType<typeof vi.fn>).mockResolvedValue({ ...mockPr, baseSha, headSha });
        (mockSvc.getDiff as ReturnType<typeof vi.fn>).mockResolvedValue(providerDiff);
        mockResolveRepo.mockResolvedValue({ ...mockRepoInfo, localPath: repoPath });

        const res = await fetch(originPullRequestsUrl(`/42/files/${encodeURIComponent('src/foo.ts')}/content`));
        expect(res.status).toBe(502);
        expect(await res.json()).toMatchObject({
            code: 'content-unavailable',
            error: expect.stringContaining('404 Not Found'),
        });
    });
});

// ── dedupePrFetch (in-flight git-fetch dedupe) ────────────────────────────────

describe('dedupePrFetch', () => {
    it('shares one in-flight run for concurrent callers with the same key', async () => {
        let calls = 0;
        let resolveRun!: (v: boolean) => void;
        const run = () => {
            calls++;
            return new Promise<boolean>(resolve => { resolveRun = resolve; });
        };

        const p1 = dedupePrFetch('/tmp/local:headsha', run);
        const p2 = dedupePrFetch('/tmp/local:headsha', run);

        // Both callers observe the same in-flight promise; the underlying fetch
        // (the real one being `git fetch`) runs exactly once.
        expect(p2).toBe(p1);
        expect(calls).toBe(1);

        resolveRun(true);
        await expect(p1).resolves.toBe(true);
        await expect(p2).resolves.toBe(true);
    });

    it('starts a fresh run once the previous one settles', async () => {
        let calls = 0;
        const run = () => { calls++; return Promise.resolve(true); };

        await dedupePrFetch('/tmp/local:headsha', run);
        expect(calls).toBe(1);

        // Key freed after settle → next caller runs again.
        await dedupePrFetch('/tmp/local:headsha', run);
        expect(calls).toBe(2);
    });

    it('does not share runs across different keys', async () => {
        let calls = 0;
        let resolveA!: (v: boolean) => void;
        let resolveB!: (v: boolean) => void;
        const runA = () => { calls++; return new Promise<boolean>(r => { resolveA = r; }); };
        const runB = () => { calls++; return new Promise<boolean>(r => { resolveB = r; }); };

        const pa = dedupePrFetch('/tmp/local:sha-a', runA);
        const pb = dedupePrFetch('/tmp/local:sha-b', runB);
        expect(pb).not.toBe(pa);
        expect(calls).toBe(2);

        resolveA(true);
        resolveB(false);
        await expect(pa).resolves.toBe(true);
        await expect(pb).resolves.toBe(false);
    });

    it('lets a failing run reject the caller and still frees the key', async () => {
        let calls = 0;
        const boom = () => { calls++; return Promise.reject(new Error('fetch failed')); };

        await expect(dedupePrFetch('/tmp/local:bad', boom)).rejects.toThrow('fetch failed');
        // Cleanup runs on the failure path too, so the next caller is not stuck
        // sharing a promise that already settled.
        await expect(dedupePrFetch('/tmp/local:bad', boom)).rejects.toThrow('fetch failed');
        expect(calls).toBe(2);
    });

    // The cleanup used to be a bare `promise.finally(...)`, whose return value
    // -- a *new* promise settling the same way -- nobody held. A rejecting fetch
    // therefore surfaced as an unhandled rejection even though the caller
    // handled the promise it got back, and vitest failed the whole shard with
    // "Unhandled Rejection" while every test in the file passed.
    it('does not leak an unhandled rejection when the run fails', async () => {
        const seen: unknown[] = [];
        const onUnhandled = (reason: unknown) => seen.push(reason);
        process.on('unhandledRejection', onUnhandled);
        try {
            await expect(
                dedupePrFetch('/tmp/local:unhandled', () => Promise.reject(new Error('fetch failed'))),
            ).rejects.toThrow('fetch failed');
            // Node reports an unhandled rejection after the microtask queue
            // drains, so give it a macrotask turn to arrive.
            await new Promise(resolve => setTimeout(resolve, 0));
        } finally {
            process.off('unhandledRejection', onUnhandled);
        }
        expect(seen).toEqual([]);
    });
});

// ── View-open warm-up of PR commits ──────────────────────────────────────────

describe('PR detail view-open warm-up', () => {
    it('fetches missing PR commits into the local clone on GET detail (best-effort)', async () => {
        const remotePath = path.join(tmpDir, 'warm-remote.git');
        const sourcePath = path.join(tmpDir, 'warm-source');
        const localPath = path.join(tmpDir, 'warm-local');

        fs.mkdirSync(sourcePath, { recursive: true });
        await initGitRepo(sourcePath);
        const baseSha = await writeAndCommitFile(sourcePath, 'src/foo.ts', ['a', ''].join('\n'), 'base');
        await git(sourcePath, ['clone', '--bare', sourcePath, remotePath]);
        await git(tmpDir, ['clone', remotePath, localPath]);

        await git(sourcePath, ['checkout', '-b', 'feature/warm']);
        const headSha = await writeAndCommitFile(sourcePath, 'src/foo.ts', ['a changed', ''].join('\n'), 'feature');
        await git(sourcePath, ['push', remotePath, 'feature/warm']);

        // Head commit is not present in the local clone yet.
        await expect(execFileAsync('git', ['rev-parse', `${headSha}^{commit}`], { cwd: localPath, encoding: 'utf-8' })).rejects.toThrow();

        mockResolveRepo.mockResolvedValueOnce({ ...mockRepoInfo, localPath, remoteUrl: remotePath });
        (mockSvc.getPullRequest as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
            ...mockPr,
            baseSha,
            headSha,
            sourceBranch: 'feature/warm',
            targetBranch: 'main',
        });

        const localOriginId = resolveCanonicalOriginId({ workspaceId: REPO_ID, remoteUrl: remotePath });
        const res = await fetch(originPullRequestsUrl('/42', REPO_ID, localOriginId));
        expect(res.status).toBe(200);

        // Warm-up is fire-and-forget; poll until the commit lands locally.
        const deadline = Date.now() + 15_000;
        let present = false;
        while (Date.now() < deadline) {
            try {
                await git(localPath, ['rev-parse', `${headSha}^{commit}`]);
                present = true;
                break;
            } catch {
                await new Promise(r => setTimeout(r, 100));
            }
        }
        expect(present).toBe(true);
        // Warm-up must not touch the checked-out branch or working tree.
        expect(await git(localPath, ['branch', '--show-current'])).toBe('main');
        expect(await git(localPath, ['status', '--porcelain'])).toBe('');
    });
});

// ── Current provider patch transport ──────────────────────────────────────────

describe('PR patch freshness and workspace isolation', () => {
    const patch = (value: string) => [
        'diff --git a/file.txt b/file.txt',
        '--- a/file.txt',
        '+++ b/file.txt',
        '@@ -1 +1 @@',
        '-old',
        `+${value}`,
        '',
    ].join('\n');

    it('refreshes combined and per-file patches when the base moves with an unchanged head', async () => {
        const repoPath = path.join(tmpDir, 'patch-base-change');
        fs.mkdirSync(repoPath);
        await initGitRepo(repoPath);
        const oldBase = await writeAndCommitFile(repoPath, 'file.txt', 'base\n', 'base');
        const newBase = await writeAndCommitFile(repoPath, 'file.txt', 'base\nfirst\n', 'advance base');
        const head = await writeAndCommitFile(repoPath, 'file.txt', 'base\nfirst\nsecond\n', 'head');
        const oldPatch = await git(repoPath, ['diff', oldBase, head]);
        const newPatch = await git(repoPath, ['diff', newBase, head]);
        (mockSvc.getPullRequest as ReturnType<typeof vi.fn>)
            .mockResolvedValueOnce({ ...mockPr, baseSha: oldBase, headSha: head })
            .mockResolvedValue({ ...mockPr, baseSha: newBase, headSha: head });
        (mockSvc.getDiff as ReturnType<typeof vi.fn>)
            .mockResolvedValueOnce(oldPatch).mockResolvedValue(newPatch);

        const first = await fetch(originPullRequestsUrl('/42/diff', REPO_ID));
        expect(await first.text()).toBe(oldPatch);
        const second = await fetch(originPullRequestsUrl('/42/diff', REPO_ID));
        expect(await second.text()).toBe(newPatch);
        const file = await fetch(originPullRequestsUrl('/42/diff/files/file.txt', REPO_ID));
        expect(file.status).toBe(200);
        expect((await file.json()).diff).toBe(newPatch);
        expect(mockSvc.getDiff).toHaveBeenCalledTimes(3);
    });

    it.each([
        ['stable revisions', { ...mockPr, baseSha: 'base', headSha: 'head' }],
        ['missing revisions', mockPr],
    ])('reads current bytes with %s and preserves trailing newlines', async (_name, pr) => {
        (mockSvc.getPullRequest as ReturnType<typeof vi.fn>).mockResolvedValue(pr);
        (mockSvc.getDiff as ReturnType<typeof vi.fn>)
            .mockResolvedValueOnce(patch('first'))
            .mockResolvedValueOnce(patch('second'))
            .mockResolvedValueOnce('');
        const first = await fetch(originPullRequestsUrl('/42/diff', REPO_ID));
        expect(await first.text()).toBe(patch('first'));
        const file = await fetch(originPullRequestsUrl('/42/diff/files/file.txt', REPO_ID));
        expect((await file.json()).diff).toBe(patch('second'));
        const empty = await fetch(originPullRequestsUrl('/42/diff', REPO_ID));
        expect(await empty.text()).toBe('');
        expect(mockSvc.getDiff).toHaveBeenCalledTimes(3);
        expect(mockSvc.getPullRequest).not.toHaveBeenCalled();
    });

    it('exposes a provider failure after success and retries fresh data', async () => {
        (mockSvc.getDiff as ReturnType<typeof vi.fn>)
            .mockResolvedValueOnce(patch('first'))
            .mockRejectedValueOnce(new Error('provider unavailable'))
            .mockResolvedValueOnce(patch('recovered'));
        const first = await fetch(originPullRequestsUrl('/42/diff', REPO_ID));
        expect(await first.text()).toBe(patch('first'));
        const failed = await fetch(originPullRequestsUrl('/42/diff/files/file.txt', REPO_ID));
        expect(failed.status).toBe(500);
        const recovered = await fetch(originPullRequestsUrl('/42/diff/files/file.txt', REPO_ID));
        expect((await recovered.json()).diff).toBe(patch('recovered'));
    });

    it('fetches current fallback hunks with unchanged revision metadata', async () => {
        mockResolveRepo.mockResolvedValue({ ...mockRepoInfo, localPath: undefined });
        (mockSvc.getPullRequest as ReturnType<typeof vi.fn>)
            .mockResolvedValue({ ...mockPr, baseSha: 'base', headSha: 'head' });
        (mockSvc.getDiff as ReturnType<typeof vi.fn>)
            .mockResolvedValueOnce(patch('first')).mockResolvedValueOnce(patch('second'));
        for (const value of ['first', 'second']) {
            const res = await fetch(originPullRequestsUrl('/42/diff/files/file.txt?fullContext=true', REPO_ID));
            expect(res.status).toBe(200);
            expect(await res.json()).toEqual({
                diff: patch(value),
                fullContextUnavailable: true,
                fullContextUnavailableReason: 'missing-local-path',
            });
        }
        expect(mockSvc.getPullRequest).toHaveBeenCalledTimes(2);
        expect(mockSvc.getDiff).toHaveBeenCalledTimes(2);
    });

    it('does not install an older pending transport result over newer bytes', async () => {
        let release!: (value: string) => void;
        let started!: () => void;
        const pending = new Promise<string>(resolve => { release = resolve; });
        const fetching = new Promise<void>(resolve => { started = resolve; });
        (mockSvc.getDiff as ReturnType<typeof vi.fn>)
            .mockImplementationOnce(() => { started(); return pending; })
            .mockResolvedValue(patch('current'));
        const oldRequest = fetch(originPullRequestsUrl('/42/diff', REPO_ID));
        await fetching;
        try {
            const current = await fetch(originPullRequestsUrl('/42/diff/files/file.txt', REPO_ID));
            expect((await current.json()).diff).toBe(patch('current'));
        } finally {
            release(patch('old'));
        }
        expect(await (await oldRequest).text()).toBe(patch('old'));
        const next = await fetch(originPullRequestsUrl('/42/diff', REPO_ID));
        expect(await next.text()).toBe(patch('current'));
        expect(mockSvc.getDiff).toHaveBeenCalledTimes(3);
    });

    it('does not reuse an earlier per-file result when native loading fails', async () => {
        (mockSvc.getDiff as ReturnType<typeof vi.fn>).mockResolvedValue(patch('first'));
        const first = await fetch(originPullRequestsUrl('/42/diff/files/file.txt', REPO_ID));
        expect((await first.json()).diff).toBe(patch('first'));
        vi.mocked(loadNativeGit).mockImplementationOnce(() => {
            throw new NativeAddonLoadError('Rebuild with npm run build:native -w packages/coc-native');
        });
        const failed = await fetch(originPullRequestsUrl('/42/diff/files/file.txt', REPO_ID));
        expect(failed.status).toBe(500);
        expect(await failed.text()).toContain('npm run build:native');
    });

    it.each([
        ['same-origin clones', REMOTE_URL],
        ['distinct repositories', 'https://github.com/org/other.git'],
        ['distinct hosts', 'https://enterprise.example/org/repo.git'],
    ])('routes concurrent and later requests through their selected transport for %s', async (_name, remote) => {
        const cloneId = 'repo-other';
        const origin = resolveCanonicalOriginId({ workspaceId: cloneId, remoteUrl: remote });
        mockResolveRepo.mockImplementation(async (repoId: string) => ({
            ...makeMockRepoInfo(repoId, repoId === cloneId ? remote : REMOTE_URL),
            localPath: path.join(tmpDir, repoId),
        }));
        (ProviderFactory.createPullRequestsService as ReturnType<typeof vi.fn>)
            .mockImplementation(async (remoteUrl: string) => ({
                ...mockSvc,
                getDiff: async (repoId: string) => {
                    expect(remoteUrl).toBe(repoId === cloneId ? remote : REMOTE_URL);
                    return patch(repoId);
                },
            }));
        for (let attempt = 0; attempt < 2; attempt++) {
            const [first, second] = await Promise.all([
                fetch(originPullRequestsUrl('/42/diff', REPO_ID)),
                fetch(originPullRequestsUrl('/42/diff/files/file.txt', cloneId, origin)),
            ]);
            expect(first.status).toBe(200);
            expect(second.status).toBe(200);
            expect(await first.text()).toBe(patch(REPO_ID));
            expect((await second.json()).diff).toBe(patch(cloneId));
        }
    });
});

// ── PullRequestService checks action ─────────────────────────────

describe('PullRequestService checks action', () => {
    it('returns checks array on success', async () => {
        const res = await readSub('checks', REPO_ID);
        expect(res.status).toBe(200);
        const body = await res.json() as { checks: Array<{ id: string; name: string; status: string; source: string }> };
        expect(Array.isArray(body.checks)).toBe(true);
        expect(body.checks).toHaveLength(1);
        expect(body.checks[0].id).toBe('check-1');
        expect(body.checks[0].name).toBe('build');
        expect(body.checks[0].status).toBe('success');
        expect(body.checks[0].source).toBe('check');
    });

    it('returns empty array when getChecks is not implemented', async () => {
        const svcWithoutChecks = { ...mockSvc };
        delete (svcWithoutChecks as any).getChecks;
        (ProviderFactory.createPullRequestsService as ReturnType<typeof vi.fn>).mockResolvedValue(svcWithoutChecks);

        const res = await readSub('checks', REPO_ID);
        expect(res.status).toBe(200);
        const body = await res.json() as { checks: unknown[] };
        expect(body.checks).toEqual([]);
    });

    it('returns 404 when repo not found', async () => {
        mockResolveRepo.mockResolvedValueOnce(null);
        const res = await readSub('checks', 'unknown');
        expect(res.status).toBe(404);
    });

    it('returns 401 when unconfigured', async () => {
        (ProviderFactory.createPullRequestsService as ReturnType<typeof vi.fn>).mockResolvedValue(null);
        const res = await readSub('checks', REPO_ID);
        expect(res.status).toBe(401);
        const body = await res.json() as { error: string };
        expect(body.error).toBe('unconfigured');
    });

    it('returns 401 with no-ado-credentials when ADO az CLI fails', async () => {
        (ProviderFactory.createPullRequestsService as ReturnType<typeof vi.fn>).mockResolvedValue({ error: 'no-ado-credentials' });
        const res = await readSub('checks', REPO_ID);
        expect(res.status).toBe(401);
        const body = await res.json() as { error: string };
        expect(body.error).toBe('no-ado-credentials');
    });

    it('returns 500 on unexpected error', async () => {
        (mockSvc.getChecks as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('network'));
        const res = await readSub('checks', REPO_ID);
        expect(res.status).toBe(500);
    });
});

// ── threads cache tests ───────────────────────────────────────────────────────

describe('threads cache (PullRequestService threads action)', () => {
    it('cache miss calls provider', async () => {
        const res = await readSub('threads', REPO_ID);
        expect(res.status).toBe(200);
        expect(mockSvc.getThreads).toHaveBeenCalledTimes(1);
    });

    it('cache hit does not call provider', async () => {
        await readSub('threads', REPO_ID);
        expect(mockSvc.getThreads).toHaveBeenCalledTimes(1);

        const res2 = await readSub('threads', REPO_ID);
        expect(res2.status).toBe(200);
        const body = await res2.json() as { threads: unknown[] };
        expect(body.threads).toHaveLength(1);
        expect(mockSvc.getThreads).toHaveBeenCalledTimes(1);
    });

    it('shares thread cache entries across same-origin repo ids', async () => {
        const cloneRepoId = 'repo-clone-same-origin';
        mockResolveRepo.mockImplementation(async (repoId: string) => makeMockRepoInfo(repoId, REMOTE_URL));
        (mockSvc.getThreads as ReturnType<typeof vi.fn>).mockImplementation(async (repoId: string) => [
            { ...mockThread, id: repoId === cloneRepoId ? 2 : 1 },
        ]);

        await readSub('threads', REPO_ID);
        const res = await readSub('threads', cloneRepoId);
        const body = await res.json() as { threads: Array<{ id: number }> };

        expect(res.status).toBe(200);
        expect(body.threads[0].id).toBe(1);
        expect(mockSvc.getThreads).toHaveBeenCalledTimes(1);
    });

    it('expired TTL refetches from provider', async () => {
        vi.useFakeTimers();
        try {
            await readSub('threads', REPO_ID);
            expect(mockSvc.getThreads).toHaveBeenCalledTimes(1);

            vi.advanceTimersByTime(11 * 60 * 1000); // 11 minutes

            await readSub('threads', REPO_ID);
            // A stale entry is served while the refresh runs in the background.
            await vi.waitFor(() => expect(mockSvc.getThreads).toHaveBeenCalledTimes(2));
        } finally {
            vi.useRealTimers();
        }
    });

    it('force=true on PR detail evicts threads cache', async () => {
        await readSub('threads', REPO_ID);
        expect(mockSvc.getThreads).toHaveBeenCalledTimes(1);

        // Force-refresh the detail endpoint
        await fetch(originPullRequestsUrl(`/42?force=true`, REPO_ID));

        // Next threads call must hit upstream again
        await readSub('threads', REPO_ID);
        expect(mockSvc.getThreads).toHaveBeenCalledTimes(2);
    });
});

// ── commits cache tests ───────────────────────────────────────────────────────

describe('commits cache (PullRequestService commits action)', () => {
    it('cache miss calls provider', async () => {
        const res = await readSub('commits', REPO_ID);
        expect(res.status).toBe(200);
        expect(mockSvc.getCommits).toHaveBeenCalledTimes(1);
    });

    it('cache hit does not call provider', async () => {
        await readSub('commits', REPO_ID);
        expect(mockSvc.getCommits).toHaveBeenCalledTimes(1);

        const res2 = await readSub('commits', REPO_ID);
        expect(res2.status).toBe(200);
        const body = await res2.json() as { commits: unknown[] };
        expect(body.commits).toHaveLength(1);
        expect(mockSvc.getCommits).toHaveBeenCalledTimes(1);
    });

    it('expired TTL refetches from provider', async () => {
        vi.useFakeTimers();
        try {
            await readSub('commits', REPO_ID);
            expect(mockSvc.getCommits).toHaveBeenCalledTimes(1);

            vi.advanceTimersByTime(31 * 60 * 1000); // 31 minutes

            await readSub('commits', REPO_ID);
            // A stale entry is served while the refresh runs in the background.
            await vi.waitFor(() => expect(mockSvc.getCommits).toHaveBeenCalledTimes(2));
        } finally {
            vi.useRealTimers();
        }
    });

    it('force=true on PR detail evicts commits cache', async () => {
        await readSub('commits', REPO_ID);
        expect(mockSvc.getCommits).toHaveBeenCalledTimes(1);

        await fetch(originPullRequestsUrl(`/42?force=true`, REPO_ID));

        await readSub('commits', REPO_ID);
        expect(mockSvc.getCommits).toHaveBeenCalledTimes(2);
    });
});

// ── reviewers cache tests ─────────────────────────────────────────────────────

describe('reviewers cache (PullRequestService reviewers action)', () => {
    it('cache miss calls provider', async () => {
        const res = await readSub('reviewers', REPO_ID);
        expect(res.status).toBe(200);
        expect(mockSvc.getReviewers).toHaveBeenCalledTimes(1);
    });

    it('cache hit does not call provider', async () => {
        await readSub('reviewers', REPO_ID);
        expect(mockSvc.getReviewers).toHaveBeenCalledTimes(1);

        const res2 = await readSub('reviewers', REPO_ID);
        expect(res2.status).toBe(200);
        const body = await res2.json() as { reviewers: unknown[] };
        expect(body.reviewers).toHaveLength(1);
        expect(mockSvc.getReviewers).toHaveBeenCalledTimes(1);
    });

    it('expired TTL refetches from provider', async () => {
        vi.useFakeTimers();
        try {
            await readSub('reviewers', REPO_ID);
            expect(mockSvc.getReviewers).toHaveBeenCalledTimes(1);

            vi.advanceTimersByTime(31 * 60 * 1000); // 31 minutes

            await readSub('reviewers', REPO_ID);
            // A stale entry is served while the refresh runs in the background.
            await vi.waitFor(() => expect(mockSvc.getReviewers).toHaveBeenCalledTimes(2));
        } finally {
            vi.useRealTimers();
        }
    });

    it('force=true on PR detail evicts reviewers cache', async () => {
        await readSub('reviewers', REPO_ID);
        expect(mockSvc.getReviewers).toHaveBeenCalledTimes(1);

        await fetch(originPullRequestsUrl(`/42?force=true`, REPO_ID));

        await readSub('reviewers', REPO_ID);
        expect(mockSvc.getReviewers).toHaveBeenCalledTimes(2);
    });

    it('force=true on the reviewers endpoint itself bypasses the cache', async () => {
        await readSub('reviewers', REPO_ID);
        expect(mockSvc.getReviewers).toHaveBeenCalledTimes(1);

        await readSub('reviewers', REPO_ID);
        expect(mockSvc.getReviewers).toHaveBeenCalledTimes(1);

        await readSub('reviewers', REPO_ID, true);
        expect(mockSvc.getReviewers).toHaveBeenCalledTimes(2);

        await readSub('reviewers', REPO_ID);
        expect(mockSvc.getReviewers).toHaveBeenCalledTimes(2);
    });
});

// ── checks cache tests ────────────────────────────────────────────────────────

describe('checks cache (PullRequestService checks action)', () => {
    it('cache miss calls provider', async () => {
        const res = await readSub('checks', REPO_ID);
        expect(res.status).toBe(200);
        expect(mockSvc.getChecks).toHaveBeenCalledTimes(1);
    });

    it('cache hit does not call provider', async () => {
        await readSub('checks', REPO_ID);
        expect(mockSvc.getChecks).toHaveBeenCalledTimes(1);

        const res2 = await readSub('checks', REPO_ID);
        expect(res2.status).toBe(200);
        const body = await res2.json() as { checks: unknown[] };
        expect(body.checks).toHaveLength(1);
        expect(mockSvc.getChecks).toHaveBeenCalledTimes(1);
    });

    it('expired TTL refetches from provider', async () => {
        vi.useFakeTimers();
        try {
            await readSub('checks', REPO_ID);
            expect(mockSvc.getChecks).toHaveBeenCalledTimes(1);

            vi.advanceTimersByTime(11 * 60 * 1000); // 11 minutes

            await readSub('checks', REPO_ID);
            // A stale entry is served while the refresh runs in the background.
            await vi.waitFor(() => expect(mockSvc.getChecks).toHaveBeenCalledTimes(2));
        } finally {
            vi.useRealTimers();
        }
    });

    it('force=true on PR detail evicts checks cache', async () => {
        await readSub('checks', REPO_ID);
        expect(mockSvc.getChecks).toHaveBeenCalledTimes(1);

        await fetch(originPullRequestsUrl(`/42?force=true`, REPO_ID));

        await readSub('checks', REPO_ID);
        expect(mockSvc.getChecks).toHaveBeenCalledTimes(2);
    });

    it('force=true on the checks endpoint itself bypasses the cache (AC-05)', async () => {
        await readSub('checks', REPO_ID);
        expect(mockSvc.getChecks).toHaveBeenCalledTimes(1);

        // A cached call does not re-hit the provider...
        await readSub('checks', REPO_ID);
        expect(mockSvc.getChecks).toHaveBeenCalledTimes(1);

        // ...but a forced refresh does, then repopulates the cache.
        await readSub('checks', REPO_ID, true);
        expect(mockSvc.getChecks).toHaveBeenCalledTimes(2);

        await readSub('checks', REPO_ID);
        expect(mockSvc.getChecks).toHaveBeenCalledTimes(2);
    });
});

// ── PR detail cache tests ─────────────────────────────────────────────────────

describe('PR detail cache (GET /api/origins/:originId/pull-requests/:prId)', () => {
    it('serves from cache on second call without hitting upstream', async () => {
        await fetch(originPullRequestsUrl(`/42`, REPO_ID));
        expect(mockSvc.getPullRequest).toHaveBeenCalledTimes(1);

        const res2 = await fetch(originPullRequestsUrl(`/42`, REPO_ID));
        expect(res2.status).toBe(200);
        const body = await res2.json() as { number: number };
        expect(body.number).toBe(42);
        // Still only one upstream call
        expect(mockSvc.getPullRequest).toHaveBeenCalledTimes(1);
    });

    it('shares detail cache entries across same-origin repo ids', async () => {
        const cloneRepoId = 'repo-clone-same-origin';
        mockResolveRepo.mockImplementation(async (repoId: string) => makeMockRepoInfo(repoId, REMOTE_URL));
        (mockSvc.getPullRequest as ReturnType<typeof vi.fn>).mockImplementation(async (repoId: string) => ({
            ...mockPr,
            repositoryId: repoId,
            title: `detail ${repoId}`,
        }));

        await fetch(originPullRequestsUrl(`/42`, REPO_ID));
        const res = await fetch(originPullRequestsUrl(`/42`, cloneRepoId));
        const body = await res.json() as { title: string };

        expect(res.status).toBe(200);
        expect(body.title).toBe(`detail ${REPO_ID}`);
        expect(mockSvc.getPullRequest).toHaveBeenCalledTimes(1);
    });

    it('keeps detail cache entries isolated for distinct origins', async () => {
        const otherRepoId = 'repo-other-origin';
        mockResolveRepo.mockImplementation(async (repoId: string) => makeMockRepoInfo(
            repoId,
            repoId === otherRepoId ? 'https://github.com/org/other.git' : REMOTE_URL,
        ));
        (mockSvc.getPullRequest as ReturnType<typeof vi.fn>).mockImplementation(async (repoId: string) => ({
            ...mockPr,
            repositoryId: repoId,
            title: `detail ${repoId}`,
        }));

        await fetch(originPullRequestsUrl(`/42`, REPO_ID));
        const res = await fetch(originPullRequestsUrl(`/42`, otherRepoId, 'gh_org_other'));
        const body = await res.json() as { title: string };

        expect(res.status).toBe(200);
        expect(body.title).toBe(`detail ${otherRepoId}`);
        expect(mockSvc.getPullRequest).toHaveBeenCalledTimes(2);
    });

    it('force=true bypasses cache and repopulates', async () => {
        // Warm the cache
        await fetch(originPullRequestsUrl(`/42`, REPO_ID));
        expect(mockSvc.getPullRequest).toHaveBeenCalledTimes(1);

        // Force refresh
        const res = await fetch(originPullRequestsUrl(`/42?force=true`, REPO_ID));
        expect(res.status).toBe(200);
        expect(mockSvc.getPullRequest).toHaveBeenCalledTimes(2);
    });

    it('after TTL expiry answers with the stale entry at once and refreshes it in the background', async () => {
        // Warm the cache
        await fetch(originPullRequestsUrl(`/42`, REPO_ID));
        expect(mockSvc.getPullRequest).toHaveBeenCalledTimes(1);
        (mockSvc.getPullRequest as ReturnType<typeof vi.fn>).mockResolvedValue({ ...mockPr, title: 'refreshed' });

        // Expire the cache by manipulating Date.now
        const realNow = Date.now;
        Date.now = () => realNow() + 11 * 60 * 1000; // 11 minutes into the future
        try {
            const res = await fetch(originPullRequestsUrl(`/42`, REPO_ID));
            expect(res.status).toBe(200);
            expect((await res.json() as { title: string }).title).toBe(mockPr.title);
            await vi.waitFor(() => expect(mockSvc.getPullRequest).toHaveBeenCalledTimes(2));
            await vi.waitFor(async () => {
                const next = await fetch(originPullRequestsUrl(`/42`, REPO_ID));
                expect((await next.json() as { title: string }).title).toBe('refreshed');
            });
            expect(mockSvc.getPullRequest).toHaveBeenCalledTimes(2);
        } finally {
            Date.now = realNow;
        }
    });

    it('concurrent requests for an uncached PR share one provider read', async () => {
        let release!: () => void;
        const gate = new Promise<void>(resolve => { release = resolve; });
        (mockSvc.getPullRequest as ReturnType<typeof vi.fn>).mockImplementation(async () => { await gate; return mockPr; });
        const pending = [1, 2, 3].map(() => fetch(originPullRequestsUrl(`/42`, REPO_ID)));
        await vi.waitFor(() => expect(mockSvc.getPullRequest).toHaveBeenCalledTimes(1));
        release();
        const responses = await Promise.all(pending);
        expect(responses.map(r => r.status)).toEqual([200, 200, 200]);
        expect(mockSvc.getPullRequest).toHaveBeenCalledTimes(1);
    });

    it('uses separate cache entries per origin and PR', async () => {
        // Fetch PR 42 for the resolved origin
        await fetch(originPullRequestsUrl(`/42`, REPO_ID));
        // Fetch PR 99 for the same resolved origin
        await fetch(originPullRequestsUrl(`/99`, REPO_ID));
        expect(mockSvc.getPullRequest).toHaveBeenCalledTimes(2);

        // Both are now cached — no additional calls
        await fetch(originPullRequestsUrl(`/42`, REPO_ID));
        await fetch(originPullRequestsUrl(`/99`, REPO_ID));
        expect(mockSvc.getPullRequest).toHaveBeenCalledTimes(2);
    });

    it('does not cache 404 errors', async () => {
        (mockSvc.getPullRequest as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('PR 999 not found'));
        const res1 = await fetch(originPullRequestsUrl(`/999`, REPO_ID));
        expect(res1.status).toBe(404);

        // Retry should hit upstream again (not serve cached error)
        (mockSvc.getPullRequest as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockPr);
        const res2 = await fetch(originPullRequestsUrl(`/999`, REPO_ID));
        expect(res2.status).toBe(200);
        expect(mockSvc.getPullRequest).toHaveBeenCalledTimes(2);
    });

    it('does not cache auth errors', async () => {
        (mockSvc.getPullRequest as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('401 unauthorized'));
        const res1 = await fetch(originPullRequestsUrl(`/42`, REPO_ID));
        expect(res1.status).toBe(401);

        // Retry should hit upstream again
        (mockSvc.getPullRequest as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockPr);
        const res2 = await fetch(originPullRequestsUrl(`/42`, REPO_ID));
        expect(res2.status).toBe(200);
        expect(mockSvc.getPullRequest).toHaveBeenCalledTimes(2);
    });

    it('clearPrDetailCache() clears all detail entries', async () => {
        // Warm the cache
        await fetch(originPullRequestsUrl(`/42`, REPO_ID));
        expect(mockSvc.getPullRequest).toHaveBeenCalledTimes(1);

        // Clear and verify re-fetch
        clearPrDetailCache();
        await fetch(originPullRequestsUrl(`/42`, REPO_ID));
        expect(mockSvc.getPullRequest).toHaveBeenCalledTimes(2);
    });

    it('clearPrDetailCache() also clears threads/commits/reviewers/checks caches', async () => {
        // Warm all sub-endpoint caches
        await readSub('threads', REPO_ID);
        await readSub('commits', REPO_ID);
        await readSub('reviewers', REPO_ID);
        await readSub('checks', REPO_ID);
        expect(mockSvc.getThreads).toHaveBeenCalledTimes(1);
        expect(mockSvc.getCommits).toHaveBeenCalledTimes(1);
        expect(mockSvc.getReviewers).toHaveBeenCalledTimes(1);
        expect(mockSvc.getChecks).toHaveBeenCalledTimes(1);

        clearPrDetailCache();

        // All sub-endpoint caches must be evicted
        await readSub('threads', REPO_ID);
        await readSub('commits', REPO_ID);
        await readSub('reviewers', REPO_ID);
        await readSub('checks', REPO_ID);
        expect(mockSvc.getThreads).toHaveBeenCalledTimes(2);
        expect(mockSvc.getCommits).toHaveBeenCalledTimes(2);
        expect(mockSvc.getReviewers).toHaveBeenCalledTimes(2);
        expect(mockSvc.getChecks).toHaveBeenCalledTimes(2);
    });
});

// ── GET /api/origins/:originId/pull-requests/review-history ──────────────────────────

describe('GET /api/origins/:originId/pull-requests/review-history', () => {
    it('returns empty reviews when no cache exists', async () => {
        const res = await fetch(originPullRequestsUrl(`/review-history`, REPO_ID));
        expect(res.status).toBe(200);
        const body = await res.json() as { reviews: unknown[]; fetchedAt: string | null };
        expect(body.reviews).toEqual([]);
        expect(body.fetchedAt).toBeNull();
    });

    it('returns cached review history from legacy disk cache and migrates it to origin storage', async () => {
        // Write a legacy workspace cache file
        const repoDir = path.join(dataDir, 'repos', REPO_ID);
        fs.mkdirSync(repoDir, { recursive: true });
        const cache = {
            fetchedAt: '2024-06-01T12:00:00.000Z',
            reviews: [{ number: 1, title: 'Test PR', author: { id: 'u1', displayName: 'Alice' }, filesChanged: [], labels: [], reviewedAt: '2024-06-01T10:00:00.000Z', targetBranch: 'main', url: 'https://example.com/pr/1' }],
        };
        fs.writeFileSync(path.join(repoDir, 'pr-review-history.json'), JSON.stringify(cache), 'utf-8');

        const res = await fetch(originPullRequestsUrl(`/review-history`, REPO_ID));
        expect(res.status).toBe(200);
        const body = await res.json() as { reviews: unknown[]; fetchedAt: string };
        expect(body.reviews).toHaveLength(1);
        expect(body.fetchedAt).toBe('2024-06-01T12:00:00.000Z');
        const originFile = path.join(dataDir, 'repos', ORIGIN_ID, 'pr-review-history.json');
        expect(fs.existsSync(originFile)).toBe(true);
    });

    it('serves review history from the shared origin for a same-remote clone', async () => {
        const originDir = path.join(dataDir, 'repos', ORIGIN_ID);
        fs.mkdirSync(originDir, { recursive: true });
        fs.writeFileSync(path.join(originDir, 'pr-review-history.json'), JSON.stringify({
            fetchedAt: '2024-06-02T12:00:00.000Z',
            reviews: [{ number: 2, title: 'Clone PR', author: { id: 'u2', displayName: 'Bob' }, filesChanged: [], labels: [], reviewedAt: '2024-06-02T10:00:00.000Z', targetBranch: 'main', url: 'https://example.com/pr/2' }],
        }), 'utf-8');

        const cloneRepoId = 'repo-clone';
        mockResolveRepo.mockResolvedValueOnce(makeMockRepoInfo(cloneRepoId));
        const res = await fetch(originPullRequestsUrl(`/review-history?workspaceId=${cloneRepoId}`, cloneRepoId));

        expect(res.status).toBe(200);
        const body = await res.json() as { reviews: Array<{ number: number }>; fetchedAt: string };
        expect(body.fetchedAt).toBe('2024-06-02T12:00:00.000Z');
        expect(body.reviews[0].number).toBe(2);
    });

    it('serves review history directly from the canonical origin route', async () => {
        const originDir = path.join(dataDir, 'repos', ORIGIN_ID);
        fs.mkdirSync(originDir, { recursive: true });
        fs.writeFileSync(path.join(originDir, 'pr-review-history.json'), JSON.stringify({
            fetchedAt: '2024-06-03T12:00:00.000Z',
            reviews: [{ number: 3, title: 'Origin PR', author: { id: 'u3', displayName: 'Cara' }, filesChanged: [], labels: [], reviewedAt: '2024-06-03T10:00:00.000Z', targetBranch: 'main', url: 'https://example.com/pr/3' }],
        }), 'utf-8');

        const res = await fetch(`${baseUrl}/api/origins/${ORIGIN_ID}/pull-requests/review-history?workspaceId=${REPO_ID}&repoId=${REPO_ID}`);

        expect(res.status).toBe(200);
        const body = await res.json() as { reviews: Array<{ number: number }>; fetchedAt: string };
        expect(body.fetchedAt).toBe('2024-06-03T12:00:00.000Z');
        expect(body.reviews[0].number).toBe(3);
    });

    it('returns empty review history even when optional legacy repo metadata cannot resolve', async () => {
        mockResolveRepo.mockResolvedValueOnce(null);
        const res = await fetch(originPullRequestsUrl(`/review-history`, 'unknown'));
        expect(res.status).toBe(200);
        const body = await res.json() as { reviews: unknown[]; fetchedAt: string | null };
        expect(body).toEqual({ reviews: [], fetchedAt: null });
    });
});

// ── POST /api/origins/:originId/pull-requests/review-history/refresh ─────────────────

describe('POST /api/origins/:originId/pull-requests/review-history/refresh', () => {
    it('fetches review history and caches to disk', async () => {
        const mockReviews = [
            { number: 10, title: 'PR 10', author: { id: 'u1', displayName: 'Alice' }, filesChanged: ['a.ts'], labels: [], reviewedAt: new Date('2024-01-01'), targetBranch: 'main', url: 'https://example.com/pr/10' },
        ];
        mockSvc.getReviewedPullRequests = vi.fn().mockResolvedValue(mockReviews);

        const res = await fetch(originPullRequestsUrl(`/review-history/refresh`, REPO_ID), { method: 'POST' });
        expect(res.status).toBe(200);
        const body = await res.json() as { reviews: unknown[]; fetchedAt: string };
        expect(body.reviews).toHaveLength(1);
        expect(body.fetchedAt).toBeTruthy();

        // Verify written to origin storage
        const cached = fs.readFileSync(path.join(dataDir, 'repos', ORIGIN_ID, 'pr-review-history.json'), 'utf-8');
        expect(JSON.parse(cached).reviews).toHaveLength(1);
    });

    it('refreshes review history through the canonical origin route using a concrete workspace', async () => {
        const mockReviews = [
            { number: 11, title: 'PR 11', author: { id: 'u1', displayName: 'Alice' }, filesChanged: ['b.ts'], labels: [], reviewedAt: new Date('2024-01-02'), targetBranch: 'main', url: 'https://example.com/pr/11' },
        ];
        mockSvc.getReviewedPullRequests = vi.fn().mockResolvedValue(mockReviews);

        const res = await fetch(`${baseUrl}/api/origins/${ORIGIN_ID}/pull-requests/review-history/refresh?workspaceId=${REPO_ID}&repoId=${REPO_ID}`, { method: 'POST' });

        expect(res.status).toBe(200);
        const body = await res.json() as { reviews: Array<{ number: number }>; fetchedAt: string };
        expect(body.reviews[0].number).toBe(11);
        expect(body.fetchedAt).toBeTruthy();

        const cached = fs.readFileSync(path.join(dataDir, 'repos', ORIGIN_ID, 'pr-review-history.json'), 'utf-8');
        expect(JSON.parse(cached).reviews[0].number).toBe(11);
    });

    it('returns 501 when provider does not support review history', async () => {
        // Ensure getReviewedPullRequests is NOT present
        delete (mockSvc as any).getReviewedPullRequests;

        const res = await fetch(originPullRequestsUrl(`/review-history/refresh`, REPO_ID), { method: 'POST' });
        expect(res.status).toBe(501);
    });

    // ── GET /api/origins/:originId/pull-requests/suggestions ─────────────────────────────

    describe('GET /api/origins/:originId/pull-requests/suggestions', () => {
        it('returns empty suggestions when no cache exists', async () => {
            const res = await fetch(originPullRequestsUrl(`/suggestions`, REPO_ID));

            expect(res.status).toBe(200);
            const body = await res.json() as { suggestions: unknown[]; rankedAt: string | null };
            expect(body.suggestions).toEqual([]);
            expect(body.rankedAt).toBeNull();
        });

        it('returns cached suggestions from legacy disk cache and migrates them to origin storage', async () => {
            const repoDir = path.join(dataDir, 'repos', REPO_ID);
            fs.mkdirSync(repoDir, { recursive: true });
            const cache = {
                rankedAt: '2024-06-01T14:00:00.000Z',
                suggestions: [{ prNumber: 42, score: 95 }],
            };
            fs.writeFileSync(path.join(repoDir, 'pr-suggestions-cache.json'), JSON.stringify(cache), 'utf-8');

            const res = await fetch(originPullRequestsUrl(`/suggestions`, REPO_ID));

            expect(res.status).toBe(200);
            const body = await res.json() as { suggestions: Array<{ prNumber: number }>; rankedAt: string };
            expect(body.rankedAt).toBe('2024-06-01T14:00:00.000Z');
            expect(body.suggestions[0].prNumber).toBe(42);
            const originFile = path.join(dataDir, 'repos', ORIGIN_ID, 'pr-suggestions-cache.json');
            expect(fs.existsSync(originFile)).toBe(true);
        });

        it('serves cached suggestions directly from the canonical origin route', async () => {
            const originDir = path.join(dataDir, 'repos', ORIGIN_ID);
            fs.mkdirSync(originDir, { recursive: true });
            fs.writeFileSync(path.join(originDir, 'pr-suggestions-cache.json'), JSON.stringify({
                rankedAt: '2024-06-02T14:00:00.000Z',
                suggestions: [{ prNumber: 7, score: 91 }],
            }), 'utf-8');

            const res = await fetch(`${baseUrl}/api/origins/${ORIGIN_ID}/pull-requests/suggestions?workspaceId=${REPO_ID}&repoId=${REPO_ID}`);

            expect(res.status).toBe(200);
            const body = await res.json() as { suggestions: Array<{ prNumber: number; score: number }>; rankedAt: string };
            expect(body.rankedAt).toBe('2024-06-02T14:00:00.000Z');
            expect(body.suggestions).toEqual([{ prNumber: 7, score: 91 }]);
        });
    });

    // ── POST /api/origins/:originId/pull-requests/suggestions/refresh ────────────────────

    describe('POST /api/origins/:originId/pull-requests/suggestions/refresh', () => {
        it('ranks PRs using origin-scoped review history and caches suggestions by origin', async () => {
            const originDir = path.join(dataDir, 'repos', ORIGIN_ID);
            fs.mkdirSync(originDir, { recursive: true });
            fs.writeFileSync(path.join(originDir, 'pr-review-history.json'), JSON.stringify({
                fetchedAt: '2024-06-01T12:00:00.000Z',
                reviews: [{ number: 1, title: 'Test PR', author: { id: 'u1', displayName: 'Alice' }, filesChanged: [], labels: [], reviewedAt: '2024-06-01T10:00:00.000Z', targetBranch: 'main', url: 'https://example.com/pr/1' }],
            }), 'utf-8');
            const aiService = {
                transform: vi.fn().mockResolvedValue({
                    success: true,
                    text: '[{"prNumber":42,"score":88}]',
                }),
            } as Parameters<typeof registerPrRoutes>[4];
            await restartServer(undefined, aiService);

            const res = await fetch(originPullRequestsUrl(`/suggestions/refresh`, REPO_ID), { method: 'POST' });

            expect(res.status).toBe(200);
            const body = await res.json() as { suggestions: Array<{ prNumber: number; score: number }> };
            expect(body.suggestions).toEqual([{ prNumber: 42, score: 88 }]);
            expect(aiService?.transform).toHaveBeenCalledTimes(1);
            const cached = fs.readFileSync(path.join(originDir, 'pr-suggestions-cache.json'), 'utf-8');
            expect(JSON.parse(cached).suggestions).toEqual([{ prNumber: 42, score: 88 }]);
            expect(fs.existsSync(path.join(dataDir, 'repos', REPO_ID, 'pr-suggestions-cache.json'))).toBe(false);
        });

        it('ranks PRs through the canonical origin route using a concrete workspace', async () => {
            const originDir = path.join(dataDir, 'repos', ORIGIN_ID);
            fs.mkdirSync(originDir, { recursive: true });
            fs.writeFileSync(path.join(originDir, 'pr-review-history.json'), JSON.stringify({
                fetchedAt: '2024-06-01T12:00:00.000Z',
                reviews: [{ number: 1, title: 'Test PR', author: { id: 'u1', displayName: 'Alice' }, filesChanged: [], labels: [], reviewedAt: '2024-06-01T10:00:00.000Z', targetBranch: 'main', url: 'https://example.com/pr/1' }],
            }), 'utf-8');
            const aiService = {
                transform: vi.fn().mockResolvedValue({
                    success: true,
                    text: '[{"prNumber":43,"score":89}]',
                }),
            } as Parameters<typeof registerPrRoutes>[4];
            await restartServer(undefined, aiService);

            const res = await fetch(`${baseUrl}/api/origins/${ORIGIN_ID}/pull-requests/suggestions/refresh?workspaceId=${REPO_ID}&repoId=${REPO_ID}`, { method: 'POST' });

            expect(res.status).toBe(200);
            const body = await res.json() as { suggestions: Array<{ prNumber: number; score: number }> };
            expect(body.suggestions).toEqual([{ prNumber: 43, score: 89 }]);
            expect(aiService?.transform).toHaveBeenCalledTimes(1);
            const cached = fs.readFileSync(path.join(originDir, 'pr-suggestions-cache.json'), 'utf-8');
            expect(JSON.parse(cached).suggestions).toEqual([{ prNumber: 43, score: 89 }]);
        });
    });

    it('returns an informational empty cache when provider has review history support but no reviews', async () => {
        mockSvc.getReviewedPullRequests = vi.fn().mockResolvedValue([]);

        const res = await fetch(originPullRequestsUrl(`/review-history/refresh`, REPO_ID), { method: 'POST' });

        expect(res.status).toBe(200);
        const body = await res.json() as { reviews: unknown[]; fetchedAt: string };
        expect(body.reviews).toEqual([]);
        expect(body.fetchedAt).toBeTruthy();
        expect(body).not.toHaveProperty('error');
    });

    it('returns 404 when repo not found', async () => {
        mockResolveRepo.mockResolvedValueOnce(null);
        const res = await fetch(originPullRequestsUrl(`/review-history/refresh`, 'unknown'), { method: 'POST' });
        expect(res.status).toBe(404);
    });

    it('returns 401 when no credentials', async () => {
        (ProviderFactory.createPullRequestsService as ReturnType<typeof vi.fn>).mockResolvedValue(null);
        const res = await fetch(originPullRequestsUrl(`/review-history/refresh`, REPO_ID), { method: 'POST' });
        expect(res.status).toBe(401);
    });
});
