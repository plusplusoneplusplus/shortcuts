import { describe, it, expect, vi } from 'vitest';
import { readRepoEventPage } from '../../../src/server/schedule/repo-events/repo-event-source';

const REF = { provider: 'ado', orgUrl: 'https://dev.azure.com/contoso/', project: 'My Project', repo: 'app' } as const;

function respond(status: number, body?: unknown, headers: Record<string, string> = {}) {
    return vi.fn(async () => new Response(body === undefined ? null : JSON.stringify(body), { status, headers }));
}

describe('readRepoEventPage (Azure DevOps)', () => {
    it('reads the newest pull requests with a bearer token and maps them', async () => {
        const fetch = respond(200, { value: [
            {
                pullRequestId: 12, status: 'completed', creationDate: '2026-12-11T09:00:00Z', title: 'T', description: 'B',
                isDraft: false, createdBy: { uniqueName: 'alice@contoso.com', displayName: 'Alice' },
                sourceRefName: 'refs/heads/feat', targetRefName: 'refs/heads/main', lastMergeSourceCommit: { commitId: 'abc' },
                labels: [{ name: 'bug', active: true }, { name: 'old', active: false }],
            },
            { pullRequestId: 13, status: 'abandoned', creationDate: '2026-12-11T10:00:00Z', isDraft: true, createdBy: { displayName: 'Bob' } },
            { pullRequestId: 'bad' },
        ] });
        const result = await readRepoEventPage(REF, 'pull_request', { token: 't', fetch });
        const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
        expect(url).toBe('https://dev.azure.com/contoso/My%20Project/_apis/git/repositories/app/pullrequests?searchCriteria.status=all&$top=100&api-version=7.1');
        expect((init.headers as Record<string, string>).Authorization).toBe('Bearer t');
        expect(result).toEqual({ status: 'ok', items: [
            {
                id: 12, url: 'https://dev.azure.com/contoso/My%20Project/_git/app/pullrequest/12', createdAt: '2026-12-11T09:00:00Z',
                state: 'closed', merged: true, draft: false, author: 'alice@contoso.com', title: 'T', body: 'B', labels: ['bug'],
                base: 'main', head: 'feat', headSha: 'abc',
            },
            {
                id: 13, url: 'https://dev.azure.com/contoso/My%20Project/_git/app/pullrequest/13', createdAt: '2026-12-11T10:00:00Z',
                state: 'closed', merged: false, draft: true, author: 'Bob', title: undefined, body: undefined, labels: [],
                base: undefined, head: undefined, headSha: undefined,
            },
        ] });
    });

    it('maps 429 to a retry time and other failures to safe messages', async () => {
        const read = (fetch: ReturnType<typeof respond>) => readRepoEventPage(REF, 'pull_request', { token: 't', fetch, now: () => 1000 });
        expect(await read(respond(429, {}, { 'retry-after': '30' })))
            .toEqual({ status: 'rate-limited', message: 'Azure DevOps rate limit reached', retryAt: 31_000 });
        expect(await read(respond(401))).toMatchObject({ status: 'failed', httpStatus: 401, message: expect.stringContaining('HTTP 401') });
        expect(await read(respond(200, { nope: 1 }))).toEqual({ status: 'failed', message: 'Azure DevOps returned an unexpected response' });
        expect(await read(vi.fn(async () => { throw new Error('x'); })))
            .toEqual({ status: 'failed', message: 'Azure DevOps request failed or timed out' });
    });
});
