/** Copilot turns are stored and streamed the same by Node and by coc-server (`written-turns.ts`). */
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CopilotSDKService } from '../../src/agents/copilot-sdk-service';
import { CopilotCliClient } from '../../src/agents/copilot-cli/client';
import type { SendMessageOptions } from '../../src/agents/types';
import { rustFrontUnavailable } from './targets';
import { WrittenTurns, type Side } from './written-turns';

const why = rustFrontUnavailable();
const FAKE = path.resolve(__dirname, '../../../coc-native/rust/core/tests/fixtures/copilot/fake-cli.cjs');

function service(owner: Side, dir: string): CopilotSDKService {
    const svc = new CopilotSDKService();
    const internals = svc as unknown as {
        availabilityCache: unknown;
        createClient: (cwd?: string, env?: Record<string, string>) => Promise<CopilotCliClient>;
    };
    internals.availabilityCache = { available: true, sdkPath: FAKE };
    internals.createClient = async (cwd, env) => new CopilotCliClient({
        command: process.execPath,
        args: [FAKE],
        cwd,
        env: { ...process.env as Record<string, string>, ...env, FAKE_COPILOT_LOG: path.join(dir, `${owner}.log`) },
        turnOwner: owner,
    });
    return svc;
}

describe.skipIf(why !== undefined)(`Copilot turns written by coc-server${why ? ` [skipped: ${why}]` : ''}`, () => {
    const written = new WrittenTurns<CopilotSDKService>();
    beforeAll(() => written.start('COPILOT', service), 120_000);
    afterAll(() => written.stop());

    const cases: Array<[string, Partial<SendMessageOptions>, boolean]> = [
        ['a plain turn', { prompt: 'hello there' }, false],
        ['a turn with a tool', { prompt: 'use a tool' }, false],
        ['a slow tool that reports progress and fails', { prompt: 'use a slow tool' }, false],
        ['a checklist and a compaction', { prompt: 'todos and compaction' }, false],
        ['a failed turn', { prompt: 'please fail' }, false],
        ['a stopped turn', { prompt: 'please wait' }, true],
        ['a stopped turn with a shell', { prompt: 'start a shell' }, true],
    ];
    cases.forEach(([name, options, stop], index) => {
        it(`${name} is stored and streamed the same`, async () => {
            const id = `chat-${index}`;
            const here = await written.record('node', id, options, stop);
            const there = await written.record('server', id, options, stop);
            expect(there).toEqual(here);
            expect(here.events.length).toBeGreaterThan(0);
        }, 60_000);
    });

    it('a reader mid-turn gets the stored row and the reply so far from coc-server', async () => {
        expect(await written.readMidTurn('live', 'please wait')).toEqual({ role: 'assistant', content: '', streaming: true, timestamp: '<t>', turnIndex: 1, timeline: [] });
        expect(written.sides.server.store.getLiveStreamingTurn('live')).toBeUndefined();
    }, 60_000);
});
