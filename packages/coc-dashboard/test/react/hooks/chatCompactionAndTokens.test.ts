import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { useChatCompaction } from '../../../src/react/features/chat/hooks/useChatCompaction';
import { useSessionTokens } from '../../../src/react/features/chat/hooks/useSessionTokens';

const withCompaction = (compaction: unknown) => ({ metadata: { compaction } });

describe('useChatCompaction', () => {
    beforeEach(() => window.localStorage.clear());

    it('shows this tab\'s own compaction until it settles, and drops it on another chat', () => {
        const { result, rerender } = renderHook(
            ({ taskId }) => useChatCompaction({ taskId, processId: `queue_${taskId}`, metadataProcess: null, turns: [] }),
            { initialProps: { taskId: 'a' } },
        );
        act(() => result.current.handleCompactingChange(true, 'keep the plan'));
        expect(result.current.isCompacting).toBe(true);
        expect(result.current.compactInstructions).toBe('keep the plan');
        rerender({ taskId: 'b' });
        expect(result.current.isCompacting).toBe(false);
        expect(result.current.compactInstructions).toBeUndefined();
    });

    it('remembers a dismissed failure, but shows the next one', () => {
        const props = (id: string) => ({
            taskId: 'a', processId: 'queue_a', turns: [], metadataProcess: withCompaction({ state: 'failed', error: 'boom', taskId: id }),
        });
        const first = renderHook(() => useChatCompaction(props('one')));
        expect(first.result.current.compactionError).toBe('boom');
        act(() => first.result.current.dismissCompactionError());
        expect(first.result.current.compactionError).toBeUndefined();
        expect(renderHook(() => useChatCompaction(props('one'))).result.current.compactionError).toBeUndefined();
        expect(renderHook(() => useChatCompaction(props('two'))).result.current.compactionError).toBe('boom');
    });
});

describe('useSessionTokens', () => {
    const models = [{ id: 'm', tokenLimit: 100 }] as Parameters<typeof useSessionTokens>[1];

    it('takes the limit from the model catalog only until the chat reports one', () => {
        const { result } = renderHook(() => useSessionTokens('m', models));
        expect(result.current.values.sessionTokenLimit).toBe(100);
        act(() => result.current.seedSessionTokensFromProcess({ tokenLimit: 200, currentTokens: 5 }));
        act(() => result.current.seedSessionTokensFromProcess({ currentTokens: 7 }));
        expect(result.current.values).toMatchObject({ sessionTokenLimit: 200, sessionCurrentTokens: 7 });
    });
});
