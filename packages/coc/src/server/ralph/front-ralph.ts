/**
 * What `coc-server`'s Ralph sessions (`rust/server/src/services/ralph_runs.rs`
 * and `ralph_starts.rs`) need of this server while its queue goes first and it
 * keeps the settings and the page updates: whether Ralph is on, queueing a
 * session's next task, and telling who listens that a session changed, was
 * stopped, or runs the goal of an interview.
 */
import { RalphSessionStore } from '@plusplusoneplusplus/coc-native';
import type { CreateTaskInput } from '@plusplusoneplusplus/forge';
import type { FrontRegistration } from '../front-events';
import type { QueueLink } from '../queue/queue-link';
import type { RalphSessionOps } from './ralph-session-ops';

export interface FrontRalphDeps {
    dataDir: string;
    ralphSessions: Pick<RalphSessionOps, 'capabilities' | 'enqueueTask' | 'executionAdmitted' | 'publishStopped'>;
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
            /** `task` is JSON text, which keeps the order of its keys. Answers once coc-server's queue has the task, or why there is none. */
            'ralph-enqueue': async ({ task }) => {
                if (typeof task !== 'string') {return undefined;}
                let id: string;
                try {
                    id = await ralphSessions.enqueueTask(JSON.parse(task) as CreateTaskInput);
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
            'ralph-stopped': async ({ workspaceId, sessionId, processId, totalIterations }) => {
                if (typeof workspaceId !== 'string' || typeof sessionId !== 'string' || typeof processId !== 'string' || typeof totalIterations !== 'number') {return undefined;}
                ralphSessions.publishStopped({ workspaceId, sessionId, processId, totalIterations });
                return true;
            },
        },
    };
}
