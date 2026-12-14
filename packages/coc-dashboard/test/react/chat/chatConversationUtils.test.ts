import { describe, it, expect } from 'vitest';
import { getConversationTurns, getRetryProvider, isStopSettling } from '../../../src/react/features/chat/conversation/chatConversationUtils';

describe('getConversationTurns', () => {
    it('keeps an empty paged response empty rather than synthesizing the full prompt or task', () => {
        expect(getConversationTurns({
            history: { oldestTurnIndex: null, hasMore: false, totalTurns: 0, historyRevision: 0 },
            process: { conversationTurns: [], fullPrompt: 'must not hydrate', result: 'must not hydrate' },
        }, { payload: { prompt: 'must not hydrate' } })).toEqual([]);
        expect(getConversationTurns({ turns: [], historyRevision: 0 }, { payload: { prompt: 'must not hydrate' } })).toEqual([]);
    });
    it('ends streaming turns once the run is stopped or finished', () => {
        const turns = [
            { role: 'user', content: 'go', timeline: [] },
            { role: 'assistant', content: 'partial', streaming: true, timeline: [] },
        ];
        for (const status of ['cancelled', 'cancelling', 'completed', 'failed']) {
            const result = getConversationTurns({ process: { status, conversationTurns: turns } });
            expect(result[1]).toMatchObject({ content: 'partial', streaming: false });
        }
        expect(getConversationTurns({ process: { status: 'running', conversationTurns: turns } })[1].streaming).toBe(true);
    });

    describe('process.conversationTurns (highest priority)', () => {
        it('returns conversationTurns when present on process', () => {
            const turns = [{ role: 'user', content: 'hello', timeline: [] }];
            const result = getConversationTurns({ process: { conversationTurns: turns } });
            expect(result).toEqual(turns);
        });

        describe('getRetryProvider', () => {
            it('uses the latest recorded user-turn provider', () => {
                expect(getRetryProvider([
                    { role: 'user', content: 'first', provider: 'copilot', timeline: [] },
                    { role: 'assistant', content: 'reply', provider: 'copilot', timeline: [] },
                    { role: 'user', content: 'failed', provider: 'codex', timeline: [] },
                    { role: 'assistant', content: 'error', provider: 'codex', isError: true, timeline: [] },
                ])).toBe('codex');
            });

            it('lets an explicitly confirmed retry switch override the recorded provider', () => {
                expect(getRetryProvider([
                    { role: 'user', content: 'failed', provider: 'codex', timeline: [] },
                ], 'claude')).toBe('claude');
            });

            it('leaves old unattributed retries on the active-provider fallback path', () => {
                expect(getRetryProvider([
                    { role: 'user', content: 'older', provider: 'copilot', timeline: [] },
                    { role: 'assistant', content: 'older reply', provider: 'copilot', timeline: [] },
                    { role: 'user', content: 'legacy', timeline: [] },
                    { role: 'assistant', content: 'error', isError: true, timeline: [] },
                ])).toBeUndefined();
            });
        });

        it('ignores empty conversationTurns array', () => {
            const result = getConversationTurns({ process: { conversationTurns: [] } });
            expect(result).toEqual([]);
        });

        it('ignores non-array conversationTurns', () => {
            const result = getConversationTurns({ process: { conversationTurns: 'invalid' } });
            expect(result).toEqual([]);
        });
    });

    describe('data.conversation fallback', () => {
        it('returns data.conversation when process has no conversationTurns', () => {
            const conv = [{ role: 'assistant', content: 'hi', timeline: [] }];
            const result = getConversationTurns({ conversation: conv });
            expect(result).toEqual(conv);
        });

        it('ignores empty conversation array', () => {
            const result = getConversationTurns({ conversation: [] });
            expect(result).toEqual([]);
        });
    });

    describe('data.turns fallback', () => {
        it('returns data.turns when conversation is absent', () => {
            const turns = [{ role: 'user', content: 'test', timeline: [] }];
            const result = getConversationTurns({ turns });
            expect(result).toEqual(turns);
        });

        it('ignores empty turns array', () => {
            const result = getConversationTurns({ turns: [] });
            expect(result).toEqual([]);
        });
    });

    describe('synthetic turns from process fields', () => {
        it('creates user turn from fullPrompt', () => {
            const result = getConversationTurns({
                process: { fullPrompt: 'my prompt', startTime: '2024-01-01T00:00:00Z' },
            });
            expect(result).toHaveLength(1);
            expect(result[0].role).toBe('user');
            expect(result[0].content).toBe('my prompt');
            expect(result[0].timestamp).toBe('2024-01-01T00:00:00Z');
        });

        it('creates user turn from promptPreview when fullPrompt is absent', () => {
            const result = getConversationTurns({
                process: { promptPreview: 'preview' },
            });
            expect(result).toHaveLength(1);
            expect(result[0].content).toBe('preview');
        });

        it('creates assistant turn from result', () => {
            const result = getConversationTurns({
                process: { result: 'answer', endTime: '2024-01-01T01:00:00Z' },
            });
            expect(result).toHaveLength(1);
            expect(result[0].role).toBe('assistant');
            expect(result[0].content).toBe('answer');
        });

        it('creates both user and assistant turns', () => {
            const result = getConversationTurns({
                process: { fullPrompt: 'q', result: 'a' },
            });
            expect(result).toHaveLength(2);
            expect(result[0].role).toBe('user');
            expect(result[1].role).toBe('assistant');
        });

        it('returns empty array when process has no prompt or result', () => {
            const result = getConversationTurns({ process: {} });
            expect(result).toEqual([]);
        });
    });

    describe('task payload fallback', () => {
        it('creates user turn from task.payload.prompt', () => {
            const result = getConversationTurns({}, { payload: { prompt: 'task prompt' } });
            expect(result).toHaveLength(1);
            expect(result[0].role).toBe('user');
            expect(result[0].content).toBe('task prompt');
        });

        it('returns empty array when task has no payload prompt', () => {
            const result = getConversationTurns({}, { payload: {} });
            expect(result).toEqual([]);
        });

        it('returns empty array when task is undefined', () => {
            const result = getConversationTurns({});
            expect(result).toEqual([]);
        });
    });

    describe('turnIndex on synthetic/fallback turns', () => {
        it('assigns turnIndex 0 to synthetic user turn from fullPrompt', () => {
            const result = getConversationTurns({ process: { fullPrompt: 'q' } });
            expect(result[0].turnIndex).toBe(0);
        });

        it('assigns turnIndex 1 to synthetic assistant turn when user turn exists', () => {
            const result = getConversationTurns({ process: { fullPrompt: 'q', result: 'a' } });
            expect(result[0].turnIndex).toBe(0);
            expect(result[1].turnIndex).toBe(1);
        });

        it('assigns turnIndex 0 to synthetic assistant turn when no user content', () => {
            const result = getConversationTurns({ process: { result: 'a' } });
            expect(result[0].turnIndex).toBe(0);
        });

        it('assigns turnIndex 0 to task payload fallback turn', () => {
            const result = getConversationTurns({}, { payload: { prompt: 'task' } });
            expect(result[0].turnIndex).toBe(0);
        });

        it('all synthetic turns have turnIndex defined', () => {
            const result = getConversationTurns({ process: { fullPrompt: 'q', result: 'a' } });
            for (const turn of result) {
                expect(turn.turnIndex).toBeDefined();
                expect(typeof turn.turnIndex).toBe('number');
            }
        });
    });

    describe('null/undefined data', () => {
        it('returns empty array for null data', () => {
            expect(getConversationTurns(null)).toEqual([]);
        });

        it('returns empty array for undefined data', () => {
            expect(getConversationTurns(undefined)).toEqual([]);
        });
    });

    describe('priority order', () => {
        it('prefers conversationTurns over conversation', () => {
            const ct = [{ role: 'user', content: 'ct', timeline: [] }];
            const conv = [{ role: 'user', content: 'conv', timeline: [] }];
            const result = getConversationTurns({
                process: { conversationTurns: ct },
                conversation: conv,
            });
            expect(result[0].content).toBe('ct');
        });

        it('prefers conversation over turns', () => {
            const conv = [{ role: 'user', content: 'conv', timeline: [] }];
            const turns = [{ role: 'user', content: 'turns', timeline: [] }];
            const result = getConversationTurns({ conversation: conv, turns });
            expect(result[0].content).toBe('conv');
        });

        it('prefers process synthetic over task payload', () => {
            const result = getConversationTurns(
                { process: { fullPrompt: 'from process' } },
                { payload: { prompt: 'from task' } },
            );
            expect(result[0].content).toBe('from process');
        });
    });
});

