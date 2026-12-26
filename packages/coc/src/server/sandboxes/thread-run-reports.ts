/**
 * Offers a project thread's finished runs to the chat that started it (usually
 * the project's orchestrator), so that chat can tell the user. coc-server
 * decides when they are posted and posts them
 * (`rust/server/src/thread_results.rs`).
 */

import { internalChannel } from '@plusplusoneplusplus/coc-native';
import type { ThreadRunReport, ThreadRunReportOutcome } from './remote-project-chats';


/** How finished thread runs are batched into one parent turn (`chat.threadResultBatching`). */
export interface ThreadResultBatching {
    enabled: boolean;
    /** Post once no new result arrived for this long, while other threads still run. */
    windowMs: number;
    /** Post at the latest this long after the first held result. */
    maxWaitMs: number;
    /** Hold while the user wrote in the chat this recently. */
    quietMs: number;
}

export const DEFAULT_THREAD_RESULT_BATCHING: ThreadResultBatching = {
    enabled: true, windowMs: 30_000, maxWaitMs: 180_000, quietMs: 60_000,
};

/**
 * Hands each finished thread run to the chat that started it. `endPass` runs
 * after every report pass with the parents that still have running threads,
 * and posts the batches that are ready.
 */
export interface ThreadRunReporter {
    (report: ThreadRunReport): Promise<ThreadRunReportOutcome>;
    endPass(runningParents: ReadonlySet<string>): Promise<void>;
}

/** Key of a parent chat in `endPass`'s running set. */
export function threadParentKey(projectId: string, parentProcessId: string): string {
    return `${projectId}\u0000${parentProcessId}`;
}

/** `batching` reads the live settings. The parts go as JSON text, since a receipt depends on the order of the fields. */
export function createThreadRunReporter(batching: () => ThreadResultBatching): ThreadRunReporter {
    const reporter = ((report: ThreadRunReport) => internalChannel().call<ThreadRunReportOutcome>('chat_delivery', 'thread-result',
        { report: JSON.stringify(report), settings: JSON.stringify({ batching: batching() }) })) as ThreadRunReporter;
    reporter.endPass = runningParents => internalChannel().call('chat_delivery', 'thread-results-end', {
        settings: JSON.stringify({ batching: batching(), running: [...runningParents].map(key => key.split('\u0000')) }),
    });
    return reporter;
}
