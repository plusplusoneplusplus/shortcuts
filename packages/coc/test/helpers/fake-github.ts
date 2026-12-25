/**
 * A small GitHub API with a few pull requests of `acme/app`, for servers
 * started with COC_TEST_GITHUB_API=<url>. Writes change what later reads
 * answer, and `takeRequests()` tells which calls were made.
 */
import * as http from 'http';
import type { AddressInfo } from 'net';

export const GITHUB_TOKEN = 'fake-token';

export interface FakePull {
    number: number;
    title: string;
    login?: string;
    draft?: boolean;
    state?: 'open' | 'closed';
    merged?: boolean;
    mergeable?: boolean;
    head: string;
    base: string;
    diff: string;
    createdAt: string;
    /** Its source branch; `topic-<number>` by default. */
    branch?: string;
    /** The build of its head failed: because of the change, or of the network. */
    ci?: 'broken' | 'network';
}

export interface FakeGitHub {
    url: string;
    pulls: FakePull[];
    /** `path@sha` to text. */
    files: Map<string, string>;
    /** What the next calls whose path has this text answer. */
    fail: Map<string, { status: number; message: string }>;
    /** `METHOD path body` of every call since the last time, in order of text. */
    takeRequests(): string[];
    close(): Promise<void>;
}

const user = (login: string) => ({ id: login.length * 100, login, avatar_url: `https://avatars.example/${login}` });
const AT = '2026-03-04T05:06:07Z';

