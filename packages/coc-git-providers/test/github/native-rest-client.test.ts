/**
 * The native GitHub REST client must behave like the `@octokit/rest` client it
 * replaced. Both drive the same adapters against one local fixture server
 * replaying recorded GitHub JSON; the requests they send (method, URL, body,
 * auth/accept/content-type headers), the adapter results and the errors
 * (`name`, `status`, `message`, `response`) must match.
 */

import * as fs from 'fs';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as path from 'path';
import { Octokit } from '@octokit/rest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { GitHubGraphqlResponseError, GitHubRequestError } from '@plusplusoneplusplus/coc-native';
import { GitHubIssuesAdapter } from '../../src/github/github-issues-adapter';
import { GitHubPullRequestsAdapter } from '../../src/github/github-pull-requests-adapter';
import { createGitHubRestApi, type GitHubRestApi } from '../../src/github/rest-client';

const TOKEN = 'ghp_fixture_token';
const fixture = (name: string) => fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8').trim();

interface Recorded {
    method: string;
    url: string;
    body: string;
    authorization?: string;
    accept?: string;
    contentType?: string;
}

interface Reply {
    status: number;
    body: string;
    contentType?: string;
    headers?: Record<string, string>;
}

const json = (body: string, status = 200, headers?: Record<string, string>): Reply =>
    ({ status, body, contentType: 'application/json; charset=utf-8', headers });

const reviews = (count: number, offset: number) => JSON.stringify(Array.from({ length: count }, (_, i) => ({
    id: offset + i,
    user: { login: `reviewer${offset + i}`, id: offset + i },
    state: i % 2 ? 'APPROVED' : 'CHANGES_REQUESTED',
    submitted_at: '2024-01-02T00:00:00Z',
    html_url: 'https://github.com/octo-org/hello/pull/42',
})));

