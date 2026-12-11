import { describe, it, expect, vi } from 'vitest';
import { fetchAdoPullRequests } from '../../../src/server/schedule/repo-events/ado-repo-event-source';
import { RepoEventRateLimitError, RepoEventSourceError } from '../../../src/server/schedule/repo-events/repo-event-source';

const REF = { orgUrl: 'https://dev.azure.com/contoso/', project: 'My Project', repo: 'app' };

function respond(status: number, body?: unknown, headers: Record<string, string> = {}) {
    return vi.fn(async () => new Response(body === undefined ? null : JSON.stringify(body), { status, headers }));
}

describe('fetchAdoPullRequests', () => {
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
        const result = await fetchAdoPullRequests(REF, { token: 't', fetch });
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

    it('maps 429 to a rate limit error and other failures to source errors', async () => {
        const err = await fetchAdoPullRequests(REF, { token: 't', fetch: respond(429, {}, { 'retry-after': '30' }), now: () => 1000 }).catch(e => e);
        expect(err).toBeInstanceOf(RepoEventRateLimitError);
        expect(err.retryAt).toBe(31_000);
        expect(err.message).toBe('Azure DevOps rate limit reached');

        const denied = await fetchAdoPullRequests(REF, { token: 't', fetch: respond(401) }).catch(e => e);
        expect(denied).toBeInstanceOf(RepoEventSourceError);
        expect(denied.message).toContain('HTTP 401');
        await expect(fetchAdoPullRequests(REF, { token: 't', fetch: respond(200, { nope: 1 }) }))
            .rejects.toThrow('unexpected response');
        await expect(fetchAdoPullRequests(REF, { token: 't', fetch: vi.fn(async () => { throw new Error('x'); }) }))
            .rejects.toThrow('failed or timed out');
    });
});
