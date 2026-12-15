import { describe, expect, it } from 'vitest';
import {
    CompactionPhase, CompactionSource, commandCompactionPart, isCompactionResultTurn, parseCompactionCounts, providerCompactionPart,
} from '../src';

describe('compaction parts', () => {
    it('recognizes only display-only /compact result turns', () => {
        expect(isCompactionResultTurn({ role: 'assistant', displayOnly: true, content: 'Context compacted — removed 3 messages, freed ~1200 tokens' })).toBe(true);
        expect(isCompactionResultTurn({ role: 'assistant', content: 'Context compacted — removed 3 messages' })).toBe(false);
        expect(isCompactionResultTurn({ role: 'assistant', displayOnly: true, content: 'Something else' })).toBe(false);
        expect(isCompactionResultTurn({ role: 'user', displayOnly: true, content: 'Context compacted' })).toBe(false);
    });

    it('reads the counts from the result text', () => {
        expect(parseCompactionCounts('Context compacted — removed 1 message, freed ~12,345 tokens')).toEqual({ messagesRemoved: 1, tokensRemoved: 12345 });
        expect(parseCompactionCounts('Context compacted')).toEqual({ messagesRemoved: undefined, tokensRemoved: undefined });
    });

    it('turns a /compact result turn into a COMMAND part with its summary', () => {
        const part = commandCompactionPart({ turnIndex: 7, content: 'Context compacted — removed 4 messages, freed ~900 tokens', compactionSummary: 'We did X.', timestamp: '2026-12-15T00:00:00.000Z' });
        expect(part.kind.case).toBe('compaction');
        const c = part.kind.value as Extract<typeof part.kind, { case: 'compaction' }>['value'];
        expect(c).toMatchObject({ id: 't7', phase: CompactionPhase.DONE, source: CompactionSource.COMMAND, messagesRemoved: 4n, tokensRemoved: 900n, summary: 'We did X.' });
        expect(c.at?.seconds).toBe(BigInt(Date.parse('2026-12-15T00:00:00.000Z') / 1000));
    });

    it('turns a provider compaction event into a PROVIDER part keyed by its id', () => {
        const started = providerCompactionPart({ id: 'c1', phase: 'started', trigger: 'threshold', tokensBefore: 180000 });
        expect(started.id).toBe('compaction-c1');
        expect(started.kind.value).toMatchObject({ phase: CompactionPhase.STARTED, source: CompactionSource.PROVIDER, trigger: 'threshold', tokensBefore: 180000n });
        const failed = providerCompactionPart({ id: 'c1', phase: 'failed', trigger: 'overflow', error: 'boom' });
        expect(failed.kind.value).toMatchObject({ phase: CompactionPhase.FAILED, error: 'boom' });
        expect((failed.kind.value as { tokensAfter?: bigint }).tokensAfter).toBeUndefined();
    });
});
