import { createServer, type Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { GitHubRequestError, NativeGitHubRestClient } from '../src/github';
import { githubRateLimitFromResponse, GitHubRateLimitError, GitHubRateLimitStore } from '../src/github-rate-limit';

let server: Server | undefined;

afterEach(async () => {
    if (server) await new Promise<void>((resolve, reject) => server!.close(error => error ? reject(error) : resolve()));
    server = undefined;
});

/** The form that apps look for to show the time in the user's zone. */
const RESET = /is used up until \d{4}-\d\d-\d\dT\d\d:\d\d:00Z\.$/;

describe('GitHub rate limits', () => {
    it.each([
        [403, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1893456000' }, RESET],
        [429, { 'retry-after': '120' }, undefined],
    ])('sanitizes a %i response from a local GitHub stand-in', async (status, headers, expected) => {
        server = createServer((_request, response) => {
            response.writeHead(status, { ...headers, 'content-type': 'application/json' });
            response.end(JSON.stringify({ message: 'API rate limit exceeded for user ID 12345' }));
        });
        await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
        const address = server.address();
        if (!address || typeof address === 'string') throw new Error('Missing fixture address');
        const before = Date.now();
        const client = new NativeGitHubRestClient({ baseUrl: `http://127.0.0.1:${address.port}`, token: 'test-token' });
        const error = await client.request('GET /test').catch((err: unknown) => err);
        expect(error).toBeInstanceOf(GitHubRequestError);
        expect(error.kind).toBe('rate-limited');
        expect(error.message).toContain("GitHub's request limit");
        expect(error.message).not.toContain('12345');
        expect(error.response?.data).toBeUndefined();
        if (expected) expect(error.message).toMatch(expected);
        else expect(error.retryAt).toBeGreaterThanOrEqual(before + 120_000);
    });

    it('sanitizes GraphQL rate-limit errors in a successful HTTP response', async () => {
        server = createServer((_request, response) => {
            response.writeHead(200, { 'content-type': 'application/json', 'x-ratelimit-reset': '1893456000' });
            response.end(JSON.stringify({ errors: [{ type: 'RATE_LIMITED', message: 'user ID 12345' }] }));
        });
        await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
        const address = server.address();
        if (!address || typeof address === 'string') throw new Error('Missing fixture address');
        const client = new NativeGitHubRestClient({ baseUrl: `http://127.0.0.1:${address.port}`, token: 'test-token' });
        const error = await client.graphql('query { viewer { login } }').catch((err: unknown) => err);
        expect(error).toBeInstanceOf(GitHubRateLimitError);
        expect(error.message).toMatch(RESET);
        expect(JSON.stringify(error)).not.toContain('12345');
    });

    it('does not classify a normal 403 as a rate limit', () => {
        expect(githubRateLimitFromResponse(403, new Headers(), 'Forbidden')).toBeUndefined();
    });

    it('keeps a primary search limit separate from core and other tokens', () => {
        const store = new GitHubRateLimitStore();
        const base = 'https://api.github.com';
        const now = 1_700_000_000_000;
        const limited = githubRateLimitFromResponse(403, new Headers({
            'x-ratelimit-remaining': '0',
            'x-ratelimit-reset': String((now + 30_000) / 1000),
            'x-ratelimit-resource': 'search',
        }), '', now, `${base}/search/issues`);
        expect(limited).toBeInstanceOf(GitHubRateLimitError);
        store.remember(base, 'token-one', `${base}/search/issues`, limited!, now);

        expect(store.get(base, 'token-one', `${base}/search/issues`, now)).toBeDefined();
        expect(store.get(base, 'token-one', `${base}/user/repos`, now)).toBeUndefined();
        expect(store.get(base, 'token-two', `${base}/search/issues`, now)).toBeUndefined();
    });

    it('uses the GraphQL resource when the response has no resource header', () => {
        const store = new GitHubRateLimitStore();
        const base = 'https://api.github.com';
        const now = 1_700_000_000_000;
        const url = `${base}/graphql`;
        const limited = githubRateLimitFromResponse(403, new Headers({
            'x-ratelimit-remaining': '0',
            'x-ratelimit-reset': String((now + 30_000) / 1000),
        }), '', now, url);
        store.remember(base, 'token', url, limited!, now);

        expect(store.get(base, 'token', url, now)).toBeDefined();
        expect(store.get(base, 'token', `${base}/user/repos`, now)).toBeUndefined();
    });

    it('lets a token request through when its limit deadline has passed', () => {
        const store = new GitHubRateLimitStore();
        const now = 1_700_000_000_000;
        const base = 'https://api.github.com';
        const url = `${base}/user/repos`;
        store.remember(base, 'token', url, new GitHubRateLimitError(now + 10_000), now);

        expect(store.get(base, 'token', url, now + 9_999)).toBeDefined();
        expect(store.get(base, 'token', url, now + 10_000)).toBeUndefined();
    });

    it('lets a secondary limit block all resources for its token', () => {
        const store = new GitHubRateLimitStore();
        const base = 'https://api.github.com';
        const now = 1_700_000_000_000;
        const limited = githubRateLimitFromResponse(429, new Headers({ 'retry-after': '30' }), '', now, `${base}/search/issues`);
        store.remember(base, 'token', `${base}/search/issues`, limited!, now);

        expect(store.get(base, 'token', `${base}/search/issues`, now)?.secondary).toBe(true);
        expect(store.get(base, 'token', `${base}/user/repos`, now)?.secondary).toBe(true);
        expect(store.get(base, 'other-token', `${base}/user/repos`, now)).toBeUndefined();
    });

    it('caps a primary reset to 65 minutes from now', () => {
        const now = 1_700_000_000_000;
        const limited = githubRateLimitFromResponse(403, new Headers({
            'x-ratelimit-remaining': '0',
            'x-ratelimit-reset': '9999999999',
        }), '', now, 'https://api.github.com/user/repos');

        expect(limited?.retryAt).toBe(now + 65 * 60_000);
    });
});
