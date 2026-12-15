/**
 * The native Azure DevOps client must behave like the `azure-devops-node-api`
 * `WebApi` it replaced. Both drive the same services against one local
 * fixture server that answers like Azure DevOps (resource areas, OPTIONS
 * location data with route templates and versions, string enums and ISO
 * dates); the requests they send (method, URL with api-version, auth, accept,
 * content type, body), the service results (dates as `Date`s, enums as
 * numbers) and the errors (`TF...` messages, `statusCode`, `result`, 404 and
 * a 203 sign-in page as `null`) must match. A second suite runs the PR diff
 * pipeline through `MockAdoServer` with both clients.
 */

import * as http from 'http';
import type { AddressInfo } from 'net';
import { getBearerHandler, WebApi } from 'azure-devops-node-api';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { nullLogger, setLogger } from '@plusplusoneplusplus/coc-core/logger';
import { AdoRequestError } from '@plusplusoneplusplus/coc-native';
import { AdoPullRequestsAdapter } from '../../src/ado/ado-pull-requests-adapter';
import { AdoPullRequestsService, PullRequestStatus, VersionControlChangeType } from '../../src/ado/pull-requests-service';
import { createAdoConnection, type AdoConnection } from '../../src/ado/rest-client';
import { AdoWorkItemsService } from '../../src/ado/workitems-service';
import { changesKey, fileKey, MockAdoServer } from './mock-ado-server/mock-ado-server';

const TOKEN = 'ado-fixture-token';
const GIT_AREA = '4e080c62-fa21-4fbc-8fef-2a10a2b38049';
const WIT_AREA = '5264459e-e5e0-4bd8-b118-0985e68a4ec5';

interface Recorded {
    method: string;
    url: string;
    accept?: string;
    contentType?: string;
    authorization?: string;
    fedAuth?: string;
    body: string;
}

interface Reply {
    status: number;
    body: string;
    contentType?: string;
    headers?: Record<string, string>;
}

const json = (value: unknown, status = 200, headers?: Record<string, string>): Reply =>
    ({ status, body: JSON.stringify(value), contentType: 'application/json; charset=utf-8', headers });
const list = (value: unknown[], headers?: Record<string, string>) => json({ count: value.length, value }, 200, headers);

function location(id: string, area: string, resourceName: string, routeTemplate: string, maxVersion: string, releasedVersion: string, resourceVersion: number) {
    return { id, area, resourceName, routeTemplate, maxVersion, releasedVersion, resourceVersion, minVersion: '1.0' };
}

