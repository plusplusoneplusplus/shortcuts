import { internalChannel, type InternalChannelClient } from '@plusplusoneplusplus/coc-native';

/** Takes a lock outside this process; resolves once it is held. */
export type OuterLock = (processId: string) => Promise<{ contended: boolean; release: () => void }>;

/**
 * The lock per chat that coc-server's own changes take too
 * (`rust/server/src/chat_delivery.rs`). It is held for as long as the call is
 * open, so it is free again when this process ends.
 */
export function frontChatLock(channel: Pick<InternalChannelClient, 'stream'> = internalChannel()): OuterLock {
    return processId => new Promise((resolve, reject) => {
        const open = new AbortController();
        channel.stream('chat_delivery', 'lock', { chat: processId }, line => {
            resolve({ contended: (line as { contended: boolean }).contended, release: () => open.abort() });
        }, open.signal).then(() => reject(new Error('coc-server gave no lock')), reject);
    });
}

/**
 * Serializes state-changing operations for one process while allowing unrelated
 * processes to proceed independently.
 */
export class ProcessOperationAdmission {
    private readonly tails = new Map<string, Promise<void>>();
    private outer: OuterLock | undefined;

    /** From now on hold `lock` too during every operation. */
    alsoHold(lock: OuterLock): void {
        this.outer = lock;
    }

    async runExclusive<T>(
        processId: string,
        operation: (contended: boolean) => Promise<T>,
    ): Promise<T> {
        const contended = this.tails.has(processId);
        const prior = this.tails.get(processId) ?? Promise.resolve();
        let release!: () => void;
        const current = new Promise<void>(resolve => {
            release = resolve;
        });
        const tail = prior.then(() => current, () => current);
        this.tails.set(processId, tail);

        await prior.catch(() => {});
        let held: Awaited<ReturnType<OuterLock>> | undefined;
        try {
            held = await this.outer?.(processId);
            return await operation(contended || held?.contended === true);
        } finally {
            held?.release();
            release();
            if (this.tails.get(processId) === tail) {
                this.tails.delete(processId);
            }
        }
    }
}

export const processOperationAdmission = new ProcessOperationAdmission();

// Provider execution has a longer lifetime than mutation admission. Keeping the
// gates separate lets messages and cancellation be admitted during compaction.
const executionAdmissions = new WeakMap<object, ProcessOperationAdmission>();

export function conversationExecutionAdmission(owner: object): ProcessOperationAdmission {
    let admission = executionAdmissions.get(owner);
    if (!admission) {
        admission = new ProcessOperationAdmission();
        executionAdmissions.set(owner, admission);
    }
    return admission;
}
