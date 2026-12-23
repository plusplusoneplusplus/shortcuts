/** A question that `coc-server` answers over a stream of one line, which stays open while it works on it. */
import type { InternalChannelClient, StoreId } from '@plusplusoneplusplus/coc-native';

/** Asks and waits without a time limit; stopped with `signal`. The request and the answer keep their exact fields. */
export async function askFront<T>(channel: Pick<InternalChannelClient, 'stream'>, store: StoreId, op: string, request: object, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    let outcome: { answer?: string; error?: string } = {};
    try {
        await channel.stream(store, op, { request: JSON.stringify(request) },
            line => { outcome = line as typeof outcome; }, signal);
    } catch (error) {
        signal?.throwIfAborted();
        throw error;
    }
    if (outcome.answer === undefined) {throw new Error(outcome.error ?? 'coc-server stopped the request');}
    return JSON.parse(outcome.answer) as T;
}
