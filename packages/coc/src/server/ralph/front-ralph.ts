/**
 * What `coc-server`'s Ralph actions (`rust/server/src/services/ralph_runs.rs`)
 * need of this server while its queue goes first and it keeps the page updates:
 * queueing a session's next task, and telling who listens that a session
 * changed or was stopped.
 */
import { RalphSessionStore } from '@plusplusoneplusplus/coc-native';
import type { CreateTaskInput } from '@plusplusoneplusplus/forge';
import type { FrontRegistration } from '../front-events';
import type { QueueLink } from '../queue/queue-link';
import type { RalphSessionOps } from './ralph-session-ops';

export interface FrontRalphDeps {
    dataDir: string;
    ralphSessions: Pick<RalphSessionOps, 'enqueueTask' | 'publishStopped'>;
    queueLink: QueueLink | undefined;
}

export function ralphFrontRegistration({ dataDir, ralphSessions, queueLink }: FrontRalphDeps): FrontRegistration {
    return {
        events: {
            'ralph-session-changed': {
                fields: ['workspaceId', 'sessionId'],
                handle: ({ workspaceId, sessionId }) => new RalphSessionStore({ dataDir }).announceChange(workspaceId, sessionId),
            },
        },
        queries: {
            /** `task` is JSON text, which keeps the order of its keys. Answers once coc-server's queue has the task. */
            'ralph-enqueue': async ({ task }) => {
                if (typeof task !== 'string') {return undefined;}
                const id = await ralphSessions.enqueueTask(JSON.parse(task) as CreateTaskInput);
                await queueLink?.stored();
                return { id };
            },
            'ralph-stopped': async ({ workspaceId, sessionId, processId, totalIterations }) => {
                if (typeof workspaceId !== 'string' || typeof sessionId !== 'string' || typeof processId !== 'string' || typeof totalIterations !== 'number') {return undefined;}
                ralphSessions.publishStopped({ workspaceId, sessionId, processId, totalIterations });
                return true;
            },
        },
    };
}
