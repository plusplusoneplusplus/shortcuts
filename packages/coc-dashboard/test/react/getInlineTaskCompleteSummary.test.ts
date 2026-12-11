/**
 * Tests for getInlineTaskCompleteSummary — decides when a task_complete call is
 * shown inline as reply text instead of a tool card.
 */
import { describe, it, expect } from 'vitest';
import { getInlineTaskCompleteSummary } from '../../src/react/features/chat/conversation/tool-calls/TaskCompleteBody';

describe('getInlineTaskCompleteSummary', () => {
    it('prefers the tool result over args.summary', () => {
        expect(getInlineTaskCompleteSummary({
            toolName: 'task_complete', status: 'completed', result: ' From result ', args: { summary: 'From args' },
        })).toBe('From result');
    });

    it('falls back to args.summary, including JSON-string args', () => {
        expect(getInlineTaskCompleteSummary({ toolName: 'task_complete', status: 'completed', args: { summary: 'A' } })).toBe('A');
        expect(getInlineTaskCompleteSummary({ toolName: 'task_complete', args: JSON.stringify({ summary: 'B' }) })).toBe('B');
        expect(getInlineTaskCompleteSummary({ name: 'task_complete', args: { summary: 'C' } })).toBe('C');
    });

    it('returns empty for unparseable args or a blank summary', () => {
        expect(getInlineTaskCompleteSummary({ toolName: 'task_complete', args: '{not json' })).toBe('');
        expect(getInlineTaskCompleteSummary({ toolName: 'task_complete', args: { summary: '   ' } })).toBe('');
        expect(getInlineTaskCompleteSummary({ toolName: 'task_complete' })).toBe('');
    });

    it('keeps the card while running, on failure, or on error', () => {
        for (const status of ['running', 'pending', 'failed', 'error', 'cancelled']) {
            expect(getInlineTaskCompleteSummary({ toolName: 'task_complete', status, args: { summary: 'X' } })).toBe('');
        }
        expect(getInlineTaskCompleteSummary({ toolName: 'task_complete', status: 'completed', error: 'boom', args: { summary: 'X' } })).toBe('');
    });

    it('ignores other tools', () => {
        expect(getInlineTaskCompleteSummary({ toolName: 'bash', status: 'completed', result: 'X' })).toBe('');
    });
});
