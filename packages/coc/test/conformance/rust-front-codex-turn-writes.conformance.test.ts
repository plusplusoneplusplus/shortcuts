/**
 * A Codex chat turn must be stored and streamed the same whoever writes it:
 * the Node server (default), or coc-server when it runs the turn
 * (COC_TURN_OWNER_CODEX=server) and owns the chat database
 * (COC_STORE_OWNER_SQLITE=server). `written-turns.ts` runs the scripted turns
 * (coc-native's fake `codex app-server`) both ways and compares them.
 * Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CodexSDKService } from '../../src/agents/codex-sdk-service';
import type { SendMessageOptions } from '../../src/agents/types';
import { rustFrontUnavailable } from './targets';
import { WrittenTurns, type Side } from './written-turns';

const why = rustFrontUnavailable();
const FAKE = path.resolve(__dirname, '../../../coc-native/rust/core/tests/fixtures/codex_client/fake-app-server.mjs');

function service(owner: Side, dir: string): CodexSDKService {
    const svc = new CodexSDKService();
    const internals = svc as unknown as {
        readTurnOwner: () => string; resolveCodexSpawn: () => unknown; codexCtor: unknown; sdk: unknown;
        availabilityCache: unknown; createAppServerClient: (options: { idleClose?: boolean }) => unknown;
    };
    internals.readTurnOwner = () => owner;
    internals.resolveCodexSpawn = () => ({ command: process.execPath, prefixArgs: [FAKE], env: { ...process.env, FAKE_CODEX_LOG: path.join(dir, `${owner}.log`) } });
    internals.codexCtor = function () { /* availability marker */ };
    internals.sdk = internals.createAppServerClient({ idleClose: true });
    internals.availabilityCache = { available: true };
    return svc;
}

describe.skipIf(why !== undefined)(`Codex turns written by coc-server${why ? ` [skipped: ${why}]` : ''}`, () => {
    const written = new WrittenTurns<CodexSDKService>();
    beforeAll(() => written.start('CODEX', service), 120_000);
    afterAll(() => written.stop());

    const cases: Array<[string, Partial<SendMessageOptions>, boolean]> = [
        ['a plain turn', { prompt: 'hello there', model: 'gpt-5' }, false],
        ['streamed text', { prompt: 'stream please' }, false],
        ['a file change and a checklist', { prompt: 'write files', workingDirectory: os.tmpdir() }, false],
        ['a failed turn', { prompt: 'please fail' }, false],
        ['a stopped turn', { prompt: 'please wait' }, true],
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
