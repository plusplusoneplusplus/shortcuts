/** What coc-server makes the project notifications from. Which of it notifies whom, and how, is tested there. */
import { describe, it, expect } from 'vitest';
import type { AIProcess } from '@plusplusoneplusplus/forge';
import { createProjectNotifier } from '../../src/server/workspaces/project-notifications';

describe('project notifications', () => {
    it('passes on how each chat stands, remote listings and due reminders, to every open stream', () => {
        const notifier = createProjectNotifier();
        const open = () => {
            const lines: unknown[] = [];
            return { lines, stop: notifier.front.streams!['project-chat-changes']({}, line => { lines.push(line); })! };
        };
        const [first, second] = [open(), open()];
        const chat = { id: 'c', type: 'chat', promptPreview: 'Chat', status: 'running', startTime: new Date(), result: 'private text' } as AIProcess;
        const decision = (id: string, state: 'open' | 'answered') => ({ id, question: 'Keep SQLite?', options: [], recommended: 0, state, createdAt: '' });
        notifier.onProcessChanged(chat);
        notifier.onProcessChanged({
            ...chat, status: 'completed', decisions: [decision('d1', 'answered'), decision('d2', 'open')],
            pendingAskUser: [{ batchId: 'b', questionId: 'q', question: 'Which branch?', type: 'text', turnIndex: 1, index: 0, batchSize: 1 }],
        });
        const remote = { projectId: 'p', linkId: 'L', chatId: 'r', linkChat: true, title: 'Far', status: 'running', asks: 0, openDecisions: 0 };
        notifier.onRemoteThreadChat(remote);
        second.stop();
        notifier.onRemindersDue('p', ['c', 'sandbox:L']);
        const told = [
            { kind: 'chat', id: 'c', status: 'running', asks: 0, openDecisionIds: [] },
            { kind: 'chat', id: 'c', status: 'completed', asks: 1, openDecisionIds: ['d2'] },
            { kind: 'remote', chat: remote },
            { kind: 'reminders', projectId: 'p', threadIds: ['c', 'sandbox:L'] },
        ];
        expect(first.lines).toEqual(told);
        expect(second.lines).toEqual(told.slice(0, 3));
    });
});