const PR_ROUTE = '{project}/_apis/{area}/repositories/{repositoryId}/pullRequests/{pullRequestId}';
const LOCATIONS: Record<string, unknown[]> = {
    location: [location('E81700F7-3BE2-46DE-8624-2EB35882FCAA', 'Location', 'ResourceAreas', '_apis/{resource}/{areaId}', '7.2', '7.1', 1)],
    git: [
        location('9946fd70-0d40-406e-b686-b4744cbbcc37', 'git', 'pullRequests', '{project}/_apis/{area}/repositories/{repositoryId}/{resource}/{pullRequestId}', '7.2', '7.1', 2),
        location('225f7195-f9c7-4d14-ab28-a83f7ff77e1f', 'git', 'repositories', '{project}/_apis/{area}/{resource}/{repositoryId}', '7.2', '7.1', 2),
        location('01a46dea-7d46-4d40-bc84-319e7c260d99', 'git', 'pullRequests', '{project}/_apis/{area}/{resource}/{pullRequestId}', '7.2', '7.1', 2),
        location('ab6e2e5d-a0b7-4153-b64a-a4efe0d49449', 'git', 'threads', `${PR_ROUTE}/{resource}/{threadId}`, '7.2', '7.1', 1),
        location('4b6702c7-aa35-4b89-9c96-b9abf6d3e540', 'git', 'reviewers', `${PR_ROUTE}/{resource}/{reviewerId}`, '7.2', '7.1', 1),
        location('d43911ee-6958-46b0-a42b-8445b8a0d004', 'git', 'iterations', `${PR_ROUTE}/{resource}/{iterationId}`, '7.2', '7.1', 2),
        location('4216bdcf-b6b1-4d59-8b82-c34cc183fc8b', 'git', 'changes', `${PR_ROUTE}/iterations/{iterationId}/{resource}`, '7.2', '7.2', 1),
        location('2d874a60-a811-4f62-9c9f-963a6ea0a55b', 'git', 'refs', '{project}/_apis/{area}/repositories/{repositoryId}/{resource}/{*filter}', '7.2', '7.1', 1),
        location('52823034-34a8-4576-922c-8d8b77e9e4c4', 'git', 'commits', `${PR_ROUTE}/{resource}`, '7.2', '7.1', 1),
        location('b5f6bb4f-8d1e-4d79-8d11-4c9172c99c35', 'git', 'statuses', `${PR_ROUTE}/{resource}/{statusId}`, '7.2', '7.1', 1),
        location('428dd4fb-fda5-4722-af02-9313b80305da', 'git', 'statuses', '{project}/_apis/{area}/repositories/{repositoryId}/commits/{commitId}/{resource}', '7.2', '7.1', 2),
        location('fb93c0db-47ed-4a31-8c20-47552878fb44', 'git', 'items', '{project}/_apis/{area}/repositories/{repositoryId}/{resource}/{*path}', '7.2', '7.1', 1),
    ],
    wit: [
        location('72c7ddf8-2cdc-4f60-90cd-ab71c14a399b', 'wit', 'workItems', '{project}/_apis/{area}/{resource}/{id}', '7.2', '7.1', 3),
        location('62d3d110-0047-428c-ad3c-4fe872c91c74', 'wit', 'workItems', '{project}/_apis/{area}/workitems/${type}', '7.2', '7.1', 3),
        location('1a9c53f7-f243-4447-b110-35ef023636e4', 'wit', 'wiql', '{project}/{team}/_apis/{area}/{resource}/{id}', '7.2', '7.1', 2),
        location('608aac0a-32e1-4493-a863-b9cf4566d257', 'wit', 'comments', '{project}/_apis/{area}/workItems/{workItemId}/{resource}/{commentId}', '7.0', '6.0', 4),
    ],
};

const PR = {
    pullRequestId: 42,
    title: 'Fixture PR',
    status: 'active',
    isDraft: false,
    mergeStatus: 'succeeded',
    creationDate: '2024-01-02T03:04:05.123Z',
    closedDate: '0001-01-01T00:00:00',
    sourceRefName: 'refs/heads/feature',
    targetRefName: 'refs/heads/main',
    createdBy: { id: 'u1', displayName: 'Ada', uniqueName: 'ada@example.com' },
    reviewers: [{ id: 'r1', displayName: 'Rev', vote: 10, isRequired: true }],
    lastMergeSourceCommit: { commitId: 'head-sha', author: { name: 'Ada', date: '2024-01-02T00:00:00Z' } },
    completionOptions: { mergeStrategy: 'squash', deleteSourceBranch: true },
    repository: { id: 'repo-id', name: 'repo', project: { id: 'p1', name: 'proj', visibility: 'private', lastUpdateTime: '2023-12-31T00:00:00Z' } },
    _links: { web: { href: 'https://dev.azure.com/org/proj/_git/repo/pullrequest/42' } },
};
const THREAD = {
    id: 7, status: 'active', publishedDate: '2024-01-03T00:00:00Z', lastUpdatedDate: '2024-01-03T00:00:00Z',
    comments: [{ id: 1, content: 'Looks good', commentType: 'text', publishedDate: '2024-01-03T00:00:00Z', author: { displayName: 'Rev' } }],
    threadContext: { filePath: '/src/a.ts', rightFileStart: { line: 3, offset: 1 } },
};
const TF401 = { $id: '1', innerException: null, message: 'TF400813: The user \'\' is not authorized to access this resource.', typeName: 'Microsoft.TeamFoundation.Framework.Server.UnauthorizedRequestException', typeKey: 'UnauthorizedRequestException', errorCode: 0, eventId: 3000 };
const TF403 = { $id: '1', innerException: null, message: 'TF401027: You need the Git \'PullRequestContribute\' permission to perform this action.', typeName: 'Microsoft.TeamFoundation.Git.Server.GitNeedsPermissionException', typeKey: 'GitNeedsPermissionException', errorCode: 0, eventId: 3000 };

let base = '';

