/**
 * PullRequestService asked directly and through the Node server, which passes
 * it on: the same answers and the same calls to GitHub, so what is cached and
 * what a write drops too, as in the snapshots. Each server has its own fake
 * GitHub in the same state. Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ProjectService, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';
import { GITHUB_TOKEN, startFakeGitHub, type FakeGitHub, type FakePull } from '../helpers/fake-github';
import { expectLogged, loggedAnswer, loggedUpdates } from './answer-log';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const why = rustFrontUnavailable();

type Body = Record<string, unknown>;
interface Side { front: RustFront; github: FakeGitHub; ids: Map<string, string> }

const ELSEWHERE = { base: '1'.repeat(40), head: '2'.repeat(40) };
const REMOTE_DIFF = [
    'diff --git a/src/new.ts b/src/new.ts', 'new file mode 100644', '--- /dev/null', '+++ b/src/new.ts', '@@ -0,0 +1 @@', '+export {};',
    'diff --git a/src/x.ts b/src/x.ts', '--- a/src/x.ts', '+++ b/src/x.ts', '@@ -2,2 +2,2 @@', ' two', '-three', '+THREE', '',
].join('\n');

describe.skipIf(why !== undefined)(`Rust front pull requests${why ? ` [skipped: ${why}]` : ''}`, () => {
    /** Asked through its Node server, and directly. */
    let node: Side;
    let rust: Side;
    let log: unknown[];
    let dir: string;
    let local: { base: string; head: string; diff: string };

    const makeRepo = (name: string, remote?: string) => {
        const root = path.join(dir, name);
        fs.mkdirSync(root, { recursive: true });
        const git = (...args: string[]) => execFileSync('git', [
            '-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args,
        ], { cwd: root, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z' } });
        const commit = (text: string) => {
            fs.writeFileSync(path.join(root, 'a.txt'), text);
            git('add', '-A');
            git('commit', '-q', '-m', 'c');
            return git('rev-parse', 'HEAD').trim();
        };
        git('init', '-q', '-b', 'main');
        if (remote) {git('remote', 'add', 'origin', remote);}
        const lines = Array.from({ length: 30 }, (_, i) => `line ${i}`);
        const base = commit(`${lines.join('\n')}\n`);
        lines[2] = 'line é';
        const head = commit(`${lines.join('\n')}\n`);
        return { root, base, head, diff: git('diff', base, head) };
    };
    const start = async (): Promise<Side> => {
        const pulls: FakePull[] = [
            { number: 1, title: 'First change', head: local.head, base: local.base, diff: local.diff, createdAt: '2026-03-01T00:00:00Z' },
            { number: 2, title: 'A draft', draft: true, login: 'me', ...ELSEWHERE, diff: REMOTE_DIFF, createdAt: '2026-03-03T00:00:00Z' },
            { number: 3, title: 'Second change', mergeable: false, head: '3'.repeat(40), base: local.base, diff: REMOTE_DIFF, createdAt: '2026-03-02T00:00:00Z' },
            { number: 4, title: 'Merged one', state: 'closed', merged: true, head: '4'.repeat(40), base: local.base, diff: '', createdAt: '2026-02-02T00:00:00Z' },
            { number: 5, title: 'Closed one', state: 'closed', head: '5'.repeat(40), base: local.base, diff: '', createdAt: '2026-02-03T00:00:00Z' },
        ];
        const github = await startFakeGitHub(pulls, {
            [`src/x.ts@${ELSEWHERE.base}`]: 'one\ntwo\nthree\n', [`src/x.ts@${ELSEWHERE.head}`]: 'one\ntwo\nTHREE\n',
            [`src/new.ts@${ELSEWHERE.head}`]: 'export {};\n',
        });
        const front = await startRustFront('127.0.0.1', { COC_TEST_GITHUB_API: github.url, COC_STORE_OWNER_SQLITE: 'server' });
        return { front, github, ids: new Map() };
    };
    const token = (value: string | undefined) => {
        for (const side of [node, rust]) {
            fs.writeFileSync(path.join(side.front.dataDir, 'providers.json'), JSON.stringify({ providers: value ? { github: { token: value } } : {} }));
        }
    };
    const call = async (side: Side, method: string, { repoId, ...rest }: Body) => {
        const id = side.ids.get(String(repoId)) ?? repoId;
        const body = { ...rest, ...(id ? { repoId: id } : {}) };
        const res = await fetch(`${side.front.url}/rpc/coc.v1.PullRequestService/${method}${side === node ? '?node' : ''}`, {
            method: 'POST', headers: { 'content-type': 'application/json', 'accept-encoding': 'identity' }, body: JSON.stringify(body),
        });
        // When this server saved a chat, progress or a recent one: its own time.
        const saved = /Chat|Progress|Recent/.test(method) ? /"(createdAt|updatedAt|openedAt)":"2[^"]+"/g : /"(fetchedAt)":"[^"]+"/g;
        const text = (await res.text()).replace(saved, '"$1":"then"').replaceAll(JSON.stringify(id ?? ''), '"<repo>"');
        return { status: res.status, type: res.headers.get('content-type'), text, github: side.github.takeRequests() };
    };
    const keep = (method: string, body: Body, { status, text, github }: Awaited<ReturnType<typeof call>>) => {
        const repos = Object.fromEntries([...rust.ids].map(([name, id]) => [id, `<${name}>`]));
        log.push([loggedAnswer(`${method} ${JSON.stringify(body)}`, status, text, repos), ...loggedUpdates(github)]);
    };
    /** Asks both, which must answer and call GitHub alike. */
    const same = async (method: string, body: Body, status = 200) => {
        const [fromNode, fromRust] = [await call(node, method, body), await call(rust, method, body)];
        expect(fromRust, `${method} ${JSON.stringify(body)}`).toEqual(fromNode);
        expect(fromNode.status, fromNode.text).toBe(status);
        keep(method, body, fromRust);
        return { ...fromNode, json: JSON.parse(fromNode.text) };
    };

    beforeAll(async () => {
        dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-front-prs-')));
        const app = makeRepo('app', 'https://github.com/acme/app.git');
        local = app;
        const copy = makeRepo('copy', 'https://github.com/acme/app');
        const plain = makeRepo('plain');
        const gitlab = makeRepo('gitlab', 'https://gitlab.com/acme/app.git');
        [node, rust] = await Promise.all([start(), start()]);
        token(GITHUB_TOKEN);
        for (const { front, ids } of [node, rust]) {
            const projects = createCocClient(ProjectService, createCocTransport({ baseUrl: front.url }));
            for (const [name, { root }] of Object.entries({ app, copy, plain, gitlab })) {
                ids.set(name, (await projects.createRepo({ rootPath: root, name })).repo!.id);
            }
        }
    }, 120_000);
    afterAll(async () => {
        await Promise.all([node, rust].flatMap(side => side ? [side.front.close(), side.github.close()] : []));
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    });

    beforeEach(() => { log = []; });
    afterEach(() => expectLogged(log));

    it('lists pull requests', async () => {
        const list = (body: Body = {}) => same('ListPullRequests', { repoId: 'app', ...body });
        const open = await list();
        expect(open.json.pullRequests.map((p: { number: number }) => p.number)).toEqual([2, 3, 1]);
        expect(open.json.pullRequests[0].diffStats).toEqual({ additions: 2, deletions: 1, changedFiles: 2 });
        expect(open.github.length).toBe(4);
        expect((await list({ pageSize: 2 })).github).toEqual([]);
        const first = await list({ pageSize: 1 });
        await list({ pageSize: 1, pageToken: first.json.nextPageToken });
        await list({ filter: 'PULL_REQUEST_FILTER_MERGED' });
        await list({ filter: 'PULL_REQUEST_FILTER_CLOSED', pageSize: 1 });
        await list({ filter: 'PULL_REQUEST_FILTER_ALL' });
        await list({ query: 'CHANGE', pageSize: 1 });
        await list({ query: 'CHANGE', pageSize: 1, pageToken: '1' });
        await list({ mine: true });
        expect((await list({ refresh: true })).github.length).toBe(4);
    });

    it('reads one pull request and what belongs to it', async () => {
        for (const number of [1, 2, 3, 4]) {
            await same('GetPullRequest', { repoId: 'app', number });
        }
        expect((await same('GetPullRequest', { repoId: 'app', number: 2 })).json.pullRequest.viewerIsAuthor).toBe(true);
        for (const method of ['ListPullRequestCommits', 'ListPullRequestChecks', 'ListReviewers', 'ListReviewThreads']) {
            expect((await same(method, { repoId: 'app', number: 1 })).github.length, method).toBeGreaterThan(0);
            expect((await same(method, { repoId: 'app', number: 1 })).github, method).toEqual([]);
            await same(method, { repoId: 'app', number: 1, refresh: true });
        }
        await same('GetPullRequest', { repoId: 'app', number: 1, refresh: true });
        await same('GetCheckLog', { repoId: 'app', number: 1, checkId: 'check-11', tailLines: 2 });
        await same('GetCheckLog', { repoId: 'app', number: 1, checkId: 'check-99' }, 404);
    });

    it('finds the pull requests of a commit', async () => {
        const find = (sha: string, status?: number) => same('ListCommitPullRequests', { repoId: 'app', sha }, status);
        const found = await find(local.base);
        expect(found.json.pullRequests.map((p: { number: number }) => p.number)).toEqual([3, 1, 5, 4]);
        expect(found.github.length).toBe(1);
        await find(ELSEWHERE.head);
        await find('9'.repeat(40), 500);
        for (const sha of ['main', '123456', 'g'.repeat(40), `${local.head}\n`, 'a'.repeat(65)]) {
            expect((await find(sha, 400)).github).toEqual([]);
        }
        for (const [status, message] of [[403, 'Forbidden for you'], [401, 'Bad credentials'], [404, 'Not Found'], [500, 'Broken']] as const) {
            for (const { github } of [node, rust]) {github.fail.set('/commits/', { status, message });}
            const [fromNode, fromRust] = await Promise.all([node, rust].map(side => call(side, 'ListCommitPullRequests', { repoId: 'app', sha: local.head })));
            expect(fromRust, String(status)).toEqual(fromNode);
            keep('ListCommitPullRequests', { status }, fromRust);
            expect(fromRust.status).not.toBe(200);
        }
        for (const { github } of [node, rust]) {github.fail.clear();}
        await same('ListCommitPullRequests', { repoId: 'nowhere', sha: local.head }, 404);
        await same('ListCommitPullRequests', { repoId: 'plain', sha: local.head }, 401);
    });

    it('reads diffs and file sides, from the clone or from GitHub', async () => {
        const diff = (body: Body, status?: number) => same('GetPullRequestDiff', { repoId: 'app', ...body }, status);
        expect((await diff({ number: 1 })).json.diff).toBe(local.diff);
        await diff({ number: 2, path: 'src/x.ts' });
        await diff({ number: 2, path: 'none.ts' });
        expect((await diff({ number: 1, path: 'a.txt', fullContext: true })).json.diff).toContain('line 29');
        expect((await diff({ number: 2, path: 'src/x.ts', fullContext: true })).json.diff).toContain('+THREE');
        expect((await diff({ number: 3, path: 'src/x.ts', fullContext: true })).json.fullContextUnavailableReason).toBe('file-content-unavailable');
        expect((await diff({ number: 1, path: 'a.txt', sides: true })).json.sides.head.content).toContain('line é');
        await diff({ number: 2, path: 'src/x.ts', sides: true });
        await diff({ number: 2, path: 'src/new.ts', sides: true });
        await diff({ number: 2, path: 'none.ts', sides: true }, 404);
        await diff({ number: 2, path: '../secret', sides: true }, 500);
        await diff({ number: 3, path: 'src/x.ts', sides: true }, 404);
        await diff({ number: 2, sides: true }, 400);
    });

    it('writes to GitHub and drops the reads it changed', async () => {
        const on = { repoId: 'app', number: 1 };
        await same('ListReviewThreads', on);
        await same('CreateReviewComment', { ...on, body: 'A line', position: { path: '/a.txt', startLine: 2, endLine: 3, onOldSide: true } });
        expect((await same('ListReviewThreads', on)).github.length).toBeGreaterThan(0);
        await same('CreateReviewComment', { ...on, body: 'General' });
        await same('CreateReviewComment', { ...on, body: 'A reply', parentId: '501' });
        await same('CreateReviewComment', { ...on, body: 'A reply', parentId: 'comment-701' }, 400);
        const thread = (status: string, expected?: number) => same('UpdateReviewThread', { ...on, thread: { id: '501', status }, updateMask: 'status' }, expected);
        await thread('resolved');
        await thread('wont-fix', 400);
        await same('UpdateReviewThread', { ...on, thread: { id: '502' }, updateMask: 'resolved' });
        await same('ListReviewThreads', on);
        await same('SubmitReview', { ...on, event: 'REVIEW_EVENT_APPROVE', body: 'Yes', comments: [{ position: { path: 'a.txt', endLine: 3 }, body: 'Here' }] });
        await same('SubmitReview', { ...on, event: 'REVIEW_EVENT_REQUEST_CHANGES' }, 400);
        await same('SubmitReview', { ...on, event: 'REVIEW_EVENT_REJECT' }, 400);
        expect((await same('ListReviewers', on)).github.length).toBeGreaterThan(0);
        await same('UpdateReviewer', { ...on, reviewerId: 'bob', required: true }, 501);
        await same('SetAutoMerge', { ...on, enabled: true, mergeMethod: 'squash' }, 400);
        await same('SetAutoMerge', { ...on, enabled: false });
        const waiting = await same('SetAutoMerge', { ...on, number: 3, enabled: true, mergeMethod: 'squash' });
        expect(waiting.github.join('\n')).toContain('enablePullRequestAutoMerge');
        await same('MergePullRequest', { ...on, number: 2 }, 400);
        await same('MergePullRequest', { ...on, number: 3 }, 400);
        await same('MergePullRequest', { ...on, expectedHeadSha: 'a'.repeat(40) }, 400);
        await same('MergePullRequest', { ...on, mergeMethod: 'squash', commitTitle: 'T', commitMessage: 'M', deleteSourceBranch: true, expectedHeadSha: local.head });
        expect((await same('GetPullRequest', on)).json.pullRequest.state).toBe('PULL_REQUEST_STATE_MERGED');
        // The diffs of unchanged commits are not read again.
        const left = await same('ListPullRequests', { repoId: 'app' });
        expect(left.json.pullRequests.length).toBe(2);
        expect(left.github.length).toBe(1);
        await same('MergePullRequest', on, 400);
    });

    it('keeps the chats, review progress and recent pull requests of a repo and its clones', async () => {
        const numbers = (answer: { json: { chats?: { number: number }[] } }) => (answer.json.chats ?? []).map(c => c.number);
        for (const [repoId, number, chatId] of [['app', 12, 'queue_one'], ['copy', 3, 'two'], ['app', 9, 'one'], ['plain', 1, 'three']] as const) {
            await same('UpdatePullRequestChat', { repoId, number, chatId });
        }
        expect(numbers(await same('ListPullRequestChats', { repoId: 'copy' }))).toEqual([3, 9, 12]);
        expect(numbers(await same('ListPullRequestChats', { repoId: 'app', chatId: 'queue_one' }))).toEqual([9, 12]);
        expect(numbers(await same('ListPullRequestChats', { repoId: 'app', number: 3 }))).toEqual([3]);
        expect(numbers(await same('ListPullRequestChats', { repoId: 'app', number: -3 }))).toEqual([]);
        expect(numbers(await same('ListPullRequestChats', { repoId: 'plain' }))).toEqual([1]);
        await same('UpdatePullRequestChat', { repoId: 'app', number: 9 });
        // The chat is gone, so it is only unbound.
        await same('UpdatePullRequestChat', { repoId: 'app', number: 12, archiveBoundChat: true });
        await same('UpdatePullRequestChat', { repoId: 'app', number: 12, archiveBoundChat: true }, 404);
        expect(numbers(await same('ListPullRequestChats', { repoId: 'app' }))).toEqual([3]);

        const progress = { repoId: 'app', number: 1, headSha: ' h1 ', reviewedFiles: ['a', '', 'b', 'a'], visitedFiles: ['c'], lastSelectedFile: 'b' };
        const save = async (body: Body, status?: number) => {
            const [fromNode, fromRust] = await Promise.all([node, rust].map(side => call(side, 'UpdateReviewProgress', { progress: { ...body, repoId: side.ids.get(String(body.repoId)) ?? body.repoId } })));
            const plain = (answer: typeof fromNode, side: Side) => ({ ...answer, text: answer.text.replaceAll(side.ids.get(String(body.repoId)) ?? '<none>', '<repo>') });
            expect(plain(fromRust, rust)).toEqual(plain(fromNode, node));
            expect(fromNode.status, fromNode.text).toBe(status ?? 200);
            keep('UpdateReviewProgress', body, plain(fromRust, rust));
        };
        await save(progress);
        expect((await same('GetReviewProgress', { repoId: 'copy', number: 1, headSha: 'h1' })).json.progress.reviewedFiles).toEqual(['a', 'b']);
        expect((await same('GetReviewProgress', { repoId: 'app', number: 1, headSha: 'h2' })).json.progress.reviewedFiles).toBeUndefined();
        for (const bad of [{ headSha: ' ' }, { headSha: '' }, { number: 0 }, { repoId: '' }]) {await save({ ...progress, ...bad }, 400);}
        await save({ ...progress, repoId: 'nowhere' }, 404);
        await same('UpdateReviewProgress', {}, 400);

        const recent = (change: Body, status?: number) => same('UpdateRecentPullRequests', { repoId: 'app', ...change }, status);
        for (let number = 1; number <= 12; number++) {await recent({ add: { number, title: ` PR ${number} `, url: `https://github.com/acme/app/pull/${number}?x=1#y` } });}
        await recent({ add: { number: 5, title: 'Again' } });
        await recent({ remove: 11 });
        const listed = (await same('ListRecentPullRequests', { repoId: 'copy' })).text;
        expect(JSON.parse(listed).pullRequests.map((p: { number: number }) => p.number)).toEqual([5, 12, 10, 9, 8, 7, 6, 4, 3]);
        for (const bad of [{}, { remove: 0 }, { add: { title: 'x' } }, { add: { number: 1, title: ' ' } }, { add: { number: 1, title: 'x', url: 'nope' } }, { add: { number: 1, title: 'x', url: 'https://u:p@github.com/x' } }]) {
            await recent(bad, 400);
        }
        for (const [method, body] of [
            ['ListPullRequestChats', {}], ['UpdatePullRequestChat', { repoId: 'app' }], ['UpdatePullRequestChat', { repoId: 'app', number: 1, chatId: 'c', archiveBoundChat: true }],
            ['GetReviewProgress', {}], ['GetReviewProgress', { repoId: 'app', headSha: 'h' }], ['GetReviewProgress', { repoId: 'app', number: 1 }], ['ListRecentPullRequests', {}],
        ] as const) {await same(method, body, 400);}
        await same('ListPullRequestChats', { repoId: 'nowhere' }, 404);
        await same('ListRecentPullRequests', { repoId: 'nowhere' }, 404);
    });

    it('refuses bad requests', async () => {
        const bad: [string, Body][] = [
            ['ListCommitPullRequests', {}], ['ListCommitPullRequests', { repoId: 'app' }],
            ['ListPullRequests', {}], ['ListPullRequests', { repoId: 'app', pageToken: 'x' }],
            ...['GetPullRequest', 'ListPullRequestCommits', 'ListPullRequestChecks', 'ListReviewers', 'ListReviewThreads', 'GetPullRequestDiff', 'SetAutoMerge', 'MergePullRequest', 'GetCheckLog', 'SubmitReview', 'CreateReviewComment', 'UpdateReviewThread', 'UpdateReviewer']
                .flatMap((method): [string, Body][] => [[method, {}], [method, { repoId: 'app' }]]),
            ['GetCheckLog', { repoId: 'app', number: 1 }], ['GetCheckLog', { repoId: 'app', number: 1, checkId: 'c', tailLines: -1 }],
            ['SubmitReview', { repoId: 'app', number: 1 }], ['SubmitReview', { repoId: 'app', number: 1, event: 'REVIEW_EVENT_COMMENT', body: ' ' }],
            ['SubmitReview', { repoId: 'app', number: 1, event: 'REVIEW_EVENT_COMMENT', comments: [{ body: 'x' }] }],
            ['SubmitReview', { repoId: 'app', number: 1, event: 'REVIEW_EVENT_COMMENT', comments: [{ body: '', position: { path: 'a', endLine: 1 } }] }],
            ['CreateReviewComment', { repoId: 'app', number: 1 }], ['CreateReviewComment', { repoId: 'app', number: 1, body: 'x', position: {} }],
            ['CreateReviewComment', { repoId: 'app', number: 1, body: 'x', position: { path: 'a' } }],
            ['CreateReviewComment', { repoId: 'app', number: 1, body: 'x', position: { path: 'a', startLine: 3, endLine: 1 } }],
            ['UpdateReviewThread', { repoId: 'app', number: 1 }], ['UpdateReviewThread', { repoId: 'app', number: 1, thread: { id: 't' } }],
            ['UpdateReviewThread', { repoId: 'app', number: 1, thread: { id: 't' }, updateMask: 'path' }],
            ['UpdateReviewThread', { repoId: 'app', number: 1, thread: { id: 't', status: 'odd' }, updateMask: 'status' }],
            ['UpdateReviewer', { repoId: 'app', number: 1 }],
        ];
        for (const [method, body] of bad) {await same(method, body, 400);}
        await same('GetPullRequest', { repoId: 'nowhere', number: 1 }, 404);
        await same('GetPullRequest', { repoId: 'app', number: 77 }, 404);
    });

    it('says why GitHub can not be asked', async () => {
        for (const repoId of ['plain', 'gitlab']) {
            expect((await same('ListPullRequests', { repoId }, 401)).json.details[0].debug.reason).toBe('unconfigured');
            await same('GetPullRequest', { repoId, number: 1 }, 401);
            await same('SetAutoMerge', { repoId, number: 1 }, 401);
        }
        for (const [status, message] of [[403, 'Forbidden for you'], [500, 'Broken'], [401, 'Bad credentials'], [404, 'Not Found']] as const) {
            for (const { github } of [node, rust]) {github.fail.set('/pulls/3', { status, message });}
            for (const method of ['GetPullRequest', 'ListReviewThreads', 'GetPullRequestDiff', 'SubmitReview']) {
                const both = [node, rust].map(side => call(side, method, { repoId: 'app', number: 3, refresh: true, ...(method === 'SubmitReview' ? { event: 'REVIEW_EVENT_APPROVE' } : {}) }));
                const [fromNode, fromRust] = await Promise.all(both);
                expect(fromRust, `${method} ${status}`).toEqual(fromNode);
                keep(method, { status }, fromRust);
            }
        }
        for (const { github } of [node, rust]) {github.fail.clear();}
        token('revoked');
        await same('GetPullRequest', { repoId: 'app', number: 5 }, 500);
        token(undefined);
        expect((await same('GetPullRequest', { repoId: 'app', number: 5 }, 401)).json.details[0].debug).toEqual({
            reason: 'unconfigured', detected: 'github', remoteUrl: 'https://github.com/acme/app.git',
        });
    });
});
