/**
 * The chats of a chat app that a job answers to. `coc-server` tells them how a
 * job went (`rust/server/src/messaging.rs` in coc-native); this server names
 * the jobs (`front-messaging.ts`).
 */
import type { MessagingJobOrigin } from '@plusplusoneplusplus/coc-native';

export function connectorMessagingOrigin(origin: MessagingJobOrigin): MessagingJobOrigin {
    return { connector: origin.connector, chatKey: origin.chatKey,
        ...(origin.threadId ? { threadId: origin.threadId } : {}) };
}

/** A job whose end a chat is told. */
export interface TrackedJob {
    processId: string;
    workspaceId: string;
    origin: MessagingJobOrigin;
    taskId?: string;
    autoCompact?: { turnIndex: number };
}

/** A finished job's result that a chat is told word for word. */
export interface JobResult {
    processId: string;
    workspaceId: string;
    origin: MessagingJobOrigin;
    receiptId: string;
    repo: string;
    title: string;
    body: string;
    status: 'completed' | 'failed' | 'cancelled';
}

/** What the rest of the server calls. */
export interface JobNoticeCalls {
    restore(): Promise<void>;
    track(job: TrackedJob): Promise<void>;
    /** Saved once this is over. */
    queueResult(job: JobResult): Promise<void>;
    reconcile(): Promise<void>;
}