function route(method: string, url: string, accept: string | undefined, body = ''): Reply {
    const [pathname, query = ''] = url.split('?');
    const key = `${method} ${pathname}`;
    const repo = '/repos/octo-org/hello';
    if (key === `GET ${repo}/pulls/42` && accept === 'application/vnd.github.diff') {
        return { status: 200, body: 'diff --git a/x b/x\n', contentType: 'application/vnd.github.diff; charset=utf-8' };
    }
    switch (key) {
        case `GET ${repo}/pulls`: return json(`[${fixture('pull.json')}]`);
        case `GET ${repo}/pulls/42`:
        case `POST ${repo}/pulls`:
        case `PATCH ${repo}/pulls/42`: return json(fixture('pull.json'), method === 'POST' ? 201 : 200);
        case `GET ${repo}/pulls/42/comments`: return json(fixture('review-comments.json'));
        case `GET ${repo}/pulls/42/reviews`:
            return json(new URLSearchParams(query).get('page') === '1' ? reviews(100, 1) : reviews(3, 101));
        case `GET ${repo}/pulls/42/commits`: return json(fixture('commits.json'));
        case `GET ${repo}/pulls/42/files`: return json('[{"filename":"src/a.ts"},{"filename":"README.md"}]');
        case `POST ${repo}/pulls/42/requested_reviewers`: return json(fixture('pull.json'), 201);
        case `GET ${repo}/commits/abc123/check-runs`: return json(fixture('check-runs.json'));
        case `GET ${repo}/commits/abc123/status`: return json(fixture('combined-status.json'));
        case `POST ${repo}/issues/42/comments`:
        case `POST ${repo}/issues/7/comments`: return json(fixture('issue-comment.json'), 201);
        case `GET ${repo}/issues/7/comments`: return json(`[${fixture('issue-comment.json')}]`);
        case `GET ${repo}/issues/7`:
        case `PATCH ${repo}/issues/7`: return json(fixture('issue.json'));
        case `POST ${repo}/issues`: return json(fixture('issue.json'), 201);
        case 'GET /search/issues':
            return query.includes('is%3Aissue')
                ? json(`{"total_count":1,"items":[${fixture('issue.json')}]}`)
                : json(fixture('search-prs.json'));
        case `GET ${repo}/contents/src%2Fa.ts`:
            return json('{"type":"file","encoding":"base64","size":5,"sha":"blob1","content":"aGVsbG8=\\n"}');
        case `GET ${repo}`: return json('{"id":1,"full_name":"octo-org/hello","private":false}');
        case 'GET /user': return json('{"login":"octocat","id":1}');
        case 'POST /graphql':
            if (body.includes('GraphqlErrors')) {
                return json('{"data":{"search":null},"errors":[{"type":"RATE_LIMITED","path":["search"],"message":"API rate limit exceeded"},{"message":"Second"}]}', 200, { 'x-github-request-id': 'req-1' });
            }
            if (body.includes('GraphqlUnauthorized')) return json('{"message":"Bad credentials","documentation_url":"https://docs.github.com/graphql"}', 401);
            if (body.includes('GraphqlBadGateway')) return { status: 502, body: '<html>bad gateway</html>', contentType: 'text/html' };
            if (body.includes('GraphqlSearch')) return json(`{"data":{"search":{"pageInfo":{"hasNextPage":true,"endCursor":"Y3Vyc29yOjE="},"nodes":[{"number":42,"title":"Fix"},{}]}}}`);
            if (body.includes('"m":"REBASE"')) {
                // GitHub refuses auto-merge with HTTP 200 and an errors array.
                return json('{"data":{"enablePullRequestAutoMerge":null},"errors":[{"type":"UNPROCESSABLE","path":["enablePullRequestAutoMerge"],"message":"Pull request Pull request is in clean status"}]}');
            }
            if (body.includes('disablePullRequestAutoMerge')) return json('{"data":{"disablePullRequestAutoMerge":{"pullRequest":{"id":"PR_1"}}}}');
            return json('{"data":{"enablePullRequestAutoMerge":{"pullRequest":{"id":"PR_1","autoMergeRequest":{"enabledAt":"2026-12-15T00:00:00Z","mergeMethod":"SQUASH"}}}}}');
        // Failures, keyed by pull number.
        case `GET ${repo}/pulls/401`: return json(fixture('unauthorized.json'), 401);
        case `GET ${repo}/pulls/404`: return json(fixture('not-found.json'), 404);
        case `GET ${repo}/pulls/403`:
            return json(fixture('rate-limited.json'), 403, {
                'x-ratelimit-limit': '5000', 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1700000000', 'x-ratelimit-resource': 'core',
            });
        case `GET ${repo}/pulls/422`: return json(fixture('validation-failed.json'), 422);
        case `GET ${repo}/pulls/502`: return { status: 502, body: '<html>bad gateway</html>', contentType: 'text/html' };
        default: return json('{"message":"Not Found"}', 404);
    }
}

let server: http.Server;
let baseUrl: string;
const recorded: Recorded[] = [];

beforeAll(async () => {
    server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', chunk => chunks.push(chunk));
        req.on('end', () => {
            const accept = req.headers.accept;
            recorded.push({
                method: req.method ?? '',
                url: req.url ?? '',
                body: Buffer.concat(chunks).toString('utf8'),
                authorization: req.headers.authorization,
                accept,
                contentType: req.headers['content-type'],
            });
            const reply = route(req.method ?? '', req.url ?? '', accept, Buffer.concat(chunks).toString('utf8'));
            res.writeHead(reply.status, { ...(reply.contentType ? { 'content-type': reply.contentType } : {}), ...reply.headers });
            res.end(reply.body);
        });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
});

const ownerRepo = { owner: 'octo-org', repo: 'hello' };
const octokitApi = () => new Octokit({ auth: TOKEN, baseUrl }) as unknown as GitHubRestApi;
const nativeApi = () => createGitHubRestApi({ token: TOKEN, baseUrl });

