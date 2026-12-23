/**
 * A Claude chat turn must be stored and streamed the same whoever writes it:
 * the Node server (default), or coc-server when it runs the turn
 * (COC_TURN_OWNER_CLAUDE=server) and owns the chat database
 * (COC_STORE_OWNER_SQLITE=server). `written-turns.ts` runs the scripted turns
 * (`fixtures/claude-remote/fake-claude.cjs`) both ways and compares them.
 * Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { query, remoteQuery } from '../../src/agents/claude-cli/query';
import { ClaudeSDKService } from '../../src/agents/claude-sdk-service';
import type { SendMessageOptions } from '../../src/agents/types';
import { rustFrontUnavailable } from './targets';
import { WrittenTurns, type Side } from './written-turns';

// The fake CLI is a script started directly, which Windows can't do.
const why = process.platform === 'win32' ? 'the fake Claude CLI is a script, not an executable, on Windows' : rustFrontUnavailable();
const FAKE = path.resolve(__dirname, '../fixtures/claude-remote/fake-claude.cjs');

function service(owner: Side): ClaudeSDKService {
    const svc = new ClaudeSDKService();
    const internals = svc as unknown as { queryFn: unknown; availabilityCache: unknown; resolveClaudeExecutablePath: () => string };
    internals.queryFn = owner === 'server' ? remoteQuery : query;
    internals.availabilityCache = { available: true };
    internals.resolveClaudeExecutablePath = () => FAKE;
    return svc;
}

describe.skipIf(why !== undefined)(`Claude turns written by coc-server${why ? ` [skipped: ${why}]` : ''}`, () => {
    const written = new WrittenTurns<ClaudeSDKService>();
    beforeAll(() => written.start('CLAUDE', service), 120_000);
    afterAll(() => written.stop());

    const cases: Array<[string, Partial<SendMessageOptions>, boolean]> = [
        ['a plain turn', { prompt: 'hello there', model: 'sonnet' }, false],
        ['streamed text', { prompt: 'stream please' }, false],
        ['a tool call', { prompt: 'use a tool' }, false],
        ['a failed result', { prompt: 'please fail' }, false],
        ['a CLI that crashes', { prompt: 'please crash' }, false],
        ['a CLI that never takes the prompt', { prompt: 'deaf' }, false],
        ['an idle timeout', { prompt: 'please wait', idleTimeoutMs: 300 }, false],
        ['a stopped turn', { prompt: 'please wait' }, true],
        ['a turn stopped during a tool call', { prompt: 'hold' }, true],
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
