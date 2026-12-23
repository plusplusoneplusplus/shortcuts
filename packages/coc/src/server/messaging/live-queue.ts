/** Live events one slow subscriber may fall behind by before it is told to read again instead. */
const MAX_BACKLOG = 500;

/**
 * One subscriber's events until `signal` aborts: `first`, then everything
 * raised since it subscribed, which is before `first` runs. When the
 * subscriber falls too far behind, `overflow` stands for what it missed, from
 * the newest event.
 */
export async function* liveQueue<T>(
    signal: AbortSignal, subscribe: (push: (event: T) => void) => () => void, first: () => T[] | Promise<T[]>, overflow: (newest: T) => T,
): AsyncGenerator<T> {
    const queue: T[] = [];
    let wake: (() => void) | undefined;
    const unsubscribe = subscribe(event => {
        if (queue.length >= MAX_BACKLOG) {
            queue.length = 0;
            queue.push(overflow(event));
        } else {
            queue.push(event);
        }
        wake?.();
    });
    const abort = () => wake?.();
    signal.addEventListener('abort', abort);
    try {
        yield* await first();
        while (!signal.aborted) {
            if (queue.length > 0) {
                yield queue.shift()!;
                continue;
            }
            await new Promise<void>(resolve => { wake = resolve; });
            wake = undefined;
        }
    } finally {
        signal.removeEventListener('abort', abort);
        unsubscribe();
    }
}
