/**
 * Pause, resume and restart for a project (Projects look).
 *
 * Pause holds every new turn in the project: the queues of the project's own
 * workspace and of its local sandbox threads are paused (queued messages,
 * wake-ups and thread results wait there), and every chat running a turn is
 * stopped and remembered. Resume releases the queues and sends each stopped
 * chat a "continue" message. Remote sandbox threads keep running; their
 * results reach the project chat's held queue.
 *
 * Restart stops the project chat's turn and closes its warm provider process,
 * so its next turn starts a new process on the same session. Reset requires
 * an idle orchestrator and clears its transcript and session binding in place;
 * its next turn starts on the project's orchestrator model when one is set.
 *
 * Every effect is injected so this module stays free of server wiring.
 * When coc-server answers ProjectService it does all of this itself
 * (`rust/server/src/services/project_pause.rs`), except the hold at start, and
 * asks for the same effects through {@link projectPauseFrontRegistration}.
 */

import type { ProcessStore } from '@plusplusoneplusplus/forge';
import type { FrontRegistration } from '../front-events';
import { processOperationAdmission } from '../processes/process-operation-admission';
import { readRepoGroup, setRepoGroupPaused } from './repo-group-workspace';

export const PROJECT_RESUME_MESSAGE = 'The project was paused while you were working and has now resumed. Continue where you left off.';

/** A chat in one of the project's local sandboxes. */
export interface LocalProjectThread {
    workspaceId: string;
}

export interface ProjectPauseDeps {
    dataDir: string;
    store: Pick<ProcessStore, 'getProcessSummaries' | 'getProcess' | 'resetConversation'>;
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
    now?(): Date;
    log?(message: string): void;
}

export interface ProjectPauseOps {
    pause(projectId: string): Promise<void>;
    resume(projectId: string): Promise<void>;
    restartProjectChat(projectId: string): Promise<void>;
    resetProjectChat(projectId: string): Promise<void>;
    /** Pause again the queues of every paused project (queues start unpaused after a server restart). */
    reapply(projectIds: string[]): Promise<void>;
    /** The same effects for coc-server. */
    front?: FrontRegistration;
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

const RUNNING = new Set(['running', 'cancelling']);

export function createProjectPauseOps(deps: ProjectPauseDeps): ProjectPauseOps {
    const log = deps.log ?? (() => undefined);

    async function runningChats(workspaceId: string): Promise<string[]> {
        if (!deps.store.getProcessSummaries) return [];
        const { entries } = await deps.store.getProcessSummaries({ workspaceId });
        return entries.filter(e => RUNNING.has(e.status)).map(e => e.id);
    }

    async function each(ids: string[], what: string, run: (id: string) => Promise<unknown>): Promise<string[]> {
        const done: string[] = [];
        for (const id of ids) {
            try {
                await run(id);
                done.push(id);
            } catch (err) {
                log(`[ProjectPause] ${what} ${id} failed: ${messageOf(err)}`);
            }
        }
        return done;
    }

    function requireProject(projectId: string) {
        const file = readRepoGroup(deps.dataDir, projectId);
        if (!file) throw new Error(`project ${projectId} not found`);
        return file;
    }

    return {
        front: projectPauseFrontRegistration(deps),

        async pause(projectId) {
            const project = requireProject(projectId);
            const workspaces = await workspacesOf(deps, projectId);
            // Hold new turns first, so nothing starts between the stop and the hold.
            await each(workspaces, 'pause queue', deps.pauseQueue);
            const running = (await Promise.all(workspaces.map(runningChats))).flat();
            const stopped = await each(running, 'stop chat', deps.cancelChat);
            if (project.orchestratorProcessId) {
                await each([project.orchestratorProcessId], 'close warm chat', id => deps.closeWarm?.(id) ?? Promise.resolve());
            }
            await setRepoGroupPaused(deps.dataDir, projectId, { pausedAt: (deps.now?.() ?? new Date()).toISOString(), pausedChats: stopped });
            log(`[ProjectPause] paused ${projectId}: ${workspaces.length} queue(s), ${stopped.length} chat(s) stopped`);
        },

        async resume(projectId) {
            requireProject(projectId);
            const before = await setRepoGroupPaused(deps.dataDir, projectId, null);
            await each(await workspacesOf(deps, projectId), 'resume queue', deps.resumeQueue);
            const sent = await each(before?.pausedChats ?? [], 'continue chat', id => deps.sendMessage(id, PROJECT_RESUME_MESSAGE));
            log(`[ProjectPause] resumed ${projectId}: ${sent.length} chat(s) continued`);
        },

        async restartProjectChat(projectId) {
            const chatId = requireProject(projectId).orchestratorProcessId;
            if (!chatId) throw new Error('the project chat has not started yet');
            if ((await runningChats(projectId)).includes(chatId)) await deps.cancelChat(chatId);
            await deps.closeWarm?.(chatId);
            log(`[ProjectPause] restarted project chat ${chatId} of ${projectId}`);
        },

        async resetProjectChat(projectId) {
            const chatId = requireProject(projectId).orchestratorProcessId;
            if (!chatId) throw new Error('the project chat has not started yet');
            const reset = deps.store.resetConversation?.bind(deps.store);
            if (!reset) throw new Error('conversation reset is unavailable');
            await processOperationAdmission.runExclusive(chatId, async () => {
                const project = requireProject(projectId);
                if (project.orchestratorProcessId !== chatId) throw new Error('the project chat has changed; retry reset');
                if (project.pausedAt) throw new Error('resume the project before resetting its conversation');
                const chat = await deps.store.getProcess(chatId);
                if (!chat || chat.metadata?.workspaceId !== projectId) throw new Error('the project chat is unavailable');
                if (!['completed', 'failed', 'cancelled'].includes(chat.status)
                    || chat.pendingMessages?.length || chat.pendingAskUser?.length || chat.pendingAskUserAnswer
                    || chat.metadata?.compaction?.state === 'queued' || chat.metadata?.compaction?.state === 'running'
                    || deps.hasActiveTask?.(chatId)) {
                    throw new Error('the orchestrator must be idle with no queued messages before resetting');
                }
                await deps.closeWarm?.(chatId);
                // A fresh session can start anywhere: use the project's orchestrator pick.
                const pick = project.models?.orchestrator;
                const start = pick?.provider && !pick.autoProviderRouting
                    ? { provider: pick.provider, model: pick.model, reasoningEffort: pick.reasoningEffort }
                    : undefined;
                if (!await reset(chatId, start)) throw new Error('the project chat is unavailable');
                log(`[ProjectPause] reset project chat ${chatId} of ${projectId}`);
            });
        },

        async reapply(projectIds) {
            for (const projectId of projectIds) {
                if (!readRepoGroup(deps.dataDir, projectId)?.pausedAt) continue;
                await each(await workspacesOf(deps, projectId), 'pause queue', deps.pauseQueue);
            }
        },
    };
}
