import { describe, it, expect } from 'vitest';
import { latestConversationRun } from '../../src/react/features/chat/latestConversationRun';

describe('latestConversationRun', () => {
    const original = { id: 'first', status: 'failed', createdAt: 1, startedAt: 2, completedAt: 100 };
    const resumed = { id: 'resume', processId: 'queue_first', status: 'completed', createdAt: 3, startedAt: 4, completedAt: 5 };

    it('selects the newer completed run even when the old failure is first or finishes later', () => {
        expect(latestConversationRun([original, resumed], 'queue_first')).toBe(resumed);
        expect(latestConversationRun([resumed, original], 'queue_first')).toBe(resumed);
        expect(latestConversationRun([original, resumed], 'first')).toBe(resumed);
    });

    it('keeps a newer genuine failure and a queued continuation', () => {
        const failed = { ...resumed, id: 'new-failure', status: 'failed', createdAt: 6, startedAt: 7 };
        expect(latestConversationRun([failed, resumed, original], 'queue_first')).toBe(failed);
        const queued = { id: 'queued', processId: 'queue_first', createdAt: 8 };
        expect(latestConversationRun([failed, queued, original], 'queue_first')).toBe(queued);
    });

    it('orders equal execution starts by admission before using a stable id tie break', () => {
        const older = { ...resumed, id: 'z-old', createdAt: 2, startedAt: 4 };
        const newer = { ...resumed, id: 'a-new', createdAt: 3, startedAt: 4 };
        expect(latestConversationRun([older, newer], 'queue_first')).toBe(newer);
        expect(latestConversationRun([newer, older], 'queue_first')).toBe(newer);
    });

    it('matches restored follow-up payloads and skips unrelated runs and compactions', () => {
        const restored = { id: 'restored', payload: { processId: 'queue_first' }, createdAt: 8 };
        const compact = { id: 'compact', processId: 'queue_first', payload: { kind: 'compact' }, createdAt: 9 };
        expect(latestConversationRun([original, compact, restored, { id: 'other', createdAt: 10 }], 'queue_first')).toBe(restored);
        expect(latestConversationRun([compact], 'compact')).toBe(compact);
        expect(latestConversationRun([original], 'missing')).toBeUndefined();
    });
});
