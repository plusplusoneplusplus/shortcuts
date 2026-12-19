// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, renderHook, screen, fireEvent } from '@testing-library/react';
import { hasOpenToolCall, listStalledMinutes, stalledMinutes, STREAM_STALL_MS, useStreamStall } from '../../../../src/react/features/chat/streamStall';
import { ListStallHint, StreamStallNote } from '../../../../src/react/features/chat/StreamStallNote';
import type { ClientConversationTurn } from '../../../../src/react/types/dashboard';

const MIN = 60_000;
const turn = (content: string, timeline: any[] = []): ClientConversationTurn[] =>
    [{ role: 'user', content: 'go', timeline: [] }, { role: 'assistant', content, streaming: true, timeline }];
const toolStart = { type: 'tool-start', timestamp: 't', toolCall: { id: 'a', toolName: 'bash', args: {}, status: 'running' } };
const toolDone = { type: 'tool-complete', timestamp: 't', toolCall: { id: 'a', toolName: 'bash', args: {}, status: 'completed' } };

describe('stall rule', () => {
    it('is stalled only after 3 idle minutes with no open tool call', () => {
        expect(stalledMinutes(2 * MIN, 0, false)).toBeNull();
        expect(stalledMinutes(STREAM_STALL_MS, 0, false)).toBe(3);
        expect(stalledMinutes(10 * MIN, 0, true)).toBeNull();
    });

    it('sees an open tool call until it finishes', () => {
        expect(hasOpenToolCall(turn('', [toolStart]))).toBe(true);
        expect(hasOpenToolCall(turn('', [toolStart, toolDone]))).toBe(false);
    });

    it('applies to list rows of running chats only', () => {
        const old = new Date(Date.now() - 5 * MIN).toISOString();
        expect(listStalledMinutes('running', old, Date.now())).toBe(5);
        expect(listStalledMinutes('completed', old, Date.now())).toBeNull();
        expect(listStalledMinutes('running', undefined, Date.now())).toBeNull();
    });
});

describe('useStreamStall', () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    it('flags 3 min idle, and clears on new output', () => {
        const { result, rerender } = renderHook(({ turns }) => useStreamStall(turns, true), { initialProps: { turns: turn('a') } });
        expect(result.current).toBeNull();
        act(() => { vi.advanceTimersByTime(4 * MIN); });
        expect(result.current).toBe(4);
        rerender({ turns: turn('ab') });
        expect(result.current).toBeNull();
    });

    it('does not flag while a tool call is open', () => {
        const { result } = renderHook(() => useStreamStall(turn('', [toolStart]), true));
        act(() => { vi.advanceTimersByTime(10 * MIN); });
        expect(result.current).toBeNull();
    });
});

describe('stall note', () => {
    it('shows the idle time and a Stop button', () => {
        const onStop = vi.fn();
        render(<StreamStallNote minutes={4} onStop={onStop} />);
        expect(screen.getByTestId('stream-stall-note').textContent).toContain('No new output for 4 min');
        fireEvent.click(screen.getByTestId('stream-stall-stop'));
        expect(onStop).toHaveBeenCalled();
    });

    it('shows a row hint for a stalled running chat and nothing otherwise', () => {
        const old = new Date(Date.now() - 5 * MIN).toISOString();
        const { rerender } = render(<ListStallHint status="running" lastOutputAt={old} />);
        expect(screen.getByTestId('thread-stall-hint').textContent).toContain('No output for 5 min');
        rerender(<ListStallHint status="running" lastOutputAt={new Date().toISOString()} />);
        expect(screen.queryByTestId('thread-stall-hint')).toBeNull();
    });
});
