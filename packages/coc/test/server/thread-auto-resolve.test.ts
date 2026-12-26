/**
 * `set_thread_resolved` in a project thread records a request; coc-server
 * resolves the thread later (`rust/server/tests/projects.rs`).
 */
import { describe, it, expect } from 'vitest';
import { NativeDatabase as Database, ThreadResolveRequests } from '@plusplusoneplusplus/coc-native';
import { cancelThreadResolveRequest, createSetThreadResolvedTool } from '../../src/server/processes/thread-auto-resolve';

describe('set_thread_resolved (project thread)', () => {
    function setup() {
        const db = new Database(':memory:');
        const store = { getDatabase: () => db };
        const tool = createSetThreadResolvedTool({ processId: 'p1', store, now: () => new Date('2026-12-18T11:59:00Z') });
        return {
            store,
            call: (args: { resolved?: boolean }) => (tool.handler as (a: typeof args, i: never) => Promise<unknown>)(args, {} as never),
            requests: () => new ThreadResolveRequests(db).list().map(r => r.processId),
        };
    }

    it('records a request, and resolved: false cancels it', async () => {
        const t = setup();
        expect(await t.call({})).toMatchObject({ resolved: 'pending' });
        expect(t.requests()).toEqual(['p1']);
        expect(await t.call({ resolved: false })).toMatchObject({ resolved: 'cancelled' });
        expect(t.requests()).toEqual([]);
    });

    it('is dropped by a user message or a manual Resolve / Reopen', async () => {
        const t = setup();
        await t.call({});
        cancelThreadResolveRequest(t.store, 'p1');
        expect(t.requests()).toEqual([]);
        // Without a database there is nothing to cancel.
        expect(() => cancelThreadResolveRequest({}, 'p1')).not.toThrow();
    });
});
