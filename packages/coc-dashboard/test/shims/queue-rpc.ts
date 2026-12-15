import { vi } from 'vitest';

// Queue reads and per-task queue calls go over ChatService (queue/queueRpc).
// Component tests fake them either as `client.queue.<op>` on the client they
// hand in (old method names: list, getTask, enqueue...), or as fetches to the
// old `/api/queue/*` routes; route each queueRpc function to the first, else
// to a test-only REST client (test/helpers/rest-queue-client.ts). Tests of
// queue/queueRpc itself call `vi.unmock` on this module.
const OLD_NAMES = {
    readQueue: 'list', readQueueStats: 'stats', readQueueHistory: 'history', readQueueRepos: 'repos',
    readQueueTask: 'getTask', readQueueImages: 'images', readResolvedPrompt: 'resolvedPrompt',
    enqueueTask: 'enqueue', retryQueueTask: 'retry', summarizeChats: 'summarize',
    readProviderChoices: 'providerChoices', setQueuedProvider: 'setProvider',
} as const;

vi.mock('../../src/react/queue/queueRpc', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/react/queue/queueRpc')>();
    const { restQueueFor } = await import('../helpers/rest-queue-client');
    const routed: Record<string, unknown> = {};
    for (const [fn, old] of Object.entries(OLD_NAMES)) {
        routed[fn] = (client: { queue?: Record<string, unknown> }, ...args: unknown[]) => {
            // retryQueueTask takes the provider bare; the old retry took { provider }.
            const oldArgs = fn === 'retryQueueTask' ? [args[0], args[1] ? { provider: args[1] } : undefined] : args;
            const faked = client?.queue?.[old];
            if (typeof faked === 'function') {return (faked as (...a: unknown[]) => unknown).apply(client.queue, oldArgs);}
            let rest: Record<string, unknown> = {};
            try { rest = restQueueFor(client as never) as unknown as Record<string, unknown>; } catch { /* no REST transport */ }
            const viaRest = rest[old];
            if (typeof viaRest === 'function') {return (viaRest as (...a: unknown[]) => unknown).apply(rest, oldArgs);}
            return Promise.reject(new Error(`queue.${old} is not faked in this test`));
        };
    }
    return { ...actual, ...routed };
});
