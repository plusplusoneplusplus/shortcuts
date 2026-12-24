/** ServerService log reads: the first (history) message of WatchLogs. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LogLevel, ServerService } from '@plusplusoneplusplus/coc-api';
import { conformanceTargets, type ConformanceTarget } from './targets';

// Only coc-server keeps the lines; the refusal of a Node server without it is in rpc-admin-service.test.ts.
describe.each(conformanceTargets().filter(target => target.name !== 'node server'))('Admin logs ($name)', (factory) => {
    let t: ConformanceTarget;
    beforeAll(async () => { t = await factory.start(); });
    afterAll(async () => { await t?.close(); });

    it('starts a watch with the recent entries, oldest first, at the asked level', async () => {
        const abort = new AbortController();
        const iter = t.client(ServerService).watchLogs({ minLevel: LogLevel.WARN }, { signal: abort.signal })[Symbol.asyncIterator]();
        const first = await iter.next();
        abort.abort();
        await iter.return?.().catch(() => undefined);
        const entries = first.value?.entries ?? [];
        expect(entries.every(e => e.level >= LogLevel.WARN)).toBe(true);
        const times = entries.map(e => Number(e.time?.seconds ?? 0n));
        expect(times).toEqual([...times].sort((a, b) => a - b));
    });
});
