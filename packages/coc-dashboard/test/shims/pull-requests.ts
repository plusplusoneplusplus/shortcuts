import { vi } from 'vitest';

// Pull requests go over PullRequestService (api/pullRequests), but component
// tests fake them as `client.pullRequests.<op>ForOrigin` on the client they
// hand in, or as fetches to the old `/api/origins/:o/pull-requests` routes.
// Route each `prReads(client)` method to the first when the test fakes it,
// else to a test-only REST client (test/helpers/rest-pull-requests-client.ts).
// Tests of the RPC module itself call `vi.unmock` on it.
vi.mock('../../src/react/api/pullRequests', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/react/api/pullRequests')>();
    const { restPullRequestsFor } = await import('../helpers/rest-pull-requests-client');
    const prReads = (client: { pullRequests?: Record<string, unknown>; options?: never }) => {
        let rest: Record<string, unknown> | undefined;
        return new Proxy({}, {
            get(_target, name: string) {
                const fake = client.pullRequests?.[name];
                if (typeof fake === 'function') {return fake.bind(client.pullRequests);}
                rest ??= client.options ? restPullRequestsFor(client as never) as Record<string, unknown> : {};
                return rest[name] ?? (() => Promise.reject(new Error(`prReads.${name} is not faked in this test`)));
            },
        });
    };
    return { ...actual, prReads: prReads as unknown as typeof actual.prReads };
});