export async function startFakeGitHub(pulls: FakePull[], files: Record<string, string> = {}): Promise<FakeGitHub> {
    const requests: string[] = [];
    const fail: FakeGitHub['fail'] = new Map();
    const contents = new Map(Object.entries(files));
    const threads = [{ id: 501, resolved: false }, { id: 502, resolved: true }];
    const comment = (id: number, extra: object) => ({
        id, user: user('rev'), created_at: AT, updated_at: AT, body: `comment ${id}`, html_url: `https://github.com/acme/app/pull/1#r${id}`, ...extra,
    });
    const lineComments: Record<string, unknown>[] = [
        comment(501, { path: 'a.txt', line: 3, start_line: 2, side: 'RIGHT' }),
        comment(502, { path: 'a.txt', line: 4, side: 'LEFT' }),
        comment(503, { path: 'a.txt', line: 3, side: 'RIGHT', in_reply_to_id: 501 }),
    ];
    const reviews: Record<string, unknown>[] = [
        { id: 601, user: user('rev'), state: 'APPROVED', body: 'Looks **good**', submitted_at: AT, html_url: 'https://github.com/acme/app/pull/1#review-601' },
        { id: 602, user: user('me'), state: 'CHANGES_REQUESTED', body: '', submitted_at: AT },
    ];
    const issueComments: Record<string, unknown>[] = [comment(701, {})];
    const pullJson = (p: FakePull) => ({
        id: p.number + 9000, node_id: `PR_${p.number}`, number: p.number, title: p.title, body: `About ${p.title} é 😀`, user: user(p.login ?? 'ann'),
        state: p.state ?? 'open', draft: p.draft ?? false, merged_at: p.merged ? AT : null, closed_at: p.state === 'closed' ? AT : null,
        created_at: p.createdAt, updated_at: AT, html_url: `https://github.com/acme/app/pull/${p.number}`,
        head: { ref: p.branch ?? `topic-${p.number}`, sha: p.head, repo: { full_name: 'acme/app' } }, base: { ref: 'main', sha: p.base },
        labels: [{ name: 'bug' }], mergeable: p.mergeable ?? true, mergeable_state: p.mergeable === false ? 'dirty' : 'clean',
        requested_reviewers: [user('bob')], requested_teams: [], auto_merge: null,
    });

    const answer = (method: string, url: URL, accept: string, body: Record<string, unknown>): [number, unknown] => {
        const path = url.pathname;
        const repo = /^\/repos\/acme\/app(\/.*)?$/.exec(path)?.[1] ?? '';
        if (path === '/user') {return [200, user('me')];}
        if (path === '/graphql') {
            const query = String(body.query);
            if (query.startsWith('query($owner')) {
                const nodes = threads.map(t => ({ id: `T_${t.id}`, isResolved: t.resolved, comments: { nodes: [{ databaseId: t.id }] } }));
                return [200, { data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } } } } }];
            }
            if (query.includes('search(type: ISSUE')) {
                const { q } = body.variables as { q: string };
                const state = (p: FakePull) => p.merged ? 'merged' : p.state ?? 'open';
                const found = pulls.filter(p => !/is:(open|merged|closed)/.test(q) || q.includes(`is:${state(p)}`));
                return [200, { data: { search: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: found.map(p => ({
                    number: p.number, title: p.title, url: pullJson(p).html_url, isDraft: p.draft ?? false, state: state(p).toUpperCase(), merged: p.merged ?? false,
                    headRefName: pullJson(p).head.ref, baseRefName: 'main', author: { login: p.login ?? 'ann', id: 'U_1' },
                    // The rollup is cut, so the checks of the head are read.
                    commits: { nodes: [{ commit: { oid: p.head, statusCheckRollup: { state: 'SUCCESS', contexts: { pageInfo: { hasNextPage: true }, nodes: [] } } } }] },
                })) } } }];
            }
            if (/ReviewThread/.test(query)) {
                const id = /T_(\d+)/.exec(JSON.stringify(body.variables))?.[1];
                for (const t of threads) {if (String(t.id) === id) {t.resolved = !/unresolveReviewThread/.test(query);}}
                return [200, { data: {} }];
            }
            if (/enablePullRequestAutoMerge/.test(query)) {
                // Like GitHub, which merges what is ready at once and takes no order for it.
                const waits = pulls.some(p => p.mergeable === false && JSON.stringify(body.variables).includes(`"PR_${p.number}"`));
                const autoMergeRequest = { enabledAt: AT, mergeMethod: 'SQUASH', enabledBy: { login: 'me' } };
                return [200, waits ? { data: { enablePullRequestAutoMerge: { pullRequest: { id: 'x', autoMergeRequest } } } } : { errors: [{ message: 'Pull request is in clean status' }] }];
            }
            return [200, { data: {} }];
        }
        if (path === '/repos/acme/app') {return [200, { full_name: 'acme/app' }];}
        if (repo === '/pulls') {
            if (method === 'POST') {
                const made: FakePull = { number: pulls.length + 1, title: String(body.title), branch: String(body.head), draft: body.draft === true, head: 'e'.repeat(40), base: 'f'.repeat(40), diff: '', createdAt: AT };
                pulls.push(made);
                return [201, pullJson(made)];
            }
            const state = url.searchParams.get('state') ?? 'open';
            const branch = url.searchParams.get('head')?.split(':')[1];
            return [200, pulls.filter(p => (p.state ?? 'open') === state).map(pullJson).filter(p => !branch || p.head.ref === branch)];
        }
        const one = /^\/pulls\/(\d+)(\/.*)?$/.exec(repo);
        const pull = one && pulls.find(p => p.number === Number(one[1]));
        if (one && !pull) {return [404, { message: 'Not Found' }];}
        if (pull) {
            const rest = one[2] ?? '';
            if (rest === '') {return [200, accept.includes('diff') ? pull.diff : pullJson(pull)];}
            if (rest === '/commits') {
                const sha = pull.head;
                return [200, [{
                    sha, html_url: `https://github.com/acme/app/commit/${sha}`, author: user('ann'), committer: null,
                    commit: { message: 'Fix it\n\nThe body.', author: { name: 'Ann', email: 'ann@example.com', date: AT }, committer: { name: 'Ann', date: AT } },
                }]];
            }
            if (rest === '/comments' && method === 'GET') {return [200, lineComments];}
            if (rest === '/comments') {
                const made = comment(800 + lineComments.length, body);
                lineComments.push(made);
                return [201, made];
            }
            const reply = /^\/comments\/(\d+)\/replies$/.exec(rest);
            if (reply) {
                const made = comment(800 + lineComments.length, { ...body, in_reply_to_id: Number(reply[1]), path: 'a.txt', line: 3 });
                lineComments.push(made);
                return [201, made];
            }
            if (rest === '/reviews' && method === 'GET') {return [200, reviews];}
            if (rest === '/reviews') {
                if (body.event === 'REQUEST_CHANGES' && !body.body) {return [422, { message: 'Unprocessable: body needed' }];}
                const made = { id: 900 + reviews.length, user: user('me'), state: body.event, body: body.body, submitted_at: AT, html_url: 'https://github.com/acme/app/pull/1#new' };
                reviews.push(made);
                return [200, made];
            }
            if (rest === '/merge') {
                pull.state = 'closed';
                pull.merged = true;
                return [200, { merged: true, sha: 'c'.repeat(40) }];
            }
        }
        if (/^\/issues\/\d+\/comments$/.test(repo)) {
            if (method === 'GET') {return [200, issueComments];}
            const made = comment(750 + issueComments.length, body);
            issueComments.push(made);
            return [201, made];
        }
        const commit = /^\/commits\/(\w+)\/pulls$/.exec(repo);
        if (commit) {
            const found = pulls.filter(p => p.head === commit[1] || p.base === commit[1]);
            return found.length ? [200, found.map(pullJson)] : [422, { message: `No commit found for SHA: ${commit[1]}` }];
        }
        const failed = pulls.find(p => p.ci && (repo.includes(p.head) || repo.startsWith(`/actions/runs/${p.number}/`) || repo === `/actions/jobs/${p.number}/logs`));
        if (failed) {
            const { number } = failed;
            const job = { id: number, name: 'build', status: 'completed', conclusion: 'failure', started_at: AT, completed_at: AT };
            const link = `https://github.com/acme/app/actions/runs/${number}/job/${number}`;
            if (/\/check-runs$/.test(repo)) {return [200, { total_count: 1, check_runs: [{ ...job, html_url: link, details_url: link, app: { name: 'Actions', slug: 'github-actions' } }] }];}
            if (/\/jobs$/.test(repo)) {return [200, { jobs: [{ ...job, run_attempt: 1, steps: [] }] }];}
            if (/\/logs$/.test(repo)) {return [200, `2026-03-04T05:06:07.123Z one\n2026-03-04T05:06:08.123Z ${failed.ci === 'network' ? 'npm error code ECONNRESET' : '##[error]é is wrong'}\n`];}
            if (/\/rerun-failed-jobs$/.test(repo)) {return [201, {}];}
        }
        if (/\/check-runs$/.test(repo)) {
            return [200, { total_count: 2, check_runs: [
                { id: 11, name: 'build', status: 'completed', conclusion: 'success', started_at: AT, completed_at: '2026-03-04T05:07:07Z', app: { name: 'Actions', slug: 'github-actions' }, html_url: 'https://github.com/acme/app/actions/runs/1/job/11', details_url: 'https://github.com/acme/app/actions/runs/1/job/11', output: { title: 'ok' } },
                { id: 12, name: 'lint', status: 'in_progress', started_at: AT, html_url: 'https://github.com/acme/app/actions/runs/1/job/12' },
            ] }];
        }
        if (/\/status$/.test(repo)) {
            return [200, { state: 'success', statuses: [{ id: 21, context: 'legacy', state: 'success', description: 'fine', target_url: 'https://ci.example/21', created_at: AT, updated_at: AT }] }];
        }
        if (/\/actions\/jobs\/11\/logs$/.test(repo)) {
            return [200, '2026-03-04T05:06:07.123Z one\n2026-03-04T05:06:08.123Z two é\n2026-03-04T05:06:09.123Z three\n'];
        }
        if (/^\/contents\//.test(repo)) {
            const file = decodeURIComponent(repo.slice('/contents/'.length));
            const text = contents.get(`${file}@${url.searchParams.get('ref')}`);
            if (text === undefined) {return [404, { message: 'Not Found' }];}
            return [200, { type: 'file', encoding: 'base64', size: Buffer.byteLength(text), content: Buffer.from(text).toString('base64'), sha: 'f'.repeat(40) }];
        }
        if (method === 'DELETE') {return [204, ''];}
        return [404, { message: 'Not Found' }];
    };

    const server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', () => {
            const text = Buffer.concat(chunks).toString();
            const accept = req.headers.accept ?? '';
            requests.push(`${req.method} ${req.url} ${accept} ${text}`);
            const refusal = [...fail].find(([part]) => (req.url ?? '').includes(part))?.[1];
            const signedIn = new RegExp(`^(token|bearer) ${GITHUB_TOKEN}$`, 'i').test(req.headers.authorization ?? '');
            const [status, body] = refusal ? [refusal.status, { message: refusal.message }]
                : !signedIn ? [401, { message: 'Bad credentials' }]
                : answer(req.method ?? '', new URL(req.url ?? '', 'http://github'), accept, text ? JSON.parse(text) : {});
            const raw = typeof body === 'string';
            const send = () => {
                res.writeHead(status, { 'content-type': raw ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8' });
                res.end(raw ? body : JSON.stringify(body));
            };
            // A refusal cancels the requests made beside it, so it waits until
            // they are here: `takeRequests()` would else depend on timing.
            if (status < 400) {send();} else {setTimeout(send, 100);}
        });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    return {
        url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        pulls, files: contents, fail,
        takeRequests: () => requests.splice(0).sort(),
        close: () => new Promise(resolve => { server.closeAllConnections(); server.close(() => resolve()); }),
    };
}