function route(method: string, url: string): Reply {
    const [pathname, query = ''] = url.split('?');
    const path = pathname.replace(/^\/org/, '');
    const params = new URLSearchParams(query);
    if (method === 'OPTIONS') {
        const area = path.match(/^\/_apis\/(\w+)$/)?.[1]?.toLowerCase();
        return area && LOCATIONS[area] ? list(LOCATIONS[area]) : { status: 404, body: '' };
    }
    const key = `${method} ${path}`;
    const repo = '/proj/_apis/git/repositories/repo';
    const pr = `${repo}/pullRequests/42`;
    switch (key) {
        case 'GET /_apis/ResourceAreas':
            return list([
                { id: GIT_AREA.toUpperCase(), name: 'git', locationUrl: `${base}/org/` },
                { id: WIT_AREA, name: 'wit', locationUrl: `${base}/org/` },
            ]);
        case `GET ${repo}`:
            return json({ id: 'repo-id', name: 'repo', defaultBranch: 'refs/heads/main', project: PR.repository.project, creationDate: '2023-01-01T00:00:00Z' });
        case `GET ${repo}/pullRequests`: return list([PR, { ...PR, pullRequestId: 43, status: 'completed' }]);
        case `POST ${repo}/pullRequests`: return json(PR, 201);
        case 'GET /proj/_apis/git/pullRequests/42':
        case `PATCH ${pr}`: return json(PR);
        case 'GET /proj/_apis/git/pullRequests/401': return json(TF401, 401);
        case 'GET /proj/_apis/git/pullRequests/403': return json(TF403, 403);
        case 'GET /proj/_apis/git/pullRequests/203':
            return { status: 203, body: '<html><head><title>Azure DevOps Services | Sign In</title></head></html>', contentType: 'text/html; charset=utf-8' };
        case 'GET /proj/_apis/git/pullRequests/500': return { status: 500, body: 'upstream failure', contentType: 'text/plain' };
        case 'GET /proj/_apis/git/pullRequests/502': return { status: 502, body: '' };
        case 'GET /proj/_apis/git/pullRequests/429':
            return json({ message: 'TF400733: The request has been throttled.' }, 429, { 'retry-after': '30', 'x-ratelimit-resource': 'ATCP', 'x-ratelimit-delay': '2.5' });
        case 'GET /proj/_apis/git/pullRequests/301': return { status: 302, body: '', headers: { location: '/org/proj/_apis/git/pullRequests/42' } };
        case `GET ${pr}/threads`: return list([THREAD]);
        case `POST ${pr}/threads`: return json(THREAD);
        case `GET ${pr}/reviewers`:
        case `POST ${pr}/reviewers`: return list([{ id: 'r1', vote: 5, displayName: 'Rev' }]);
        case `GET ${pr}/iterations`:
            return list([{ id: 1, reason: 'create', createdDate: '2024-01-02T00:00:00Z', sourceRefCommit: { commitId: 'old' } },
                { id: 2, reason: 'forcePush, rebase', createdDate: '2024-01-03T00:00:00Z', sourceRefCommit: { commitId: 'head-sha' }, commonRefCommit: { commitId: 'base-sha' } }]);
        case `GET ${pr}/iterations/2/changes`:
            return json({ changeEntries: [{ changeTrackingId: 1, changeType: 'edit, rename', originalPath: '/src/old.ts', item: { path: '/src/a b.ts', objectId: 'o1' } }], nextSkip: 0, nextTop: 0 });
        case `GET ${repo}/refs`: return list([{ name: 'refs/heads/feature', objectId: 'tip-sha', statuses: [{ state: 'succeeded', creationDate: '2024-01-01T00:00:00Z' }] }]);
        case `GET ${pr}/commits`: return list([{ commitId: 'c1', comment: 'msg', author: { date: '2024-01-02T00:00:00Z' } }], { 'x-ratelimit-remaining': '90', 'x-ratelimit-limit': '100' });
        case `GET ${pr}/statuses`:
            return list([{ id: 1, state: 'failed', context: { name: 'build', genre: 'ci' }, creationDate: '2024-01-02T00:00:00Z', iterationId: 2 }]);
        case `GET ${repo}/commits/head-sha/statuses`:
            return list([{ state: 'pending', context: { name: 'policy' }, creationDate: '2024-01-02T00:00:00Z', updatedDate: '2024-01-02T01:00:00Z' }]);
        case `GET ${repo}/items`:
            return params.get('path') === '/src/a b.ts'
                ? { status: 200, body: 'héllo\nworld\n', contentType: 'text/plain; charset=utf-8' }
                : { status: 404, body: 'TF401174: The item could not be found.', contentType: 'text/plain' };
        case 'GET /proj/_apis/wit/workItems/7':
        case 'PATCH /proj/_apis/wit/workItems/7':
        case 'POST /proj/_apis/wit/workitems/$Bug':
            return json({ id: 7, rev: 3, fields: { 'System.Title': 'T', 'System.CreatedDate': '2024-01-01T00:00:00Z' }, url: 'x' });
        case 'GET /proj/_apis/wit/workItems': return list([{ id: 7, fields: {} }, { id: 8, fields: {} }]);
        case 'POST /proj/_apis/wit/wiql':
            return json({ queryType: 'flat', queryResultType: 'workItem', asOf: '2024-01-05T00:00:00Z', columns: [], workItems: [{ id: 7, url: 'x' }] });
        case 'GET /proj/_apis/wit/workItems/7/comments':
            return json({ totalCount: 1, count: 1, continuationToken: 'next', comments: [{ id: 1, text: 'c', format: 'markdown', createdDate: '2024-01-04T00:00:00Z', reactions: [{ type: 'heart', count: 1 }] }] });
        case 'POST /proj/_apis/wit/workItems/7/comments':
            return json({ id: 2, text: 'hello', format: 'html', createdDate: '2024-01-04T00:00:00Z' });
        default: return json({ message: `unexpected ${key}` }, 404);
    }
}

