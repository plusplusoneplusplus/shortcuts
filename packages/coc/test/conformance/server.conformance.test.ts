import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { timestampDate } from '@bufbuild/protobuf/wkt';
import { API_VERSION, ServerService } from '@plusplusoneplusplus/coc-api';
import { conformanceTargets, type ConformanceTarget } from './targets';
import { itUnlessGap } from './helpers';

describe.each(conformanceTargets())('ServerService ($name)', (factory) => {
    let t: ConformanceTarget;
    beforeAll(async () => { t = await factory.start(); });
    afterAll(async () => { await t?.close(); });

    itUnlessGap(factory, 'serverIdentity')('describes the server', async () => {
        const { server } = await t.client(ServerService).getServer({});
        expect(server).toBeDefined();
        expect(server!.name).not.toBe('');
        expect(server!.version).toMatch(/^\d+\.\d+\.\d+/);
        expect(server!.identity).toMatch(/^[0-9a-f-]{36}$/);
        expect(server!.apiVersion).toBe(API_VERSION);
        const startedAt = timestampDate(server!.startedAt!);
        expect(startedAt.getTime()).toBeLessThanOrEqual(Date.now());
    });

    it('keeps the same identity and start time across calls', async () => {
        const client = t.client(ServerService);
        const a = (await client.getServer({})).server!;
        const b = (await client.getServer({})).server!;
        expect(b.identity).toBe(a.identity);
        expect(timestampDate(b.startedAt!).getTime()).toBe(timestampDate(a.startedAt!).getTime());
    });
});
