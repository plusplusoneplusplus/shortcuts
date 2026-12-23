import { runSandboxOpSync } from '@plusplusoneplusplus/coc-native';

/**
 * Queue a thread's first chat unless it already is. The caller records it as
 * queued afterwards; a server that stopped in between calls this again with the
 * same chat id, and `found` (the queue or a chat has that id) tells it was queued.
 * The rule and its proof are in coc-native's `rust/api-core/src/thread_start.rs`.
 */
export async function queueFirstChatOnce({ found, queue }: { found(): Promise<boolean>; queue(): Promise<void> }): Promise<void> {
    if (runSandboxOpSync<string>('threads.firstChatStep', { recorded: false, found: await found() }, {}) !== 'queue') return;
    try {
        await queue();
    } catch (error) {
        // Something after the queue took it can still fail: it is queued.
        if (!await found()) throw error;
    }
}
