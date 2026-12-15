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
 * the home server's listings of them (`onRemoteThreadChat`). Listeners (EventService "notifications" subscriptions)
 * get events from this server only; desktop and browser clients decide
 * whether to show them (only while CoC is not in front).
 */

import type { AIProcess } from '@plusplusoneplusplus/forge';
import type { ProjectNotificationSwitches, RepoGroupFile } from './repo-group-workspace';

export type ProjectNotificationKind = 'needs_input' | 'project_chat' | 'thread';

export interface ProjectNotificationEvent {
    projectId: string;
    projectName: string;
    chatId: string;
    kind: ProjectNotificationKind;
    title: string;
    body: string;
    projectChat: boolean;
    /** The project panel's thread id for the chat. */
    threadId: string;
    at: Date;
}

export const DEFAULT_NOTIFICATION_SWITCHES: Required<ProjectNotificationSwitches> = { needsInput: true, projectChat: true, threads: false };

export function effectiveSwitches(set: ProjectNotificationSwitches | undefined): Required<ProjectNotificationSwitches> {
    return { ...DEFAULT_NOTIFICATION_SWITCHES, ...set };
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
}

interface Seen {
    status: string;
    asks: number;
    decisions: Set<string>;
}

/** Remembered chats; the oldest are forgotten past this. */
const MAX_TRACKED = 5000;
const BODY_MAX = 160;

function oneLine(text: string | undefined): string {
    const line = (text ?? '').split('\n').map(l => l.trim()).find(l => l.length > 0) ?? '';
    return line.length > BODY_MAX ? `${line.slice(0, BODY_MAX - 1)}…` : line;
}

function titleOf(p: AIProcess): string {
    return oneLine(p.customTitle || p.title || p.promptPreview) || 'Chat';
}

function workspaceOf(p: AIProcess): string | undefined {
    const ws = p.metadata?.workspaceId;
    return typeof ws === 'string' && ws ? ws : undefined;
}

