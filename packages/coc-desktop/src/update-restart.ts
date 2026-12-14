/** Owned-server running-work check, independent of Electron dialogs. */
import type { ServerHandle } from './server-controller';
import { readQueueCounts } from './queue-counts';

export interface UpdateRestartOptions {
    server: Pick<ServerHandle, 'started' | 'url'> | null;
    confirmRunningTasks(count: number): Promise<boolean>;
    fetchFn?: typeof fetch;
}

/** A cancelled confirmation leaves the coordinator's verified download ready. */
export async function confirmUpdateRestart(options: UpdateRestartOptions): Promise<boolean> {
    // An attached server survives desktop shutdown and must remain untouched.
    if (!options.server?.started) return true;

    let count: number;
    try {
        const signal = AbortSignal.timeout(10_000);
        // No repo filter: quitting our server affects every registered workspace.
        const counts = await readQueueCounts(options.server.url, signal, options.fetchFn);
        signal.throwIfAborted();
        if (!counts) {
            throw new Error('Invalid queue response: missing queue stats.');
        }
        count = counts.running;
    } catch (error) {
        // Unknown work must not be silently treated as an idle server.
        throw new Error(`Could not check running tasks before updating: ${error instanceof Error ? error.message : String(error)}`);
    }
    return count === 0 || options.confirmRunningTasks(count);
}
