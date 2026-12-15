/** AdminService log reads: ListLogs and the first (history) message of WatchLogs. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AdminService, LogLevel } from '@plusplusoneplusplus/coc-api';
import { conformanceTargets, type ConformanceTarget } from './targets';

describe.each(conformanceTargets())('Admin logs ($name)', (factory) => {
    let t: ConformanceTarget;
    beforeAll(async () => { t = await factory.start(); });
    afterAll(async () => { await t?.close(); });

    it('lists the log newest first within the limit', async () => {
        const { entries } = await t.client(AdminService).listLogs({ limit: 3 });
        expect(entries.length).toBeLessThanOrEqual(3);
        const times = entries.map(e => Number(e.time?.seconds ?? 0n));
        expect(times).toEqual([...times].sort((a, b) => b - a));
    });

    it('starts a watch with the recent entries, oldest first, at the asked level', async () => {
        const abort = new AbortController();
        const iter = t.client(AdminService).watchLogs({ minLevel: LogLevel.WARN }, { signal: abort.signal })[Symbol.asyncIterator]();
        const first = await iter.next();
        abort.abort();
        await iter.return?.().catch(() => undefined);
        const entries = first.value?.entries ?? [];
        expect(entries.every(e => e.level >= LogLevel.WARN)).toBe(true);
        const times = entries.map(e => Number(e.time?.seconds ?? 0n));
        expect(times).toEqual([...times].sort((a, b) => a - b));
    });
});
