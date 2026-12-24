/**
 * Project notifications: turns chat changes into "notify the user" events,
 * filtered by each project's switches (group.json `notifications`):
 *
 *  - needsInput (default on): a chat of the project starts waiting for the
 *    user (an ask_user question, a new decision card), a turn fails, or a
 *    thread comes back from a reminder.
 *  - projectChat (default on): the project chat finishes a turn.
 *  - threads (default off): any other chat of the project finishes a turn.
 *
 * Chats belong to a project when they run in its folder or in one of its
 * local sandboxes; threads in its sandboxes on other servers are fed from
 * the home server's listings of them (`onRemoteThreadChat`). coc-native
 * decides what notifies (`project_activity/notifications.rs`). Listeners (EventService "notifications" subscriptions)
 * get events from this server only; desktop and browser clients decide
 * whether to show them (only while CoC is not in front).
 *
 * When coc-server serves EventService and owns the chat database it makes the
 * notifications itself (`rust/server/src/services/project_notifications.rs`)
 * from what `front` passes on.
 */

import type { AIProcess } from '@plusplusoneplusplus/forge';
import {
    effectiveNotificationSwitches, projectChatNotification, ProjectChatWatcher, projectReminderNotification, remoteThreadNotification,
    type NotifiedProject, type ProjectChatNotification,
} from '@plusplusoneplusplus/coc-native';
import type { FrontRegistration } from '../front-events';
import type { RepoGroupFile } from './repo-group-workspace';

export { effectiveNotificationSwitches as effectiveSwitches };

export interface ProjectNotificationEvent extends ProjectChatNotification {
    /** The project panel's thread id for the chat. */
    threadId: string;
    at: Date;
}

export interface OwningProject {
    id: string;
    file: RepoGroupFile;
}

export interface ProjectNotifierDeps {
    /** The project a chat's workspace belongs to (its folder or a local sandbox of it). */
    resolveProject(workspaceId: string | undefined): OwningProject | undefined;
    /** Panel thread id of a chat in a sandbox workspace; absent = the chat id. */
    threadIdOf?(projectId: string, workspaceId: string, chatId: string): Promise<string | undefined>;
    /** Read a chat (for reminders, which name a thread, not a chat change). */
    getProcess?(chatId: string): Promise<AIProcess | undefined>;
    now?: () => Date;
    log?(line: string): void;
}

/** A project thread's chat on another server, as the home server last listed it. */
export interface RemoteThreadChat {
    projectId: string;
    linkId: string;
    chatId: string;
    /** True when the chat is the thread's own (not another chat in its sandbox). */
    linkChat: boolean;
    title: string;
    status: string;
    endTime?: string;
    asks: number;
    openDecisions: number;
    lastReplyPreview?: string;
}

export interface ProjectNotifier {
    /** Feed every process change (header). */
    onProcessChanged(process: AIProcess): void;
    /** Feed each listing of a remote sandbox thread's chat (state is diffed against the last listing). */
    onRemoteThreadChat(chat: RemoteThreadChat): void;
    /** Threads that came back from a reminder (thread ids as in group.json threadMarks). */
    onRemindersDue(projectId: string, threadIds: string[]): void;
    /** Listen for notifications; returns the unsubscribe. */
    subscribe(listener: (event: ProjectNotificationEvent) => void): () => void;
    /** Everything fed here, for coc-server. */
    front: FrontRegistration;
}

function workspaceOf(p: AIProcess): string | undefined {
    const ws = p.metadata?.workspaceId;
    return typeof ws === 'string' && ws ? ws : undefined;
}

function projectOf({ id, file }: OwningProject): NotifiedProject {
    return { id, name: file.name, orchestratorProcessId: file.orchestratorProcessId, notifications: file.notifications };
}

function chatOf(p: AIProcess) {
    return { id: p.id, workspaceId: workspaceOf(p), customTitle: p.customTitle, title: p.title, promptPreview: p.promptPreview };
}

