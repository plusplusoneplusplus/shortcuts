import { describe, it, expect } from 'vitest';
import { isCompactionFailureSuperseded } from '../../src/react/utils/compactionFailureNotice';
import type { ClientConversationTurn } from '../../src/react/types/dashboard';

const FAILED = {
    state: 'failed',
    error: 'Codex thread/resume failed: already has an active writer',
    startedAt: '2026-12-15T01:33:50.000Z',
    completedAt: '2026-12-15T01:34:00.000Z',
};
const before = '2026-12-15T01:20:00.000Z';
const after = '2026-12-15T02:00:00.000Z';

function user(timestamp: string): ClientConversationTurn {
    return { role: 'user', content: 'hi', timestamp, timeline: [] };
}
function reply(timestamp: string, extra: Partial<ClientConversationTurn> = {}): ClientConversationTurn {
    return { role: 'assistant', content: 'done', timestamp, timeline: [], ...extra };
}

describe('isCompactionFailureSuperseded', () => {
    it('keeps the failure visible when nothing finished after it', () => {
        expect(isCompactionFailureSuperseded(FAILED, [user(before), reply(before)], { status: 'completed', endTime: before })).toBe(false);
        expect(isCompactionFailureSuperseded(FAILED, [], null)).toBe(false);
    });

    it('keeps it visible while a later turn is only running', () => {
        const turns = [user(before), reply(before), user(after), reply(after, { streaming: true })];
        expect(isCompactionFailureSuperseded(FAILED, turns, { status: 'running', endTime: before })).toBe(false);
        // Persisted view of a running turn: only the user message so far.
        expect(isCompactionFailureSuperseded(FAILED, [user(before), reply(before), user(after)], { status: 'running', endTime: before })).toBe(false);
    });

    it('hides it once a later turn completes', () => {
        const turns = [user(before), reply(before), user(after), reply(after)];
        expect(isCompactionFailureSuperseded(FAILED, turns, { status: 'completed', endTime: after })).toBe(true);
        // Turns not loaded yet (reconnect): the settled process record is enough.
        expect(isCompactionFailureSuperseded(FAILED, [], { status: 'completed', endTime: after })).toBe(true);
        // Process record stale: the settled reply is enough.
        expect(isCompactionFailureSuperseded(FAILED, turns, { status: 'completed', endTime: before })).toBe(true);
        // A completed turn followed by another one now running still counts.
        expect(isCompactionFailureSuperseded(FAILED, [...turns, user(after)], { status: 'running' })).toBe(true);
    });

    it('hides it when a later compaction succeeded (metadata replaced)', () => {
        expect(isCompactionFailureSuperseded({ ...FAILED, state: 'completed' }, [], null)).toBe(false);
    });

    it('does not count replies at the same time or older', () => {
        const turns = [user(before), reply(FAILED.completedAt)];
        expect(isCompactionFailureSuperseded(FAILED, turns, { status: 'completed', endTime: FAILED.completedAt })).toBe(false);
    });

    it('does not count failed, stopped, errored or display-only replies', () => {
        expect(isCompactionFailureSuperseded(FAILED, [user(after), reply(after)], { status: 'failed', endTime: after })).toBe(false);
        expect(isCompactionFailureSuperseded(FAILED, [user(after), reply(after, { interrupted: true })], { status: 'cancelled', endTime: after })).toBe(false);
        expect(isCompactionFailureSuperseded(FAILED, [reply(after, { isError: true })], null)).toBe(false);
        expect(isCompactionFailureSuperseded(FAILED, [reply(after, { displayOnly: true })], null)).toBe(false);
    });

    it('falls back to startedAt and never hides on missing or invalid timestamps', () => {
        const noCompletedAt = { ...FAILED, completedAt: undefined };
        expect(isCompactionFailureSuperseded(noCompletedAt, [reply(after)], null)).toBe(true);
        const noTimes = { state: 'failed', error: 'x' };
        expect(isCompactionFailureSuperseded(noTimes, [reply(after)], { status: 'completed', endTime: after })).toBe(false);
        expect(isCompactionFailureSuperseded({ ...FAILED, completedAt: 'garbage', startedAt: 'nope' }, [reply(after)], null)).toBe(false);
        expect(isCompactionFailureSuperseded(FAILED, [reply('not a date')], { status: 'completed', endTime: 'bad' })).toBe(false);
    });
});
