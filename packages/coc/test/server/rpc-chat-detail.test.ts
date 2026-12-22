/**
 * `Chat.detail` from process records and summaries entries, and back: decision
 * cards map to typed ChatDecision messages (and stay out of `extra`), unknown
 * process keys ride in `extra`, and a summaries entry rebuilds unchanged.
 */
import { describe, it, expect } from 'vitest';
import { create } from '@bufbuild/protobuf';
import { ChatSchema } from '@plusplusoneplusplus/coc-api';
import { chatDetailToProto, decisionsToProto, processFromChat, summaryFromChat } from '../../src/server/rpc/chat-detail';

const stored = [
    { id: 'dec_1', question: 'Keep SQLite?', options: [{ label: 'Keep', consequence: 'No migration' }, { label: 'Move', consequence: 'Rewrite store' }],
        recommended: 0, reason: 'Fast enough', state: 'answered', chosen: 1, answeredBy: 'user', createdAt: '2026-12-15T07:00:00.000Z', settledAt: '2026-12-15T07:05:00.000Z' },
    { id: 'dec_2', question: 'Ship now?', options: [{ label: 'Yes', consequence: 'Merge' }, { label: 'No', consequence: 'Wait' }],
        recommended: 1, state: 'open', createdAt: '2026-12-15T07:10:00.000Z' },
];

describe('chat decisions', () => {
    it('maps stored decisions to typed messages on the full view, not extra', () => {
        const detail = chatDetailToProto({ id: 'c1', status: 'running', decisions: stored }, { full: true });
        expect(detail.openDecisionCount).toBe(1);
        expect(detail.decisions.map(d => [d.id, d.state, d.chosen, d.recommended, d.options.length])).toEqual([
            ['dec_1', 'answered', 1, 0, 2], ['dec_2', 'open', undefined, 1, 2],
        ]);
        expect(detail.extra?.decisions).toBeUndefined();
    });

    it('round-trips to the stored shape for the dashboard', () => {
        const detail = chatDetailToProto({ id: 'c1', status: 'running', decisions: stored }, { full: true });
        const process = processFromChat(create(ChatSchema, { id: 'c1', detail }));
        expect(process.decisions).toEqual(stored);
    });

    it('skips malformed entries', () => {
        expect(decisionsToProto([null, { question: 'no id' }, 'x'])).toEqual([]);
        expect(decisionsToProto(undefined)).toEqual([]);
    });
});

describe('chat detail', () => {
    it('marks unavailable Copilot models only on failed full records', () => {
        const record = {
            status: 'failed', error: 'Model "claude-sonnet-4.6" is not available',
            metadata: { provider: 'copilot' },
        };
        expect(chatDetailToProto(record, { full: true }).extra?.unavailableModel).toBe('claude-sonnet-4.6');
        expect(chatDetailToProto({ ...record, metadata: { provider: 'claude' } }, { full: true }).extra?.unavailableModel).toBeUndefined();
        expect(chatDetailToProto({ ...record, error: 'Connection failed' }, { full: true }).extra?.unavailableModel).toBeUndefined();
        expect(chatDetailToProto({ ...record, status: 'cancelled' }, { full: true }).extra?.unavailableModel).toBeUndefined();
    });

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
