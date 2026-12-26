/**
 * What this process asks of `coc-server` about a project's sandbox threads
 * (`rust/server/src/services/sandbox_thread_asks.rs` in coc-native), which asks
 * a server for a thread's sandbox until it answers, queues first messages, and
 * makes the sandboxes other servers ask for (`thread.start`). It also lists the
 * threads' sandboxes and runs the report pass
 * (`services/sandbox_thread_reports.rs`); this process plans the threads its own
 * tools start, tells it when a server pushed a change, hands the runs it finds
 * to the chats and shows what changes.
 */
import { internalChannel, type InternalChannelClient } from '@plusplusoneplusplus/coc-native';

/** Longer than the minute another server has to answer. */
const ASK_TIMEOUT_MS = 75_000;

export interface FrontThreadStarts {
    /** Ask for the sandbox of a stored thread; answers its server's refusal, after which the thread is forgotten. */
    ask(projectId: string, id: string): Promise<{ status: number; message: string } | undefined>;
    /** The first chat of a sandbox was stored: queue it once the sandbox is prepared. */
    firstChat(sandboxId: string): Promise<void>;
    /** The server with identity `from` pushed a change of its sandboxes: read it now. */
    hostChanged(from: string): Promise<void>;
    /** A thread's run ended: hand it back now. */
    report(): Promise<void>;
}

export function frontThreadStarts(channel: () => Pick<InternalChannelClient, 'call'> = internalChannel): FrontThreadStarts {
    return {
        ask: async (projectId, id) => {
            const { status, message } = await channel().call<{ status?: number; message?: string }>('sandboxes', 'ask-thread', { projectId, id }, ASK_TIMEOUT_MS);
            return status === undefined ? undefined : { status, message: message ?? '' };
        },
        firstChat: async id => { await channel().call('sandboxes', 'first-chat', { id }); },
        hostChanged: async from => { await channel().call('sandboxes', 'host-changed', { from }); },
        report: async () => { await channel().call('sandboxes', 'report-threads', {}); },
    };
}