export function createProjectNotifier(deps: ProjectNotifierDeps): ProjectNotifier {
    const seen = new Map<string, Seen>();
    const remoteSeen = new Map<string, { status: string; endTime: string; asks: number; decisions: number }>();
    const listeners = new Set<(event: ProjectNotificationEvent) => void>();
    const now = deps.now ?? (() => new Date());

    const emit = async (project: OwningProject, process: AIProcess, kind: ProjectNotificationKind, body: string) => {
        if (listeners.size === 0) return;
        const projectChat = workspaceOf(process) === project.id && project.file.orchestratorProcessId === process.id;
        const ws = workspaceOf(process);
        const threadId = ws && ws !== project.id
            ? await deps.threadIdOf?.(project.id, ws, process.id).catch(() => undefined) ?? process.id
            : process.id;
        const event: ProjectNotificationEvent = {
            projectId: project.id, projectName: project.file.name, chatId: process.id, kind,
            title: titleOf(process), body, projectChat, threadId, at: now(),
        };
        for (const listener of listeners) {
            try { listener(event); } catch (err) { deps.log?.(`[project-notifications] listener failed: ${String(err)}`); }
        }
    };

    /** What changed that may notify, cheapest checks first (no project read for ordinary updates). */
    const changeOf = (process: AIProcess, before: Seen, after: Seen): { kind: 'ask' | 'decision' | 'failed' | 'finished'; body: string } | undefined => {
        if (after.asks > before.asks) {
            const question = process.pendingAskUser?.[process.pendingAskUser.length - 1];
            return { kind: 'ask', body: oneLine(question?.question) || 'Waiting for your answer' };
        }
        const newDecision = (process.decisions ?? []).find(d => d.state === 'open' && !before.decisions.has(d.id));
        if (newDecision) return { kind: 'decision', body: newDecision.kind === 'not-authorized' ? oneLine(newDecision.question) : `Decision: ${oneLine(newDecision.question)}` };
        if (before.status === 'running' && after.status === 'failed') return { kind: 'failed', body: oneLine(process.error) || 'The turn failed' };
        if (before.status === 'running' && after.status === 'completed') return { kind: 'finished', body: oneLine(process.result) || 'Finished' };
        return undefined;
    };

    return {
        onProcessChanged(process) {
            const after: Seen = {
                status: process.status,
                asks: process.pendingAskUser?.length ?? 0,
                decisions: new Set((process.decisions ?? []).filter(d => d.state === 'open').map(d => d.id)),
            };
            const before = seen.get(process.id);
            seen.delete(process.id);
            seen.set(process.id, after);
            if (seen.size > MAX_TRACKED) seen.delete(seen.keys().next().value!);
            // A chat seen for the first time (after a restart) only sets the baseline.
            if (!before || listeners.size === 0) return;
            const change = changeOf(process, before, after);
            if (!change) return;
            const project = deps.resolveProject(workspaceOf(process));
            if (!project) return;
            const switches = effectiveSwitches(project.file.notifications);
            if (change.kind !== 'finished') {
                if (switches.needsInput) void emit(project, process, 'needs_input', change.body);
                return;
            }
            const projectChat = project.file.orchestratorProcessId === process.id;
            if (projectChat ? switches.projectChat : switches.threads) void emit(project, process, projectChat ? 'project_chat' : 'thread', change.body);
        },

        onRemoteThreadChat(chat) {
            const key = `remote:${chat.linkId}:${chat.chatId}`;
            const before = remoteSeen.get(key);
            const after = { status: chat.status, endTime: chat.endTime ?? '', asks: chat.asks, decisions: chat.openDecisions };
            remoteSeen.delete(key);
            remoteSeen.set(key, after);
            if (remoteSeen.size > MAX_TRACKED) remoteSeen.delete(remoteSeen.keys().next().value!);
            if (!before || listeners.size === 0) return;
            const terminal = (s: string) => s === 'completed' || s === 'failed' || s === 'cancelled';
            const finishedNow = terminal(after.status) && (!terminal(before.status) || after.endTime !== before.endTime);
            const change = after.asks > before.asks ? { kind: 'needs_input' as const, body: 'Waiting for your answer' }
                : after.decisions > before.decisions ? { kind: 'needs_input' as const, body: 'A decision card is waiting for you' }
                    : finishedNow && after.status === 'failed' ? { kind: 'needs_input' as const, body: 'The turn failed' }
                        : finishedNow && after.status === 'completed' ? { kind: 'thread' as const, body: oneLine(chat.lastReplyPreview) || 'Finished' }
                            : undefined;
            if (!change) return;
            const project = deps.resolveProject(chat.projectId);
            if (!project) return;
            const switches = effectiveSwitches(project.file.notifications);
            if (change.kind === 'needs_input' ? !switches.needsInput : !switches.threads) return;
            const event: ProjectNotificationEvent = {
                projectId: project.id, projectName: project.file.name, chatId: chat.chatId, kind: change.kind,
                title: oneLine(chat.title) || 'Thread', body: change.body, projectChat: false,
                threadId: chat.linkChat ? `sandbox:${chat.linkId}` : `sandbox:${chat.linkId}:${chat.chatId}`, at: now(),
            };
            for (const listener of listeners) {
                try { listener(event); } catch (err) { deps.log?.(`[project-notifications] listener failed: ${String(err)}`); }
            }
        },

        onRemindersDue(projectId, threadIds) {
            if (listeners.size === 0 || !deps.getProcess) return;
            void (async () => {
                for (const threadId of threadIds) {
                    // Sandbox thread ids (`sandbox:<link>`) name no local chat.
                    if (threadId.startsWith('sandbox:')) continue;
                    const process = await deps.getProcess!(threadId).catch(() => undefined);
                    const project = process ? deps.resolveProject(workspaceOf(process)) : undefined;
                    if (!process || project?.id !== projectId || !effectiveSwitches(project.file.notifications).needsInput) continue;
                    await emit(project, process, 'needs_input', 'Reminder: back from being set aside');
                }
            })();
        },

        subscribe(listener) {
            listeners.add(listener);
            return () => { listeners.delete(listener); };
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
