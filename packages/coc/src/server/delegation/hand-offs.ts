/**
 * Brings the results of work one chat handed to another back to the chat that
 * asked. This process does it ({@link DelegatedJobResults} records results,
 * {@link DelegatedJobReviews} delivers them), or `coc-server` does with
 * `COC_STORE_OWNER_PROJECT_REPLIES=server` (`rust/server/src/project_replies.rs`);
 * then this process only says when a row of the ledger changed, and when asked
 * puts a reply on the channel between servers or into a chat (the latter only
 * while it sends the chats their messages, `COC_STORE_OWNER_CHAT_DELIVERY`).
 */

import { internalChannel, storeOwner, type StoreOwner } from '@plusplusoneplusplus/coc-native';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import type { FrontRegistration } from '../front-events';
import {
    emitDeliveryEvents, ReviewDeliveryRejectedError, type ProcessMessageDeliveryService,
} from '../processes/process-message-delivery-service';
import { DelegatedJobResults } from './delegated-job-results';
import { DelegatedJobReviews } from './delegated-job-reviews';
import type { DelegatedJob } from './delegated-job-store';

export interface HandOffs {
    /** Record results that are known but not in the ledger yet, and deliver what waits. */
    settle(): Promise<void>;
    /** A result was recorded in the ledger. */
    onResult(job: DelegatedJob): Promise<void>;
    /** A Ralph run's session became known. */
    reconcileExecutionOwner(workspaceId: string, processId: string): Promise<void>;
    dispose(): void;
    /** What `coc-server` asks while it delivers the replies. */
    front: FrontRegistration;
}

export type HandOffDeps =
    & Omit<ConstructorParameters<typeof DelegatedJobResults>[0], 'onResult'>
    & Omit<ConstructorParameters<typeof DelegatedJobReviews>[0], 'delivery' | 'replyToServer' | 'store'>
    & {
        store: ProcessStore;
        delivery: Pick<ProcessMessageDeliveryService, 'deliverOnce' | 'deliverNoticeOnce'>;
        replyToServer(job: DelegatedJob): void | Promise<void>;
    };

export function createHandOffs(deps: HandOffDeps, owner: StoreOwner = storeOwner('project_replies')): HandOffs {
    const front = repliesFrontRegistration(deps);
    if (owner === 'server') {
        const changed = () => internalChannel().call<void>('project_replies', 'changed', {});
        return { settle: changed, onResult: changed, reconcileExecutionOwner: async () => {}, dispose: () => {}, front };
    }
    const reviews = new DelegatedJobReviews(deps);
    const { getRetainedTask: _, ...resultDeps } = deps;
    const results = new DelegatedJobResults({ ...resultDeps, onResult: job => reviews.schedule(job) });
    return {
        settle: () => results.restore(),
        onResult: job => reviews.schedule(job),
        reconcileExecutionOwner: (workspaceId, processId) => results.reconcileExecutionOwner(workspaceId, processId),
        dispose: () => {
            results.dispose();
            reviews.dispose();
        },
        front,
    };
}

/** What `coc-server` learns of a reply: `rejected` says why the chat can never take it. */
type Delivered = { deferred?: true } | { rejected: string };

function repliesFrontRegistration({ store, delivery, recoverPendingMessages, replyToServer }: HandOffDeps): FrontRegistration {
    async function deliver(workspaceId: string, chatId: string, receipt: string, content: string, notice: boolean): Promise<Delivered> {
        try {
            if (notice) return await delivery.deliverNoticeOnce(workspaceId, chatId, receipt, content) === 'deferred' ? { deferred: true } : {};
            const { events, path } = await delivery.deliverOnce(workspaceId, chatId, receipt, { content, displayContent: content });
            emitDeliveryEvents(store, chatId, events);
            if (path === 'buffered') await recoverPendingMessages?.(workspaceId, chatId);
            return {};
        } catch (error) {
            if (!(error instanceof ReviewDeliveryRejectedError)) throw error;
            return { rejected: error.message };
        }
    }
    return {
        queries: {
            /** Put a reply, or the notice of a cancelled message, into the chat that asked, once per receipt. */
            'project-reply-deliver': async ({ workspaceId, chatId, receipt, content, notice }) =>
                [workspaceId, chatId, receipt, content].every(part => typeof part === 'string' && part)
                    ? deliver(workspaceId as string, chatId as string, receipt as string, content as string, notice === true)
                    : undefined,
            /** Queue a result for the server whose project asked; `job` is its row as JSON. */
            'project-reply-send': async ({ job }) => {
                if (typeof job !== 'string') return undefined;
                await replyToServer(JSON.parse(job) as DelegatedJob);
                return {};
            },
        },
    };
}
