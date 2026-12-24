/**
 * The start of a project's sandbox threads when `coc-server` does it
 * (`rust/server/src/services/sandbox_thread_asks.rs` in coc-native): asking a
 * server for a thread's sandbox until it answers, queueing first messages, and
 * making the sandboxes other servers ask for (`thread.start`). It does so when
 * it owns every store that takes; this process then only plans the threads its
 * own tools start, and shows what changes.
 */
import { internalChannel, storeOwner, type InternalChannelClient, type StoreId } from '@plusplusoneplusplus/coc-native';

/** The same ones as `Stores::for_owners` in coc-server. */
const NEEDED: readonly StoreId[] = ['sqlite', 'sandboxes', 'queue', 'remote_servers', 'peer_channel'];

/** Longer than the minute another server has to answer. */
const ASK_TIMEOUT_MS = 75_000;

export interface FrontThreadStarts {
    /** Ask for the sandbox of a stored thread; answers its server's refusal, after which the thread is forgotten. */
    ask(projectId: string, id: string): Promise<{ status: number; message: string } | undefined>;
    /** The first chat of a sandbox was stored: queue it once the sandbox is prepared. */
    firstChat(sandboxId: string): Promise<void>;
}

/** Undefined when this process starts the threads. */
export function frontThreadStarts(
    owner: typeof storeOwner = storeOwner,
    channel: () => Pick<InternalChannelClient, 'call'> = internalChannel,
): FrontThreadStarts | undefined {
    if (!NEEDED.every(store => owner(store) === 'server')) {return undefined;}
    const front = channel();
    return {
        ask: async (projectId, id) => {
            const { status, message } = await front.call<{ status?: number; message?: string }>('sandboxes', 'ask-thread', { projectId, id }, ASK_TIMEOUT_MS);
            return status === undefined ? undefined : { status, message: message ?? '' };
        },
        firstChat: async id => { await front.call('sandboxes', 'first-chat', { id }); },
    };
}
