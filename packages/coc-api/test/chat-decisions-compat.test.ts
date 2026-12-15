/**
 * Decision cards on the full chat view: stored decisions map to typed
 * ChatDecision messages and back to the stored shape, and leave `extra`.
 */
import { describe, it, expect } from 'vitest';
import { create } from '@bufbuild/protobuf';
import { ChatSchema } from '../src/gen/coc/v1/chat_pb';
import { chatDetailToProto, decisionsToProto, processFromChat } from '../src/chat-reads-compat';

const stored = [
    { id: 'dec_1', question: 'Keep SQLite?', options: [{ label: 'Keep', consequence: 'No migration' }, { label: 'Move', consequence: 'Rewrite store' }],
        recommended: 0, reason: 'Fast enough', state: 'answered', chosen: 1, answeredBy: 'user', createdAt: '2026-12-15T07:00:00.000Z', settledAt: '2026-12-15T07:05:00.000Z' },
    { id: 'dec_2', question: 'Ship now?', options: [{ label: 'Yes', consequence: 'Merge' }, { label: 'No', consequence: 'Wait' }],
        recommended: 1, state: 'open', createdAt: '2026-12-15T07:10:00.000Z' },
];

describe('chat decisions compat', () => {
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