describe('isStopSettling', () => {
    const now = Date.parse('2026-12-14T07:11:15Z');
    const justStopped = '2026-12-14T07:11:12Z';
    const user = { role: 'user' as const, content: 'Hi', turnIndex: 0, timeline: [] };
    const empty = { role: 'assistant' as const, content: '', turnIndex: 1, timeline: [] };
    const stopped = { ...empty, interrupted: true, interruptionReason: 'Stopped by user' };

    it('is true while the run is cancelling', () => {
        expect(isStopSettling('cancelling', [user, stopped], undefined, now)).toBe(true);
    });
    it('is true right after a Stop whose reply is not saved yet', () => {
        expect(isStopSettling('cancelled', [user], justStopped, now)).toBe(true);
        expect(isStopSettling('cancelled', [user, empty], justStopped, now)).toBe(true);
        expect(isStopSettling('cancelled', [user], undefined, now)).toBe(true);
    });
    it('is false once the stopped reply is saved', () => {
        expect(isStopSettling('cancelled', [user, stopped], justStopped, now)).toBe(false);
        expect(isStopSettling('cancelled', [user, { ...empty, content: 'partial' }], justStopped, now)).toBe(false);
    });
    it('is false for chats stopped long ago or not stopped', () => {
        expect(isStopSettling('cancelled', [user], '2026-12-14T07:00:00Z', now)).toBe(false);
        expect(isStopSettling('completed', [user], justStopped, now)).toBe(false);
        expect(isStopSettling('running', [user], undefined, now)).toBe(false);
    });
});
