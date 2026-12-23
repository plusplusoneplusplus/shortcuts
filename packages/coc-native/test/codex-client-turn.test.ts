/**
 * The Rust Codex client's turn translation through the addon, against
 * rust/core/tests/fixtures/codex_client/replay-app-server.mjs replaying the
 * notifications recorded from the TypeScript turn loop it replaced
 * (rust/core/tests/fixtures/codex_turn/golden.json).
 */

import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CodexAppServerClient } from '../src/codex-client';

const FIXTURES = path.resolve(__dirname, '../rust/core/tests/fixtures');
const GOLDEN = path.join(FIXTURES, 'codex_turn/golden.json');
const FAKE = path.join(FIXTURES, 'codex_client/replay-app-server.mjs');

interface GoldenCase {
    notifications: Array<[string, string | null]>;
    events: string[];
    end: { returned: true } | { threw: string };
}

let client: CodexAppServerClient | undefined;
afterEach(() => { client?.close(); client = undefined; });

async function run(notifications: Array<[string, unknown]>) {
    const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'codex-replay-')), 'log.txt');
    client = new CodexAppServerClient(() => ({
        command: process.execPath,
        prefixArgs: [FAKE],
        env: { ...process.env, FAKE_NOTIFICATIONS: JSON.stringify(notifications), FAKE_CODEX_LOG: log },
    }));
    const { events } = await client.resumeThread('thread-1', {}).runStreamed('hi');
    const out: string[] = [];
    const requests = () => fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line) as [string, unknown]);
    try {
        for await (const event of events) out.push(JSON.stringify(event));
        return { events: out, end: { returned: true } as const, requests: requests() };
    } catch (error) {
        return { events: out, end: { threw: (error as Error).message }, requests: requests() };
    }
}

describe('CodexAppServerClient turn translation (native)', () => {
    const golden = JSON.parse(fs.readFileSync(GOLDEN, 'utf8')) as Record<string, GoldenCase>;

    for (const [name, scenario] of Object.entries(golden)) {
        it(`matches the TypeScript loop: ${name}`, async () => {
            const notifications = scenario.notifications.map(([m, p]) => [m, p === null ? null : JSON.parse(p)] as [string, unknown]);
            const result = await run(notifications);
            expect(result.events).toEqual(scenario.events);
            if ('threw' in scenario.end && scenario.end.threw === 'process gone') {
                // The process really exits here: Codex's exit message carries its stderr.
                expect('threw' in result.end && result.end.threw).toBe('Codex app-server exited (exit code 1): process gone');
            } else {
                expect(result.end).toEqual(scenario.end);
            }
        });
    }

    it('sends app-server input items for turn/start', async () => {
        const result = await run([['turn/completed', { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } }]]);
        const start = result.requests.find(([method]) => method === 'turn/start');
        expect(start?.[1]).toEqual({ threadId: 'thread-1', input: [{ type: 'text', text: 'hi', text_elements: [] }], approvalPolicy: 'never' });
    });
});
