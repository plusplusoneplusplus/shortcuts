import { describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { CodexAppServerClient } from '../../src/codex-app-server-client';

// Recorded from the TypeScript turn loop the native translator replaced
// (packages/coc-native/rust/core/tests/fixtures/codex_turn/generate-golden.cjs).
const GOLDEN = path.resolve(__dirname, '../../../coc-native/rust/core/tests/fixtures/codex_turn/golden.json');

interface GoldenCase {
    notifications: Array<[string, string | null]>;
    events: string[];
    end: { returned: true } | { threw: string };
}

async function run(notifications: Array<[string, unknown]>, abort?: AbortController) {
    const listeners = new Set<(method: string, params: unknown) => void>();
    const exits = new Set<(error: Error) => void>();
    const requests: Array<[string, unknown]> = [];
    const connection = {
        alive: true,
        onNotification(fn: (method: string, params: unknown) => void) { listeners.add(fn); return () => listeners.delete(fn); },
        onExit_(fn: (error: Error) => void) { exits.add(fn); return () => exits.delete(fn); },
        async request(method: string, params: unknown) {
            requests.push([method, params]);
            if (method === 'turn/start') {
                setTimeout(() => {
                    for (const [m, p] of notifications) for (const fn of [...listeners]) fn(m, p);
                    setTimeout(() => { for (const fn of [...exits]) fn(new Error('process gone')); }, 0);
                }, 0);
                return { turn: { id: 'turn-1' } };
            }
            return {};
        },
        close() {},
    };
    const client = new CodexAppServerClient(() => ({ command: 'codex', prefixArgs: [] }));
    (client as unknown as { ensureConnection: () => Promise<unknown> }).ensureConnection = async () => connection;
    const thread = client.resumeThread('thread-1', {});
    const { events } = await thread.runStreamed('hi', { signal: abort?.signal });
    const out: string[] = [];
    try {
        for await (const event of events) out.push(JSON.stringify(event));
        return { events: out, end: { returned: true } as const, requests };
    } catch (error) {
        return { events: out, end: { threw: (error as Error).message }, requests };
    }
}

describe('CodexAppServerClient turn translation (native)', () => {
    const golden = JSON.parse(fs.readFileSync(GOLDEN, 'utf8')) as Record<string, GoldenCase>;

    for (const [name, scenario] of Object.entries(golden)) {
        it(`matches the TypeScript loop: ${name}`, async () => {
            const notifications = scenario.notifications.map(([m, p]) => [m, p === null ? null : JSON.parse(p)] as [string, unknown]);
            const result = await run(notifications);
            expect(result.events).toEqual(scenario.events);
            expect(result.end).toEqual(scenario.end);
        });
    }

    it('sends app-server input items for turn/start', async () => {
        const result = await run([['turn/completed', { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } }]]);
        const start = result.requests.find(([method]) => method === 'turn/start');
        expect(start?.[1]).toEqual({ threadId: 'thread-1', input: [{ type: 'text', text: 'hi', text_elements: [] }] });
    });

    it('a completed turn after the caller aborted is still an abort', async () => {
        const abort = new AbortController();
        abort.abort();
        const client = new CodexAppServerClient(() => ({ command: 'codex', prefixArgs: [] }));
        const thread = client.resumeThread('thread-1', {});
        const { events } = await thread.runStreamed('hi', { signal: abort.signal });
        await expect(events.next()).rejects.toThrow('Request aborted');
    });
});
