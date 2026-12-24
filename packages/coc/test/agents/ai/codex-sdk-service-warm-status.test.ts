/**
 * CodexSDKService warm-client status: the snapshot read (`getWarmStatus`), the
 * pushed transitions (`onWarmStatusChange`), pinning, and TTL <= 0. Sends run on
 * the shared WarmClientRegistry, as in the Copilot service.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { CodexSDKService } from '../../../src/agents/codex-sdk-service';
import { cocToolBridgeServer } from '../../../src/agents/llm-tools/bridge-server';
import { resetSDKLogger } from '../../../src/agents/logger';
import { makeWarmKey } from '../../../src/agents/warm-client-registry';
import { CODEX_PROVIDER } from '../../../src/agents/sdk-service-registry';

const WD = '/test/project';
const PROCESS_A = 'process-a';
const PROCESS_B = 'process-b';
const KEY = makeWarmKey(CODEX_PROVIDER, PROCESS_A);
const KEY_B = makeWarmKey(CODEX_PROVIDER, PROCESS_B);

/** A thread mock that streams a single successful agent message. */
function makeThread(threadId = 'thread-1') {
    return {
        id: threadId,
        runStreamed: vi.fn(async () => ({
            events: (async function* () {
                yield { type: 'thread.started' as const, thread_id: threadId };
                yield { type: 'item.completed' as const, item: { id: 'i1', type: 'agent_message', text: 'ok' } };
            })(),
        })),
    };
}

/** A recording Codex client constructor; each `new` pushes a client with spies. */
function makeRecordingCtor() {
    const clients: Array<{ startThread: ReturnType<typeof vi.fn>; resumeThread: ReturnType<typeof vi.fn> }> = [];
    const ctor = vi.fn(function () {
        const client = {
            startThread: vi.fn(() => makeThread()),
            resumeThread: vi.fn(() => makeThread()),
        };
        clients.push(client);
        return client;
    }) as unknown as new () => unknown;
    return { ctor, clients };
}

function makeService(opts: { ctor?: unknown; sdk?: unknown }): CodexSDKService {
    const svc = new CodexSDKService();
    if (opts.sdk) (svc as unknown as { sdk: unknown }).sdk = opts.sdk;
    if (opts.ctor) {
        (svc as unknown as { codexCtor: unknown }).codexCtor = opts.ctor;
        // Warm clients are app-server turn clients; the recording ctor stands in for them.
        (svc as unknown as { appServerClientFactory: unknown }).appServerClientFactory = () => new (opts.ctor as new () => unknown)();
    }
    (svc as unknown as { availabilityCache: unknown }).availabilityCache = { available: true };
    return svc;
}

function registry(svc: CodexSDKService): { size(): number } {
    return (svc as unknown as { warmRegistry: { size(): number } }).warmRegistry;
}

function makeWarmService(): CodexSDKService {
    const { ctor } = makeRecordingCtor();
    return makeService({ ctor, sdk: { startThread: vi.fn(() => makeThread()), resumeThread: vi.fn() } });
}

/** A turn that parks its client under `warmKey`. */
function warmSend(svc: CodexSDKService, warmKey: string, overrides?: { pinWarm?: boolean }) {
    return svc.sendMessage({ prompt: 'hello', workingDirectory: WD, keepWarm: true, warmKey, ...overrides });
}

function registryFull(svc: CodexSDKService): { evict(key: string): Promise<void> } {
    return (svc as unknown as { warmRegistry: { evict(key: string): Promise<void> } }).warmRegistry;
}

describe('CodexSDKService — pinned warm clients', () => {
    let svc: CodexSDKService | undefined;

    afterEach(() => {
        svc?.dispose();
        svc = undefined;
        cocToolBridgeServer.closeAll();
        resetSDKLogger();
    });

    it('pins the parked client only when pinWarm is set', async () => {
        svc = makeWarmService();
        const pinned = (key: string) => (svc as unknown as { warmRegistry: { isPinned(k: string): boolean } }).warmRegistry.isPinned(key);

        await warmSend(svc, PROCESS_A);
        expect(pinned(KEY)).toBe(false);
        await warmSend(svc, PROCESS_B, { pinWarm: true });
        expect(pinned(KEY_B)).toBe(true);
    });

    it('lists and evicts a warm client by chat key', async () => {
        svc = makeWarmService();
        await warmSend(svc, PROCESS_A);
        await warmSend(svc, PROCESS_B);
        expect(svc.warmClientKeys().sort()).toEqual([PROCESS_A, PROCESS_B]);
        await svc.evictWarm({ warmKey: PROCESS_A });
        expect(svc.warmClientKeys()).toEqual([PROCESS_B]);
        expect(svc.getWarmStatus({ warmKey: PROCESS_A })).toBe('cold');
    });
});

describe('CodexSDKService.onWarmStatusChange — bridges registry transitions (AC-01b)', () => {
    let svc: CodexSDKService | undefined;

    afterEach(() => {
        svc?.dispose();
        svc = undefined;
        cocToolBridgeServer.closeAll();
        resetSDKLogger();
    });

    it('delivers active→warm for the conversation key across a send', async () => {
        svc = makeWarmService();
        const seen: Array<[string, string]> = [];
        svc.onWarmStatusChange((key, status) => seen.push([key, status]));

        await warmSend(svc, PROCESS_A);

        expect(seen).toEqual([[KEY, 'active'], [KEY, 'warm']]);
    });

    it('unsubscribe stops further deliveries', async () => {
        svc = makeWarmService();
        const seen: Array<[string, string]> = [];
        const unsub = svc.onWarmStatusChange((key, status) => seen.push([key, status]));

        await warmSend(svc, PROCESS_A); // active, warm
        unsub();
        await registryFull(svc).evict(KEY); // cold — not delivered

        expect(seen).toEqual([[KEY, 'active'], [KEY, 'warm']]);
    });
});

describe('CodexSDKService.getWarmStatus — current warm snapshot (AC-02)', () => {
    let svc: CodexSDKService | undefined;

    afterEach(() => {
        svc?.dispose();
        svc = undefined;
        cocToolBridgeServer.closeAll();
        resetSDKLogger();
    });

    it('returns cold for a never-warmed conversation', () => {
        svc = makeWarmService();
        expect(svc.getWarmStatus({ warmKey: PROCESS_A })).toBe('cold');
    });

    it('returns warm after a warm-eligible send parks the client', async () => {
        svc = makeWarmService();

        const result = await warmSend(svc, PROCESS_A);

        expect(result.success).toBe(true);
        expect(svc.getWarmStatus({ warmKey: PROCESS_A })).toBe('warm');
        // A different process key in the same cwd is still cold.
        expect(svc.getWarmStatus({ warmKey: PROCESS_B })).toBe('cold');
    });
});

describe('CodexSDKService — TTL=0 disables warming (AC-06)', () => {
    let svc: CodexSDKService | undefined;

    afterEach(() => {
        delete process.env.COC_WARM_CLIENT_TTL_MS;
        svc?.dispose();
        svc = undefined;
        cocToolBridgeServer.closeAll();
        resetSDKLogger();
    });

    it('parks nothing after a send', async () => {
        process.env.COC_WARM_CLIENT_TTL_MS = '0';
        svc = makeWarmService();

        await warmSend(svc, PROCESS_A);

        expect(registry(svc).size()).toBe(0);
        // The snapshot read also reports cold when warming is disabled.
        expect(svc.getWarmStatus({ warmKey: PROCESS_A })).toBe('cold');
    });
});