let server: http.Server;
let orgUrl: string;
const recorded: Recorded[] = [];

beforeAll(async () => {
    setLogger(nullLogger);
    server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', chunk => chunks.push(chunk));
        req.on('end', () => {
            const header = (name: string) => req.headers[name] as string | undefined;
            recorded.push({
                method: req.method ?? '',
                url: req.url ?? '',
                accept: header('accept'),
                contentType: header('content-type'),
                authorization: header('authorization'),
                fedAuth: header('x-tfs-fedauthredirect'),
                body: Buffer.concat(chunks).toString('utf8'),
            });
            const reply = route(req.method ?? '', req.url ?? '');
            res.sendDate = false;
            res.writeHead(reply.status, { ...(reply.contentType ? { 'content-type': reply.contentType } : {}), ...reply.headers });
            res.end(reply.body);
        });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    orgUrl = `${base}/org`;
});

afterAll(async () => {
    // The native client keeps connections alive; do not wait for them.
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
});

/** Transport headers differ by keep-alive; everything else must match. */
function stableHeaders(headers: unknown): unknown {
    if (!headers || typeof headers !== 'object') return headers;
    return Object.fromEntries(Object.entries(headers).filter(([name]) => !['connection', 'keep-alive', 'date'].includes(name)));
}

function describeError(error: unknown): unknown {
    const e = error as Error & { cause?: unknown; statusCode?: number; result?: unknown; responseHeaders?: unknown; rateLimit?: unknown };
    return {
        name: e.name,
        message: e.message,
        statusCode: e.statusCode,
        result: e.result,
        responseHeaders: stableHeaders(e.responseHeaders),
        rateLimit: e.rateLimit,
        cause: e.cause === undefined ? undefined : describeError(e.cause),
    };
}

type Connection = Pick<AdoConnection, 'getGitApi' | 'getWorkItemTrackingApi'>;

