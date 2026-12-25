/**
 * What coc-server needs of this server to pause, resume, restart and reset a
 * project (`rust/server/src/services/project_pause.rs`): the queues of its
 * workspaces, its chats' turns and their warm provider processes. The hold of
 * paused projects' queues after a restart is made here.
 */

import type { FrontRegistration } from '../front-events';
import { processOperationAdmission } from '../processes/process-operation-admission';
import { readRepoGroup } from './repo-group-workspace';

/** A chat in one of the project's local sandboxes. */
export interface LocalProjectThread {
    workspaceId: string;
}

export interface ProjectPauseDeps {
    dataDir: string;
    /** Check for queued or running work not yet reflected in the process status. */
    hasActiveTask?(processId: string): boolean;
    /** Pause / resume one workspace's queue. */
    pauseQueue(workspaceId: string): Promise<unknown>;
    resumeQueue(workspaceId: string): Promise<unknown>;
    /** Stop a chat's running turn. */
    cancelChat(processId: string): Promise<unknown>;
    /** Send a follow-up message to a chat (queued behind the resumed queue). */
    sendMessage(processId: string, content: string): Promise<unknown>;
    /** The project's sandbox threads on this server. */
    localThreads?(projectId: string): Promise<LocalProjectThread[]>;
    /** Close a chat's warm provider process on every provider. */
    closeWarm?(processId: string): Promise<void>;
    log?(message: string): void;
}

export interface ProjectPauseOps {
    /** Pause again the queues of every paused project (queues start unpaused after a server restart). */
    reapply(projectIds: string[]): Promise<void>;
    front: FrontRegistration;
}

const messageOf = (err: unknown) => err instanceof Error ? err.message : String(err);

/** The project's own workspace and its sandboxes on this server. */
async function workspacesOf(deps: Pick<ProjectPauseDeps, 'localThreads'>, projectId: string): Promise<string[]> {
    const threads = await deps.localThreads?.(projectId).catch(() => []) ?? [];
    return [...new Set([projectId, ...threads.map(t => t.workspaceId).filter(Boolean)])];
}

/** What coc-server needs of the turns and queues while they are run here. */
export function projectPauseFrontRegistration(deps: ProjectPauseDeps): FrontRegistration {
    const done = (work: Promise<unknown> | undefined) => Promise.resolve(work).then(() => ({ failed: null }), err => ({ failed: messageOf(err) }));
    return {
        queries: {
            /** The project's own workspace and its sandboxes on this server. */
            'project-workspaces': async ({ projectId }) => typeof projectId === 'string' ? workspacesOf(deps, projectId) : undefined,
            /** Hold or release the queue of a workspace; `failed` says why it could not be. */
            'project-queue': async ({ workspaceId, paused }) => {
                if (typeof workspaceId !== 'string' || typeof paused !== 'boolean') {return undefined;}
                return done(paused ? deps.pauseQueue(workspaceId) : deps.resumeQueue(workspaceId));
            },
            /** Stop a chat's turn, close its warm process, or have it continue with `content`; `failed` as above. */
            'project-chat': async ({ chatId, action, content }) => {
                if (typeof chatId !== 'string') {return undefined;}
                switch (action) {
                    case 'stop': return done(deps.cancelChat(chatId));
                    case 'close': return done(deps.closeWarm?.(chatId));
                    case 'continue': return typeof content === 'string' ? done(deps.sendMessage(chatId, content)) : undefined;
                    default: return undefined;
                }
            },
        },
        streams: {
            /** Keeps every message and turn of a chat waiting while open. One line once it does: whether a turn of it is queued or running. */
            'chat-hold': ({ chatId }, send) => {
                if (typeof chatId !== 'string') {return undefined;}
                let release!: () => void;
                const released = new Promise<void>(resolve => { release = resolve; });
                void processOperationAdmission.runExclusive(chatId, async () => {
                    send({ active: deps.hasActiveTask?.(chatId) === true });
                    await released;
                });
                return release;
            },
        },
    };
}

export function createProjectPauseOps(deps: ProjectPauseDeps): ProjectPauseOps {
    return {
        front: projectPauseFrontRegistration(deps),

        async reapply(projectIds) {
            for (const projectId of projectIds) {
                if (!readRepoGroup(deps.dataDir, projectId)?.pausedAt) {continue;}
                for (const workspaceId of await workspacesOf(deps, projectId)) {
                    await deps.pauseQueue(workspaceId).catch(err => deps.log?.(`[ProjectPause] pause queue ${workspaceId} failed: ${messageOf(err)}`));
                }
            }
        },
    };
}