/** Run `scenario` on both clients; return each one's result and requests. */
async function both<T>(scenario: (api: GitHubRestApi) => Promise<T>) {
    const run = async (api: GitHubRestApi) => {
        const start = recorded.length;
        let outcome: { ok: true; value: T } | { ok: false; error: unknown };
        try {
            outcome = { ok: true, value: await scenario(api) };
        } catch (error) {
            outcome = { ok: false, error };
        }
        return { outcome, requests: recorded.slice(start) };
    };
    const octokit = await run(octokitApi());
    const native = await run(nativeApi());
    return { octokit, native };
}

async function expectSameResults<T>(scenario: (api: GitHubRestApi) => Promise<T>, options?: { anyOrder?: boolean }): Promise<T> {
    const { octokit, native } = await both(scenario);
    // Requests sent in parallel may reach the fake server in either order.
    const ordered = (requests: unknown[]) => options?.anyOrder ? [...requests].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))) : requests;
    expect(ordered(native.requests)).toEqual(ordered(octokit.requests));
    expect(native.outcome.ok && octokit.outcome.ok).toBe(true);
    expect(native.outcome).toEqual(octokit.outcome);
    return (native.outcome as { value: T }).value;
}

describe('native GitHub REST client parity with Octokit', () => {
    const prs = (api: GitHubRestApi) => new GitHubPullRequestsAdapter(api, ownerRepo);
    const issues = (api: GitHubRestApi) => new GitHubIssuesAdapter(api, ownerRepo);

    it('lists pull requests with the same query', async () => {
        const list = await expectSameResults(api => prs(api).listPullRequests('', {
            status: 'open', sourceBranch: 'feature/a b', targetBranch: 'main', top: 20, skip: 40,
        }));
        expect(list[0].number).toBe(42);
        expect(recorded.at(-1)!.url).toBe('/repos/octo-org/hello/pulls?state=open&head=octo-org%3Afeature%2Fa%20b&base=main&per_page=20&page=3');
    });

    it('searches by author', async () => {
        const list = await expectSameResults(api => prs(api).listPullRequests('', { status: 'closed', authorId: 'octocat', top: 5 }));
        expect(list[0].status).toBe('merged');
    });

    it('gets, creates and updates a pull request', async () => {
        await expectSameResults(api => prs(api).getPullRequest('', 42));
        await expectSameResults(api => prs(api).createPullRequest('', {
            title: 'Fix "bug"', description: 'line1\nline2', sourceBranch: 'feature/fix', targetBranch: 'main', isDraft: true,
        }));
        await expectSameResults(api => prs(api).updatePullRequest('', 42, { title: 'New title' }));
        await expectSameResults(api => prs(api).updatePullRequest('', 42, {}));
    });

    it('reads threads, comments, commits and diffs', async () => {
        await expectSameResults(api => prs(api).getThreads('', 42));
        await expectSameResults(api => prs(api).createThread('', 42, 'Thanks!'));
        await expectSameResults(api => prs(api).getCommits('', 42));
        const diff = await expectSameResults(api => prs(api).getDiff('', 42));
        expect(diff).toBe('diff --git a/x b/x\n');
    });

    it('pages reviews and requests reviewers', async () => {
        const reviewers = await expectSameResults(api => prs(api).getReviewers('', 42));
        expect(reviewers).toHaveLength(103);
        await expectSameResults(api => prs(api).addReviewers('', 42, ['hubot', 'octocat']));
    });

    it('collects check runs and commit statuses', async () => {
        // Check runs and statuses are fetched at once, so only the set of requests is fixed.
        const checks = await expectSameResults(api => prs(api).getChecks('', 42), { anyOrder: true });
        expect(checks.map(c => c.id)).toEqual(['check-9001', 'status-5005']);
        await expectSameResults(api => prs(api).getChecks('', 42, 'abc123'), { anyOrder: true });
    });

    it('file bytes and auto-merge', async () => {
        const bytes = await expectSameResults(api => prs(api).getFileBytes('', '/src/a.ts', 'sha1'));
        expect(Buffer.from(bytes).toString('utf8')).toBe('hello');
        await expectSameResults(api => prs(api).setAutoMerge('', 42, true, { mergeMethod: 'squash' }));
        await expectSameResults(api => prs(api).setAutoMerge('', 42, false));
    });

    it('rejects an auto-merge refusal sent as HTTP 200 with errors, with GitHub\'s message', async () => {
        const { octokit, native } = await both(api => prs(api).setAutoMerge('', 42, true, { mergeMethod: 'rebase' }));
        expect(native.requests).toEqual(octokit.requests);
        for (const outcome of [octokit.outcome, native.outcome]) {
            expect(outcome.ok).toBe(false);
            expect((outcome as { error: unknown }).error).toMatchObject({
                name: 'AutoMergeRefusedError', reason: 'clean', transient: true,
                message: 'Pull request Pull request is in clean status',
            });
        }
    });

    it('issues work items', async () => {
        await expectSameResults(api => issues(api).getWorkItem(7));
        await expectSameResults(api => issues(api).createWorkItem('', 'Issue', { title: 'Crash', description: 'trace', labels: ['crash'] }));
        await expectSameResults(api => issues(api).updateWorkItem(7, { state: 'closed', assigneeIds: ['hubot'] }));
        await expectSameResults(api => issues(api).searchWorkItems('crash', undefined, 15));
        await expectSameResults(api => issues(api).getComments(7));
        await expectSameResults(api => issues(api).addComment(7, 'Thanks!'));
    });

    it('reads a repository and the signed-in user', async () => {
        const repo = await expectSameResults(api => api.repos.get(ownerRepo).then(r => r.data));
        expect(repo).toMatchObject({ full_name: 'octo-org/hello' });
        const user = await expectSameResults(api => api.users.getAuthenticated({}).then(r => r.data));
        expect(user.login).toBe('octocat');
    });

    it('sends GraphQL queries with variables and returns data', async () => {
        const data = await expectSameResults(api => api.graphql<{ search: { nodes: unknown[] } }>(
            'query GraphqlSearch($q: String!, $first: Int!, $after: String) { search(type: ISSUE, query: $q, first: $first, after: $after) { nodes { number } } }',
            { q: 'is:pr repo:octo-org/hello sort:updated-desc', first: 25, after: null },
        ));
        expect(data.search.nodes).toHaveLength(2);
        const sent = JSON.parse(recorded.at(-1)!.body);
        expect(Object.keys(sent)).toEqual(['query', 'variables']);
        expect(sent.variables).toEqual({ q: 'is:pr repo:octo-org/hello sort:updated-desc', first: 25, after: null });
        // No variables: the body carries only the query.
        await expectSameResults(api => api.graphql('query GraphqlSearch { viewer { login } }'));
        expect(recorded.at(-1)!.body).toBe('{"query":"query GraphqlSearch { viewer { login } }"}');
        // `operationName` and `headers` are options, not variables.
        await expectSameResults(api => api.graphql('query GraphqlSearch { viewer { login } }', {
            operationName: 'GraphqlSearch', login: 'octocat', headers: { 'x-extra': '1' },
        }));
        expect(JSON.parse(recorded.at(-1)!.body)).toEqual({
            query: 'query GraphqlSearch { viewer { login } }', operationName: 'GraphqlSearch', variables: { login: 'octocat' },
        });
    });

    it('throws GraphqlResponseError like Octokit when the response has errors', async () => {
        const { octokit, native } = await both(api => api.graphql('query GraphqlErrors { search { nodes { number } } }', { first: 1 }));
        expect(native.requests).toEqual(octokit.requests);
        expect(octokit.outcome.ok).toBe(false);
        expect(native.outcome.ok).toBe(false);
        const expected = (octokit.outcome as { error: any }).error;
        const actual = (native.outcome as { error: any }).error;
        expect(actual).toBeInstanceOf(GitHubGraphqlResponseError);
        expect(actual.name).toBe(expected.name);
        expect(actual.name).toBe('GraphqlResponseError');
        expect(actual.message).toBe(expected.message);
        expect(actual.message).toBe('Request failed due to following response errors:\n - API rate limit exceeded\n - Second');
        expect(actual.errors).toEqual(expected.errors);
        expect(actual.data).toEqual(expected.data);
        expect(actual.response).toEqual(expected.response);
        expect(actual.request).toEqual(expected.request);
        expect(actual.headers['x-github-request-id']).toBe(expected.headers['x-github-request-id']);
        expect(actual.headers['content-type']).toBe(expected.headers['content-type']);
    });

    it.each([
        ['GraphqlUnauthorized', 401, 'unauthorized'],
        ['GraphqlBadGateway', 502, 'http'],
    ] as const)('maps a GraphQL HTTP failure (%s) to RequestError like Octokit', async (operation, status, kind) => {
        const { octokit, native } = await both(api => api.graphql(`query ${operation} { viewer { login } }`, { a: 1 }));
        expect(native.requests).toEqual(octokit.requests);
        const expected = (octokit.outcome as { error: any }).error;
        const actual = (native.outcome as { error: any }).error;
        expect(actual).toBeInstanceOf(GitHubRequestError);
        expect(actual.name).toBe(expected.name);
        expect(actual.status).toBe(expected.status);
        expect(actual.status).toBe(status);
        expect(actual.message).toBe(expected.message);
        expect(actual.response.data).toEqual(expected.response.data);
        expect(JSON.parse(actual.request.body)).toEqual(expected.request.body);
        expect(actual.request.headers.authorization).toBe(expected.request.headers.authorization);
        expect(actual.kind).toBe(kind);
    });

    it('rejects reserved GraphQL variable names like Octokit', async () => {
        for (const key of ['query', 'method', 'url']) {
            const expected = await octokitApi().graphql('{ x }', { [key]: 1 }).catch(e => e);
            const actual = await nativeApi().graphql('{ x }', { [key]: 1 }).catch(e => e);
            expect(actual.message).toBe(expected.message);
        }
    });

    it.each([
        [401, 'unauthorized'],
        [403, 'rate-limited'],
        [404, 'not-found'],
        [422, 'http'],
        [502, 'http'],
    ] as const)('maps HTTP %i like Octokit (%s)', async (status, kind) => {
        const { octokit, native } = await both(api => prs(api).getPullRequest('', status));
        expect(native.requests).toEqual(octokit.requests);
        expect(octokit.outcome.ok).toBe(false);
        expect(native.outcome.ok).toBe(false);
        const expected = (octokit.outcome as { error: any }).error;
        const actual = (native.outcome as { error: any }).error;
        expect(actual).toBeInstanceOf(GitHubRequestError);
        expect(actual.name).toBe(expected.name);
        expect(actual.status).toBe(expected.status);
        expect(actual.message).toBe(expected.message);
        expect(actual.response.status).toBe(expected.response.status);
        expect(actual.response.data).toEqual(expected.response.data);
        expect(actual.response.headers['x-ratelimit-remaining']).toBe(expected.response.headers['x-ratelimit-remaining']);
        expect(actual.request.headers.authorization).toBe(expected.request.headers.authorization);
        expect(actual.kind).toBe(kind);
        if (kind === 'rate-limited') {
            expect(actual.rateLimit).toMatchObject({ limit: 5000, remaining: 0, reset: 1700000000, resource: 'core' });
        }
    });

    it('reports a refused connection as status 500, as Octokit does', async () => {
        const closed = http.createServer();
        await new Promise<void>(resolve => closed.listen(0, '127.0.0.1', resolve));
        const deadUrl = `http://127.0.0.1:${(closed.address() as AddressInfo).port}`;
        await new Promise<void>(resolve => closed.close(() => resolve()));
        const expected = await new Octokit({ auth: TOKEN, baseUrl: deadUrl }).pulls.get({ ...ownerRepo, pull_number: 1 }).catch(e => e);
        const actual = await createGitHubRestApi({ token: TOKEN, baseUrl: deadUrl }).pulls.get({ ...ownerRepo, pull_number: 1 }).catch(e => e);
        expect(actual.status).toBe(expected.status);
        expect(actual.status).toBe(500);
        expect(actual.kind).toBe('network');
        expect(actual.response).toBeUndefined();
    });
});
