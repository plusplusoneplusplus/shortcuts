import { describe, expect, it } from 'vitest';
import { createSandboxContextQuery, sandboxFrontRegistration, type SandboxServiceDeps } from '../../../src/server/rpc/sandbox-service';

describe('sandbox-context query', () => {
    const host = {
        overviewContext: (servers: readonly string[]) => ({
            enabled: true, lastOutput: { c1: '2026-01-01T00:00:02.000Z' },
            serverLabels: Object.fromEntries(servers.filter(s => s === 'srv-a').map(s => [s, 'Laptop'])),
            measurements: { sb1: { measuredAt: '2026-01-01T00:00:00.000Z', sizeBytes: 5 } },
        }),
    } as unknown as NonNullable<SandboxServiceDeps['host']>;

    it('answers whether this server hosts sandboxes, with the labels and disk scan', async () => {
        const deps: SandboxServiceDeps = {};
        const query = createSandboxContextQuery(deps);
        expect(await query({ servers: ['srv-a'] })).toEqual({ host: false });
        // The host is filled in after the query is made.
        deps.host = host;
        expect(await query({ servers: ['srv-a', 'srv-b'] })).toEqual({
            host: true, enabled: true, lastOutput: { c1: '2026-01-01T00:00:02.000Z' }, serverLabels: { 'srv-a': 'Laptop' }, measurements: { sb1: { measuredAt: '2026-01-01T00:00:00.000Z', sizeBytes: 5 } },
        });
    });

    it('refuses a body without a list of server ids', async () => {
        const query = createSandboxContextQuery({ host });
        for (const body of [{}, { servers: 'srv-a' }, { servers: [1] }]) {expect(await query(body)).toBeUndefined();}
    });

    it('tells coc-server to start its checks once the sandboxes are recovered', async () => {
        const deps: SandboxServiceDeps = {};
        const recovered = sandboxFrontRegistration(deps, () => 'box', { notifyIn: () => undefined }).queries!['sandbox-recovered'];
        expect(await recovered({})).toEqual({ host: false });
        let done = () => undefined as void;
        Object.assign(deps, { host, recovered: new Promise<void>(resolve => { done = resolve; }) });
        let answered = false;
        const answer = Promise.resolve(recovered({})).then(value => { answered = true; return value; });
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(answered).toBe(false);
        done();
        expect(await answer).toEqual({ host: true });
    });
});