export function createProjectNotifier(deps: ProjectNotifierDeps): ProjectNotifier {
    const watcher = new ProjectChatWatcher();
    const listeners = new Set<(event: ProjectNotificationEvent) => void>();
    /** coc-server's open streams. */
    const feeds = new Set<(line: unknown) => void>();
    const feed = (line: object) => { for (const pass of feeds) {pass(line);} };
    const now = deps.now ?? (() => new Date());

    const send = (event: ProjectNotificationEvent) => {
        for (const listener of listeners) {
            try { listener(event); } catch (err) { deps.log?.(`[project-notifications] listener failed: ${String(err)}`); }
        }
    };

    const emit = async (project: OwningProject, process: AIProcess, event: ProjectChatNotification) => {
        const ws = workspaceOf(process);
        const threadId = ws && ws !== project.id
            ? await deps.threadIdOf?.(project.id, ws, process.id).catch(() => undefined) ?? process.id
            : process.id;
        send({ ...event, threadId, at: now() });
    };

    return {
        onProcessChanged(process) {
            const state = {
                id: process.id,
                status: process.status,
                asks: process.pendingAskUser?.length ?? 0,
                openDecisionIds: (process.decisions ?? []).filter(d => d.state === 'open').map(d => d.id),
            };
            feed({ kind: 'chat', ...state });
            const changed = watcher.changed(state);
            if (!changed || listeners.size === 0) return;
            const project = deps.resolveProject(workspaceOf(process));
            if (!project) return;
            const { change, decisionId } = changed;
            const decision = decisionId === undefined ? undefined : process.decisions?.find(d => d.state === 'open' && d.id === decisionId);
            const event = projectChatNotification({
                change,
                chat: chatOf(process),
                project: projectOf(project),
                text: change === 'failed' ? process.error : change === 'finished' ? process.result : undefined,
                question: change === 'ask' ? process.pendingAskUser?.at(-1)?.question : decision?.question,
                notAuthorized: decision?.kind === 'not-authorized',
            });
            if (event) void emit(project, process, event);
        },

        onRemoteThreadChat(chat) {
            feed({ kind: 'remote', chat });
            const change = watcher.remoteChanged(chat);
            if (!change || listeners.size === 0) return;
            const project = deps.resolveProject(chat.projectId);
            if (!project) return;
            const event = remoteThreadNotification({ change, chat, project: projectOf(project) });
            if (event) send({ ...event, at: now() });
        },

        onRemindersDue(projectId, threadIds) {
            feed({ kind: 'reminders', projectId, threadIds });
            if (listeners.size === 0 || !deps.getProcess) return;
            void (async () => {
                for (const threadId of threadIds) {
                    // Sandbox thread ids (`sandbox:<link>`) name no local chat.
                    if (threadId.startsWith('sandbox:')) continue;
                    const process = await deps.getProcess!(threadId).catch(() => undefined);
                    const project = process ? deps.resolveProject(workspaceOf(process)) : undefined;
                    if (!process || project?.id !== projectId) continue;
                    const event = projectReminderNotification({ chat: chatOf(process), project: projectOf(project) });
                    if (event) await emit(project, process, event);
                }
            })();
        },

        subscribe(listener) {
            listeners.add(listener);
            return () => { listeners.delete(listener); };
        },

        front: {
            streams: {
                /** How each chat that was written now stands, each listing of a remote thread's chat, and the threads back from a reminder. */
                'project-chat-changes': (_body, pass) => {
                    feeds.add(pass);
                    return () => { feeds.delete(pass); };
                },
            },
        },
    };
}

/** A notifier subscription as an async stream (EventService "notifications"), ended by `signal`. */
export async function* notificationStream(notifier: ProjectNotifier, signal: AbortSignal): AsyncIterable<ProjectNotificationEvent> {
    const queue: ProjectNotificationEvent[] = [];
    let wake: (() => void) | undefined;
    const unsubscribe = notifier.subscribe(event => {
        queue.push(event);
        if (queue.length > 100) queue.shift();
        wake?.();
    });
    const onAbort = () => wake?.();
    signal.addEventListener('abort', onAbort);
    try {
        while (!signal.aborted) {
            const next = queue.shift();
            if (next) {
                yield next;
                continue;
            }
            await new Promise<void>(resolve => { wake = resolve; });
            wake = undefined;
        }
    } finally {
        signal.removeEventListener('abort', onAbort);
        unsubscribe();
    }
}