async function scenario(connection: Connection): Promise<{ results: unknown[]; requests: Recorded[] }> {
    recorded.length = 0;
    const results: unknown[] = [];
    const capture = async (label: string, run: () => Promise<unknown>) => {
        try {
            results.push([label, await run()]);
        } catch (error) {
            results.push([label, 'threw', describeError(error)]);
        }
    };
    const prs = new AdoPullRequestsService(connection);
    await capture('list', () => prs.listPullRequests(
        'repo',
        { status: PullRequestStatus.Active, creatorId: 'me', minTime: new Date('2024-01-01T00:00:00Z'), includeLinks: false } as never,
        'proj', 10, 5,
    ));
    await capture('get', () => prs.getPullRequestById(42, 'proj'));
    await capture('get 404', () => prs.getPullRequestById(404, 'proj'));
    await capture('create', () => prs.createPullRequest('repo', {
        title: 'T', description: 'D', sourceRefName: 'refs/heads/feature', targetRefName: 'refs/heads/main', isDraft: true, reviewers: [{ id: 'r1' }],
    }, 'proj'));
    await capture('update', () => prs.updatePullRequest('repo', 42, {
        status: PullRequestStatus.Completed, completionOptions: { mergeStrategy: 2, deleteSourceBranch: true, mergeCommitMessage: 'line "1"\nline 2' },
    }, 'proj'));
    await capture('create thread', () => prs.createThread('repo', 42, { comments: [{ content: 'hi', commentType: 1 }], status: 1 } as never, 'proj'));
    await capture('threads', () => prs.getThreads('repo', 42, 'proj'));
    await capture('add reviewers', () => prs.addReviewers('repo', 42, [{ id: 'r1', vote: 0 } as never], 'proj'));
    await capture('reviewers', () => prs.getReviewers('repo', 42, 'proj'));
    await capture('iterations', () => prs.getPullRequestIterations('repo', 42, 'proj', true));
    await capture('changes', () => prs.getPullRequestIterationChanges('repo', 42, 2, 'proj'));
    await capture('ref tip', () => prs.getRefTip('repo', 'refs/heads/feature', 'proj'));
    await capture('commits', async () => {
        const commits = await prs.getPullRequestCommits('repo', 42, 'proj');
        return { commits, rateLimit: (commits as unknown as { rateLimit?: unknown }).rateLimit };
    });
    await capture('pr statuses', () => prs.getPullRequestStatuses('repo', 42, 'proj', true));
    await capture('commit statuses', () => prs.getCommitStatuses('repo', 'head-sha', 'proj', true));
    await capture('file', () => prs.getFileContent('repo', '/src/a b.ts', 'head-sha', 'proj', true));
    await capture('missing file', () => prs.getFileContent('repo', '/missing.ts', 'head-sha', 'proj', true));
    await capture('bytes', async () => [...await prs.getFileBytes('repo', '/src/a b.ts', 'head-sha', 'proj')]);
    const git = await connection.getGitApi();
    await capture('repository', () => git.getRepository('repo', 'proj'));
    await capture('missing repository', () => git.getRepository('missing', 'proj'));
    for (const id of [401, 403, 203, 500, 502, 429, 301]) {
        await capture(`pr ${id}`, () => git.getPullRequestById(id, 'proj'));
    }
    await capture('refs filter', () => git.getRefs('repo', 'proj', 'heads/feature', true, undefined, undefined, undefined, undefined, 'feat'));

    const items = new AdoWorkItemsService(connection);
    await capture('work item', () => items.getWorkItem(7, 'proj', ['System.Title', 'System.State'], 4 as never));
    await capture('work items', () => items.getWorkItems([7, 8], 'proj', ['System.Title']));
    await capture('create work item', () => items.createWorkItem('proj', 'Bug', { 'System.Title': 'T', 'System.Tags': 'a; b', 'Custom.Count': 3 }));
    await capture('update work item', () => items.updateWorkItem(7, { 'System.State': 'Closed' }, 'proj'));
    await capture('wiql', () => items.queryByWiql("SELECT [System.Id] FROM WorkItems WHERE [System.Title] = 'it''s'", 'proj', 5));
    await capture('comments', () => items.getComments('proj', 7));
    await capture('add comment', () => items.addComment('proj', 7, 'hello'));
    const wit = await connection.getWorkItemTrackingApi();
    await capture('comments page', () => wit.getComments('proj', 7, 2, 'tok en/1', false));
    return { results, requests: [...recorded] };
}

