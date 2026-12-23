import { describe, it, expect, vi } from 'vitest';
import { readRepoEventPage } from '../../../src/server/schedule/repo-events/repo-event-source';

const REF = { provider: 'github', owner: 'octo', repo: 'app' } as const;

function respond(status: number, body?: unknown, headers: Record<string, string> = {}) {
    return vi.fn(async () => new Response(body === undefined ? null : JSON.stringify(body), { status, headers }));
}

describe('readRepoEventPage (GitHub)', () => {
    it('sends a conditional request and maps a 304 to not-modified', async () => {
        const fetch = respond(304);
        expect(await readRepoEventPage(REF, 'pull_request', { token: 't', etag: 'W/"1"', fetch })).toEqual({ status: 'not-modified' });
        const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
        expect(url).toBe('https://api.github.com/repos/octo/app/pulls?state=all&sort=updated&direction=desc&per_page=50');
        expect((init.headers as Record<string, string>)['If-None-Match']).toBe('W/"1"');
        expect((init.headers as Record<string, string>).Authorization).toBe('Bearer t');
    });

    it('maps pull requests', async () => {
        const fetch = respond(200, [{
            number: 7, html_url: 'https://github.com/octo/app/pull/7', created_at: 'c', updated_at: 'u', state: 'closed',
            merged_at: 'm', draft: false, title: 'T', body: 'B', user: { login: 'alice' }, labels: [{ name: 'bug' }],
            base: { ref: 'main' }, head: { ref: 'feat', sha: 'abc' },
        }], { etag: 'W/"2"' });
        expect(await readRepoEventPage(REF, 'pull_request', { token: 't', fetch })).toEqual({
            status: 'ok',
            etag: 'W/"2"',
            items: [{
                id: 7, url: 'https://github.com/octo/app/pull/7', createdAt: 'c', updatedAt: 'u', state: 'closed',
                author: 'alice', title: 'T', body: 'B', labels: ['bug'], merged: true, draft: false, base: 'main', head: 'feat', headSha: 'abc',
            }],
        });
    });

    it('skips pull requests in the issues list and maps assignees', async () => {
        const fetch = respond(200, [
            { number: 1, html_url: 'u1', created_at: 'c', updated_at: 'u', state: 'open', pull_request: {} },
            { number: 2, html_url: 'u2', created_at: 'c', updated_at: 'u', state: 'open', assignees: [{ login: 'bob' }], labels: ['x'] },
        ]);
        const result = await readRepoEventPage(REF, 'issues', { token: 't', fetch });
        expect(result.status === 'ok' && result.items.map(i => [i.id, i.assignees, i.labels])).toEqual([[2, ['bob'], ['x']]]);
    });

    it('maps releases and workflow runs', async () => {
        const releases = await readRepoEventPage(REF, 'release', {
            token: 't',
            fetch: respond(200, [{ id: 3, html_url: 'r', created_at: 'c', published_at: 'p', draft: false, tag_name: 'v1', name: 'One', author: { login: 'a' } }]),
        });
        expect(releases.status === 'ok' && releases.items[0]).toMatchObject({ id: 3, state: 'published', tag: 'v1', title: 'One', updatedAt: 'p' });

        const runs = await readRepoEventPage(REF, 'workflow_run', {
            token: 't',
            fetch: respond(200, { workflow_runs: [{ id: 9, html_url: 'w', created_at: 'c', updated_at: 'u', status: 'completed', conclusion: 'failure', name: 'CI', head_branch: 'main', actor: { login: 'a' } }] }),
        });
        expect(runs.status === 'ok' && runs.items[0]).toMatchObject({ id: 9, state: 'completed', conclusion: 'failure', workflow: 'CI', branch: 'main' });
    });

    it('cuts long titles and bodies', async () => {
        const result = await readRepoEventPage(REF, 'issues', {
            token: 't',
            fetch: respond(200, [{ number: 1, html_url: 'u', created_at: 'c', state: 'open', title: 'x'.repeat(1000), body: 'y'.repeat(20000) }]),
        });
        const item = result.status === 'ok' ? result.items[0] : undefined;
        expect(item?.title).toHaveLength(300);
        expect(item?.body).toHaveLength(8192);
    });

    it('turns rate limiting into a retry time', async () => {
        const now = () => 1_000_000;
        expect(await readRepoEventPage(REF, 'issues', { token: 't', now, fetch: respond(429, {}, { 'retry-after': '30' }) }))
            .toEqual({ status: 'rate-limited', message: 'GitHub rate limit reached', retryAt: 1_030_000 });
        const spent = await readRepoEventPage(REF, 'issues', {
            token: 't', now, fetch: respond(403, {}, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '2000' }),
        });
        expect(spent).toMatchObject({ status: 'rate-limited', retryAt: 2_000_000 });
    });

    it('reports other failures with a safe message', async () => {
        expect(await readRepoEventPage(REF, 'issues', { token: 't', fetch: respond(404, {}) }))
            .toMatchObject({ status: 'failed', httpStatus: 404, message: expect.stringMatching(/HTTP 404 \(repo not found/) });
        expect(await readRepoEventPage(REF, 'issues', { token: 't', fetch: vi.fn(async () => { throw new Error('ECONNRESET'); }) }))
            .toEqual({ status: 'failed', message: 'GitHub request failed or timed out' });
        expect(await readRepoEventPage(REF, 'workflow_run', { token: 't', fetch: respond(200, []) }))
            .toEqual({ status: 'failed', message: 'GitHub returned an unexpected response' });
        const cutOff = { ok: true, status: 200, headers: new Headers(), text: async () => { throw new Error('terminated'); } };
        expect(await readRepoEventPage(REF, 'issues', { token: 't', fetch: vi.fn(async () => cutOff as unknown as Response) }))
            .toEqual({ status: 'failed', message: 'GitHub returned invalid JSON' });
    });
});
