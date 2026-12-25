/**
 * What coc-server makes the project notifications from
 * (`rust/server/src/services/project_notifications.rs`): each chat written
 * here, each listing of a thread's chat on another server, and the threads that
 * come back from a reminder.
 */

import type { AIProcess } from '@plusplusoneplusplus/forge';
import type { FrontRegistration } from '../front-events';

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
    /** Everything fed here, for coc-server. */
    front: FrontRegistration;
}

export function createProjectNotifier(): ProjectNotifier {
    /** coc-server's open streams. */
    const feeds = new Set<(line: unknown) => void>();
    const feed = (line: object) => { for (const pass of feeds) {pass(line);} };
    return {
        onProcessChanged(process) {
            feed({
                kind: 'chat',
                id: process.id,
                status: process.status,
                asks: process.pendingAskUser?.length ?? 0,
                openDecisionIds: (process.decisions ?? []).filter(d => d.state === 'open').map(d => d.id),
            });
        },

        onRemoteThreadChat(chat) {
            feed({ kind: 'remote', chat });
        },

        onRemindersDue(projectId, threadIds) {
            feed({ kind: 'reminders', projectId, threadIds });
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