describe('native Azure DevOps client parity with azure-devops-node-api', () => {
    let sdk: Awaited<ReturnType<typeof scenario>>;
    let native: Awaited<ReturnType<typeof scenario>>;

    beforeAll(async () => {
        sdk = await scenario(new WebApi(orgUrl, getBearerHandler(TOKEN)) as unknown as Connection);
        native = await scenario(createAdoConnection({ orgUrl, token: TOKEN }));
    });

    it('sends the same requests', () => {
        expect(native.requests).toEqual(sdk.requests);
        // Sanity: the run covered location lookups, negotiation and bodies.
        expect(sdk.requests.slice(0, 3).map(r => `${r.method} ${r.url}`)).toEqual([
            'OPTIONS /org/_apis/Location', 'GET /org/_apis/ResourceAreas', 'OPTIONS /org/_apis/git',
        ]);
        expect(sdk.requests.some(r => r.accept === 'application/json;api-version=7.2-preview.1')).toBe(true);
        expect(sdk.requests.some(r => r.contentType === 'application/json-patch+json')).toBe(true);
        expect(sdk.requests.every(r => r.authorization === `Bearer ${TOKEN}` && r.fedAuth === 'Suppress')).toBe(true);
    });

    it('returns the same results and errors', () => {
        expect(native.results.length).toBe(sdk.results.length);
        for (let i = 0; i < sdk.results.length; i++) {
            // Deliberate divergence: the SDK returned a 404 body as file text.
            if ((sdk.results[i] as unknown[])[0] === 'missing file') {continue;}
            expect(native.results[i]).toEqual(sdk.results[i]);
        }
    });

    it('deserializes contracts the way the SDK does', () => {
        const get = (label: string) => (native.results.find(r => (r as unknown[])[0] === label) as unknown[])[1] as any;
        expect(get('get').creationDate).toBeInstanceOf(Date);
        expect(get('get').status).toBe(PullRequestStatus.Active);
        expect(get('changes').changeEntries[0].changeType).toBe(VersionControlChangeType.Edit | VersionControlChangeType.Rename);
        expect(get('commits').rateLimit).toEqual({ limit: 100, remaining: 90 });
        // An error status is an error, not file content (the SDK returned the 404 body).
        const missing = native.results.find(r => (r as unknown[])[0] === 'missing file') as unknown[];
        expect(missing[1]).toBe('threw');
        expect(JSON.stringify(missing[2])).toContain('404');
    });

    it('reports errors as typed-rest-client did, with a kind', async () => {
        const git = await createAdoConnection({ orgUrl, token: TOKEN }).getGitApi();
        const error = await git.getPullRequestById(401, 'proj').catch(e => e);
        expect(error).toBeInstanceOf(AdoRequestError);
        expect(error).toMatchObject({ kind: 'unauthorized', statusCode: 401, message: TF401.message });
        await expect(git.getPullRequestById(403, 'proj')).rejects.toMatchObject({ kind: 'forbidden' });
        await expect(git.getPullRequestById(429, 'proj')).rejects.toMatchObject({ kind: 'rate-limited', rateLimit: { retryAfter: 30 } });
        await expect(git.getPullRequestById(203, 'proj')).resolves.toBeNull();
        await expect(git.getPullRequestById(404, 'proj')).resolves.toBeNull();
    });
});

describe('native Azure DevOps client through MockAdoServer', () => {
    let mock: MockAdoServer;

    beforeEach(async () => {
        mock = new MockAdoServer();
        await mock.start();
        return () => {
            (mock as unknown as { server?: http.Server }).server?.closeAllConnections();
            return mock.stop();
        };
    });

    it('produces the same PR diff and requests as the SDK', async () => {
        mock.setScenario({
            expectedRepositoryId: 'real-repo',
            prs: new Map([[42, { pullRequestId: 42, title: 'Mock PR' }]]),
            iterations: new Map([[42, [{ id: 2, sourceRefCommit: { commitId: 'head' }, commonRefCommit: { commitId: 'base' } }]]]),
            changes: new Map([[changesKey(42, 2), [
                { item: { path: '/src/a.ts' }, changeType: VersionControlChangeType.Edit },
                { item: { path: '/src/new.ts' }, changeType: VersionControlChangeType.Add },
            ]]]),
            files: new Map([
                [fileKey('base', '/src/a.ts'), 'old\n'],
                [fileKey('head', '/src/a.ts'), 'new\n'],
                [fileKey('head', '/src/new.ts'), 'added\n'],
            ]),
        });
        const run = async (connection: Connection) => {
            mock.requests.length = 0;
            const adapter = new AdoPullRequestsAdapter(new AdoPullRequestsService(connection), 'mock-project', 'real-repo');
            const pr = await adapter.getPullRequest('workspace', 42);
            const diff = await adapter.getDiff('workspace', 42);
            // File contents are fetched concurrently; compare the set.
            return { pr, diff, requests: mock.requests.map(r => `${r.method} ${r.path}?${r.query}`).sort() };
        };
        const sdk = await run(new WebApi(mock.url, getBearerHandler(TOKEN)) as unknown as Connection);
        const native = await run(createAdoConnection({ orgUrl: mock.url, token: TOKEN }));
        expect(native).toEqual(sdk);
        expect(native.diff).toContain('src/new.ts');
    });
});
