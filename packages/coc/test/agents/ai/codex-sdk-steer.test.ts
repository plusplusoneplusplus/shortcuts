/**
 * CodexSDKService steering: a running Codex turn takes `steerSession` input
 * through its app-server client (`turn/steer`), on warm and cold turns, and
 * refuses when no turn is live so CoC queues instead.
 */

import { afterEach, describe, expect, it } from 'vitest';
import * as os from 'node:os';
import * as path from 'node:path';
import { CodexSDKService } from '../../../src/agents/codex-sdk-service';
import { CodexAppServerClient } from '@plusplusoneplusplus/coc-native';
import { cocToolBridgeServer } from '../../../src/agents/llm-tools/bridge-server';

const FAKE = path.resolve(__dirname, '../../../../coc-native/rust/core/tests/fixtures/codex_client/fake-app-server.mjs');

function makeService(): CodexSDKService {
    const svc = new CodexSDKService();
    const factory = (options: { idleClose?: boolean }) =>
        new CodexAppServerClient(() => ({ command: process.execPath, prefixArgs: [FAKE] }), undefined, options);
    const internals = svc as unknown as { appServerClientFactory: unknown; codexCtor: unknown; sdk: unknown; availabilityCache: unknown };
    internals.appServerClientFactory = factory;
    internals.codexCtor = function () { /* availability marker */ };
    internals.sdk = factory({ idleClose: true });
    internals.availabilityCache = { available: true };
    return svc;
}

describe('CodexSDKService steering', () => {
    let svc: CodexSDKService | undefined;

    afterEach(() => {
        svc?.dispose();
        svc = undefined;
        cocToolBridgeServer.closeAll();
    });

    for (const warm of [true, false]) {
        it(`steers a running ${warm ? 'warm' : 'cold'} turn into the same response`, async () => {
            svc = makeService();
            const service = svc;
            let threadId: string | undefined;
            let steered: boolean | undefined;
            let steering: Promise<void> | undefined;
            const result = await service.sendMessage({
                prompt: 'please wait',
                workingDirectory: os.tmpdir(),
                ...(warm ? { keepWarm: true, warmKey: 'chat-1' } : {}),
                onSessionCreated: (id) => {
                    threadId = id;
                    // Steer once the turn is live on the app-server.
                    const attempt = async (): Promise<void> => {
                        steered = await service.steerSession(id, 'also do X');
                        if (!steered) { await new Promise(r => setTimeout(r, 20)); return attempt(); }
                    };
                    steering = attempt();
                },
            });
            expect(result.success).toBe(true);
            // The turn can finish before the steer call's own answer is handled.
            await steering;
            expect(steered).toBe(true);
            expect(result.response).toBe('steered: also do X');
            expect(result.sessionId).toBe(threadId);
            // The turn is over: nothing left to steer, so CoC would queue.
            expect(await service.steerSession(threadId!, 'late')).toBe(false);
        });
    }

    it('streams reply text token by token without repeating completed messages', async () => {
        svc = makeService();
        const streamed: string[] = [];
        const result = await svc.sendMessage({
            prompt: 'stream please',
            workingDirectory: os.tmpdir(),
            onStreamingChunk: (chunk) => { streamed.push(chunk); },
        });
        expect(result.success).toBe(true);
        // Deltas arrive as they are; the second message gets a block
        // separator and only the tail its deltas missed; the unstreamed final
        // message comes whole.
        expect(streamed.filter(c => c !== '')).toEqual(['Hel', 'lo', '\n\nWorld', '!', '\n\ndone']);
        expect(result.response).toBe('Hello\n\nWorld!\n\ndone');
    });

    it('steers image attachments as local_image input next to the text', async () => {
        svc = makeService();
        const calls: unknown[] = [];
        const sessions = (svc as unknown as { sessions: Map<string, unknown> }).sessions;
        sessions.set('t-img', { client: { steer: async (...args: unknown[]) => { calls.push(args); return true; } } });
        const ok = await svc.steerSession('t-img', 'see this', [
            { type: 'file', path: '/tmp/coc-attach-x/shot.png' },
            { type: 'file', path: '/tmp/coc-attach-x/notes.txt' },
        ]);
        expect(ok).toBe(true);
        expect(calls).toEqual([['t-img', [
            { type: 'text', text: 'see this' },
            { type: 'local_image', path: '/tmp/coc-attach-x/shot.png' },
        ]]]);
        sessions.delete('t-img');
    });

    it('refuses to steer an unknown session', async () => {
        svc = makeService();
        expect(await svc.steerSession('nope', 'x')).toBe(false);
    });
});
