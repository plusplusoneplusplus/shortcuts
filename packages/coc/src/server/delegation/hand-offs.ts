/**
 * Brings the results of work one chat handed to another back to the chat that
 * asked. coc-server does it (`rust/server/src/project_replies.rs`); this
 * process says when a row of the ledger changed, and when asked puts a reply on
 * the channel between servers.
 */

import { internalChannel } from '@plusplusoneplusplus/coc-native';
import type { FrontRegistration } from '../front-events';
import type { DelegatedJob } from './delegated-job-store';

export interface HandOffs {
    /** A row of the ledger changed, or may have before the start: deliver what waits. */
    settle(): Promise<void>;
    /** What `coc-server` asks while it delivers the replies. */
    front: FrontRegistration;
}

export function createHandOffs(replyToServer: (job: DelegatedJob) => void | Promise<void>): HandOffs {
    return {
        settle: () => internalChannel().call<void>('project_replies', 'changed', {}),
        front: {
            queries: {
                /** Queue a result for the server whose project asked; `job` is its row as JSON. */
                'project-reply-send': async ({ job }) => {
                    if (typeof job !== 'string') return undefined;
                    await replyToServer(JSON.parse(job) as DelegatedJob);
                    return {};
                },
            },
        },
    };
}
