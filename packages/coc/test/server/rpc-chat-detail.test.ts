/**
 * Process records and summaries entries from the `Chat.detail` of another server's chats:
 * a summaries entry, decision cards and unknown process keys (`extra`) come out as they were.
 */
import { describe, it, expect } from 'vitest';
import { create } from '@bufbuild/protobuf';
import { ChatSchema } from '@plusplusoneplusplus/coc-api';
import { processFromChat, summaryFromChat } from '../../src/server/rpc/chat-detail';
import { chatDetailToProto } from '../helpers/chat-to-proto';

const stored = [
    { id: 'dec_1', question: 'Keep SQLite?', options: [{ label: 'Keep', consequence: 'No migration' }, { label: 'Move', consequence: 'Rewrite store' }],
        recommended: 0, reason: 'Fast enough', state: 'answered', chosen: 1, answeredBy: 'user', createdAt: '2026-12-15T07:00:00.000Z', settledAt: '2026-12-15T07:05:00.000Z' },
    { id: 'dec_2', question: 'Ship now?', options: [{ label: 'Yes', consequence: 'Merge' }, { label: 'No', consequence: 'Wait' }],
        recommended: 1, state: 'open', createdAt: '2026-12-15T07:10:00.000Z' },
];

describe('chat decisions', () => {
    it('round-trips to the stored shape for the dashboard', () => {
        const detail = chatDetailToProto({ id: 'c1', status: 'running', decisions: stored }, { full: true });
        const process = processFromChat(create(ChatSchema, { id: 'c1', detail }));
        expect(process.decisions).toEqual(stored);
    });
});

describe('chat detail', () => {
    it('rebuilds a summaries entry', () => {
        const entry = {
            id: 'c', workspaceId: 'ws', status: 'running', type: 'chat', startTime: '2026-12-14T10:00:00.000Z', promptPreview: 'p',
            title: 'T', customTitle: 'C', lastReplyPreview: 'r', liveStatus: 'l', pendingAskUserCount: 2, duration: 5, mode: 'ask',
            resolution: { resolved: false, at: '2026-12-14T11:00:00.000Z' }, botControl: { state: 'active', source: 'teams', controllerLabel: 'x' },
        };
        const chat = create(ChatSchema, { id: 'c', createdAt: { seconds: BigInt(Date.parse(entry.startTime) / 1000) }, detail: chatDetailToProto(entry) });
        expect(summaryFromChat(chat)).toEqual(entry);
    });

    it('carries unknown process keys in extra', () => {
        const record = { id: 'c', type: 'chat', status: 'completed', promptPreview: 'p', fullPrompt: 'f', groupMetadata: { g: 1 }, stale: true };
        const chat = create(ChatSchema, { id: 'c', detail: chatDetailToProto(record, { full: true }) });
        expect(processFromChat(chat)).toMatchObject({ fullPrompt: 'f', groupMetadata: { g: 1 }, stale: true });
    });
});
