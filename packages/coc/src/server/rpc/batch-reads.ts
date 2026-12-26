import type { ConnectRouter, ServiceImpl } from '@connectrpc/connect';
import { runBatchReads, type ServerService } from '@plusplusoneplusplus/coc-api';
import { trackWork } from '../logging/event-loop-watchdog';
import { measurePhases, phaseSummary } from '../logging/request-phases';
import { getServerLogger } from '../logging/server-logger';
import { SLOW_RPC_MS } from './rpc-handler';

/**
 * Runs one batched read with its own phase timings, names it for stall logs,
 * and logs it with that split when it took {@link SLOW_RPC_MS} or more, like a
 * slow /rpc call.
 */
async function timeBatchRead<T>(method: string, read: () => Promise<T>): Promise<T> {
    const startTime = Date.now();
    const endWork = trackWork(`BatchReads POST /rpc/${method}`);
    try {
        const { result, phases } = await measurePhases(read);
        const durationMs = Date.now() - startTime;
        if (durationMs >= SLOW_RPC_MS) {
            getServerLogger().warn({ method: 'POST', path: `/rpc/${method}`, batch: true, durationMs, ...phaseSummary(phases, durationMs) }, 'slow request');
        }
        return result;
    } finally {
        endWork();
    }
}

/** `ServerService.BatchReads` over the services of `router`. */
export const createBatchReads = (router: ConnectRouter): ServiceImpl<typeof ServerService>['batchReads'] =>
    (req, ctx) => runBatchReads(router, req.reads, { signal: ctx.signal, header: ctx.requestHeader, around: timeBatchRead });
