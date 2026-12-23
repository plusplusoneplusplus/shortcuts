import { describe, expect, it } from 'vitest';
import { create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { ChatDecisionSchema, ChatListDetailSchema, ChatSchema } from '@plusplusoneplusplus/coc-api';
import { processFromChat, summaryFromChat } from '../../../src/react/api/chatRecords';

const at = (iso: string) => timestampFromDate(new Date(iso));

describe('chat records', () => {
    it('keeps detached commands from GetChat and clears them when the next read has none', () => {
        const chat = create(ChatSchema, {
            id: 'c',
            backgroundCommands: [{ id: '0', description: 'sleep 120', pid: 4242 }],
        });
        expect(processFromChat(chat).backgroundCommands).toEqual([{ id: '0', description: 'sleep 120', pid: 4242 }]);
        chat.backgroundCommands = [];
        expect(processFromChat(chat).backgroundCommands).toEqual([]);
    });

    it('rebuilds a summaries entry from a list row', () => {
        const chat = create(ChatSchema, {
            id: 'c', createdAt: at('2026-12-14T10:00:00.000Z'), folderId: 'f1',
            detail: create(ChatListDetailSchema, {
                workspaceId: 'ws', status: 'running', type: 'chat', promptPreview: 'p', generatedTitle: 'T', customTitle: 'C',
                lastReplyPreview: 'r', liveStatus: 'l', pendingQuestionCount: 2, durationMs: 5, mode: 'ask',
                resolution: { resolved: false, at: at('2026-12-14T11:00:00.000Z') },
                botControl: { state: 'active', source: 'teams', controllerLabel: 'x' },
            }),
        });
        expect(summaryFromChat(chat)).toEqual({
            id: 'c', workspaceId: 'ws', status: 'running', type: 'chat', startTime: '2026-12-14T10:00:00.000Z', promptPreview: 'p',
            title: 'T', customTitle: 'C', lastReplyPreview: 'r', liveStatus: 'l', pendingAskUserCount: 2, duration: 5, mode: 'ask',
            folderId: 'f1', resolution: { resolved: false, at: '2026-12-14T11:00:00.000Z' },
            botControl: { state: 'active', source: 'teams', controllerLabel: 'x' },
        });
    });

    it('rebuilds a process record with its decisions and extra keys', () => {
        const chat = create(ChatSchema, {
            id: 'c',
            detail: create(ChatListDetailSchema, {
                type: 'chat', status: 'completed', promptPreview: 'p', fullPrompt: 'f',
                decisions: [create(ChatDecisionSchema, {
                    id: 'dec_1', question: 'Ship?', options: [{ label: 'Yes', consequence: 'Merge' }], recommended: 0, state: 'open',
                    createdAt: at('2026-12-15T07:10:00.000Z'),
                })],
                extra: { groupMetadata: { g: 1 }, stale: true },
            }),
        });
        expect(processFromChat(chat)).toMatchObject({
            id: 'c', type: 'chat', status: 'completed', fullPrompt: 'f', groupMetadata: { g: 1 }, stale: true,
            decisions: [{ id: 'dec_1', question: 'Ship?', options: [{ label: 'Yes', consequence: 'Merge' }], recommended: 0, state: 'open', createdAt: '2026-12-15T07:10:00.000Z' }],
        });
    });
});
