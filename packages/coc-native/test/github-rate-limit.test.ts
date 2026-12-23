import { createServer, type Server } from 'node:http';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { GitHubRequestError, NativeGitHubRestClient } from '../src/github';
import { activeGitHubRateLimit, githubRateLimitFromResponse, GitHubRateLimitError, recordGitHubRateLimit, registerGitHubRateLimitAccount } from '../src/github-rate-limit';

let server: Server | undefined;

afterEach(async () => {
    if (server) await new Promise<void>((resolve, reject) => server!.close(error => error ? reject(error) : resolve()));
    server = undefined;
});

describe('GitHub rate limits', () => {
    it.each([
        [403, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1893456000' }, '2030-01-01 00:00 UTC'],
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
        if (expected) expect(error.message).toContain(expected);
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
        expect(error.message).toContain('2030-01-01 00:00 UTC');
        expect(JSON.stringify(error)).not.toContain('12345');
    });

    it('does not classify a normal 403 as a rate limit', () => {
        expect(githubRateLimitFromResponse(403, new Headers(), 'Forbidden')).toBeUndefined();
    });

    it('shares a deadline by account without storing a login or token', async () => {
        const dir = await mkdtemp(path.join(os.tmpdir(), 'coc-rate-limit-test-'));
        const previous = process.env.COC_GITHUB_RATE_LIMIT_DIR;
        const testBase = process.env.COC_TEST_GITHUB_API;
        process.env.COC_GITHUB_RATE_LIMIT_DIR = dir;
        delete process.env.COC_TEST_GITHUB_API;
        try {
            await registerGitHubRateLimitAccount('github.com', 'ExampleUser', 'fixture-one');
            await registerGitHubRateLimitAccount('github.com', 'exampleuser', 'fixture-two');
            await registerGitHubRateLimitAccount('github.com', 'OtherUser', 'fixture-three');
            const deadline = Date.now() + 60_000;
            await recordGitHubRateLimit('https://api.github.com/user', 'fixture-one', deadline);
            expect((await activeGitHubRateLimit('https://api.github.com/user', 'fixture-two'))?.retryAt).toBe(deadline);
            expect(await activeGitHubRateLimit('https://api.github.com/user', 'fixture-three')).toBeUndefined();
            const names = await readdir(dir);
            const aliases = names.filter(name => name.startsWith('alias.'));
            expect(aliases).toHaveLength(3);
            const accounts = await Promise.all(aliases.map(alias => readFile(path.join(dir, alias), 'utf8')));
            const account = accounts.find(value => accounts.filter(other => other === value).length === 2)!;
            expect(account).toBeDefined();
            expect(names).toContain(`${account}.${deadline}.${deadline}`);
            expect(names.join(' ')).not.toMatch(/ExampleUser|fixture-one|fixture-two/i);
        } finally {
            if (previous === undefined) delete process.env.COC_GITHUB_RATE_LIMIT_DIR;
            else process.env.COC_GITHUB_RATE_LIMIT_DIR = previous;
            if (testBase === undefined) delete process.env.COC_TEST_GITHUB_API;
            else process.env.COC_TEST_GITHUB_API = testBase;
            await rm(dir, { recursive: true, force: true });
        }
    });
});
