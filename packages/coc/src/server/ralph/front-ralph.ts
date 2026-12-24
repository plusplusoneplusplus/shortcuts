/**
 * What `coc-server`'s Ralph sessions (`rust/server/src/services/ralph_runs.rs`,
 * `ralph_starts.rs` and `ralph_follow.rs`) need of this server while its queue
 * goes first and it keeps the settings and the page updates: whether Ralph is
 * on and how many loops it may add, queueing a session's next task, and telling
 * who listens that a session changed, asks, ended, or runs the goal of an
 * interview.
 */
import { RalphSessionStore } from '@plusplusoneplusplus/coc-native';
import type { CreateTaskInput } from '@plusplusoneplusplus/forge';
import type { FrontRegistration } from '../front-events';
import type { QueueLink } from '../queue/queue-link';
import type { QueueRuntimeConfig } from '../queue/queue-runtime-config';
import type { RalphSessionOps } from './ralph-session-ops';

export interface FrontRalphDeps {
    dataDir: string;
    ralphSessions: Pick<RalphSessionOps, 'capabilities' | 'enqueueTask' | 'executionAdmitted' | 'publishEnded' | 'publishAwaitingInput'>;
    queueConfig: Pick<QueueRuntimeConfig, 'getRalphFinalCheckPolicy'>;
    queueLink: QueueLink | undefined;
}

export function ralphFrontRegistration({ dataDir, ralphSessions, queueConfig, queueLink }: FrontRalphDeps): FrontRegistration {
    return {
        events: {
            'ralph-session-changed': {
                fields: ['workspaceId', 'sessionId'],
                handle: ({ workspaceId, sessionId }) => new RalphSessionStore({ dataDir }).announceChange(workspaceId, sessionId),
            },
        },
        queries: {
            /**
             * `task` is JSON text, which keeps the order of its keys; it goes into the queue `queue`, or that of its repo.
             * Answers once coc-server's queue has the task, or why there is none.
             */
            'ralph-enqueue': async ({ task, queue }) => {
                const manager = typeof queue === 'number' ? queueLink?.managerOf(queue) : undefined;
                if (typeof task !== 'string' || (queue !== undefined && !manager)) {return undefined;}
                let id: string;
                try {
                    const input = JSON.parse(task) as CreateTaskInput;
                    id = manager ? manager.enqueue(input) : await ralphSessions.enqueueTask(input);
                } catch (error) {
                    return { refused: error instanceof Error ? error.message : String(error) };
                }
                await queueLink?.stored();
                return { id };
            },
            'ralph-capabilities': async () => ralphSessions.capabilities(),
            'ralph-admitted': async ({ workspaceId, processId }) => {
                if (typeof workspaceId !== 'string' || typeof processId !== 'string') {return undefined;}
                await ralphSessions.executionAdmitted(workspaceId, processId);
                return true;
            },
            'ralph-policy': async () => ({ maxGapFixLoops: queueConfig.getRalphFinalCheckPolicy().maxGapFixLoops }),
            'ralph-ended': async ({ workspaceId, sessionId, processId, totalIterations, reason }) => {
                if (typeof workspaceId !== 'string' || typeof sessionId !== 'string' || typeof processId !== 'string'
                    || typeof totalIterations !== 'number' || typeof reason !== 'string') {return undefined;}
                ralphSessions.publishEnded({ workspaceId, sessionId, processId, totalIterations, reason });
                return true;
            },
            'ralph-awaiting-input': async ({ workspaceId, sessionId, processId, iteration }) => {
                if (typeof workspaceId !== 'string' || typeof sessionId !== 'string' || typeof processId !== 'string' || typeof iteration !== 'number') {return undefined;}
                ralphSessions.publishAwaitingInput({ workspaceId, sessionId, processId, iteration });
                return true;
            },
        },
    };
}
