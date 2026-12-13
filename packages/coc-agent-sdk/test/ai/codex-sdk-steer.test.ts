/**
 * CodexSDKService steering: a running Codex turn takes `steerSession` input
 * through its app-server client (`turn/steer`), on warm and cold turns, and
 * refuses when no turn is live so CoC queues instead.
 */

import { afterEach, describe, expect, it } from 'vitest';
import * as os from 'node:os';
import * as path from 'node:path';
import { CodexSDKService } from '../../src/codex-sdk-service';
import { CodexAppServerClient } from '../../src/codex-app-server-client';
import { cocToolBridgeServer } from '../../src/llm-tools/bridge-server';

const FAKE = path.resolve(__dirname, '../fixtures/fake-codex-app-server.mjs');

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
                    void attempt();
                },
            });
            expect(result.success).toBe(true);
            expect(steered).toBe(true);
            expect(result.response).toBe('steered: also do X');
            expect(result.sessionId).toBe(threadId);
            // The turn is over: nothing left to steer, so CoC would queue.
            expect(await service.steerSession(threadId!, 'late')).toBe(false);
        });
    }

    it('refuses to steer an unknown session', async () => {
        svc = makeService();
        expect(await svc.steerSession('nope', 'x')).toBe(false);
    });
});
