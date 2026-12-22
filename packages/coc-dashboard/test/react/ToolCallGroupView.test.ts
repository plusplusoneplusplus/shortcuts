/**
 * Tests for ToolCallGroupView pure helper functions.
 */
import { describe, it, expect } from 'vitest';
import {
    groupStartLabel,
    groupDuration,
} from '../../src/react/features/chat/conversation/tool-calls/ToolCallGroupView';
import type { RenderToolCall } from '../../src/react/features/chat/conversation/tool-calls/ToolCallGroupView';

// ─── helpers ─────────────────────────────────────────────────────────────────

function tc(overrides: Partial<RenderToolCall> & Pick<RenderToolCall, 'id' | 'toolName'>): RenderToolCall {
    return { status: 'completed', ...overrides };
}

// ─── groupStartLabel ──────────────────────────────────────────────────────────

function expectedLocalLabel(iso: string): string {
    const d = new Date(iso);
    const MM = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    let hh = d.getHours();
    const ampm = hh >= 12 ? 'PM' : 'AM';
    hh = hh % 12 || 12;
    const mm = String(d.getMinutes()).padStart(2, '0');
    return `${MM}/${dd} ${hh}:${mm} ${ampm}`;
}

describe('groupStartLabel', () => {
    it('returns empty string when no toolCalls have startTime', () => {
        expect(groupStartLabel([tc({ id: 'a', toolName: 'view' })])).toBe('');
    });

    it('formats first startTime as MM/DD h:mm AM/PM in local time', () => {
        const iso = '2025-06-15T08:30:45Z';
        const result = groupStartLabel([
            tc({ id: 'a', toolName: 'view', startTime: iso }),
        ]);
        expect(result).toBe(expectedLocalLabel(iso));
    });

    it('uses the first tool call that has startTime', () => {
        const iso1 = '2025-01-02T10:00:00Z';
        const result = groupStartLabel([
            tc({ id: 'a', toolName: 'view', startTime: iso1 }),
            tc({ id: 'b', toolName: 'glob', startTime: '2025-01-01T09:00:00Z' }),
        ]);
        // groupStartLabel uses `find`, so it picks the first entry with startTime
        expect(result).toBe(expectedLocalLabel(iso1));
    });

    it('returns empty string for invalid date strings', () => {
        expect(groupStartLabel([tc({ id: 'a', toolName: 'view', startTime: 'not-a-date' })])).toBe('');
    });
});

// ─── groupDuration ────────────────────────────────────────────────────────────

describe('groupDuration', () => {
    it('returns empty string when no timing data', () => {
        expect(groupDuration([tc({ id: 'a', toolName: 'view' })])).toBe('');
    });

    it('returns ms string for sub-second durations', () => {
        const result = groupDuration([
            tc({ id: 'a', toolName: 'view', startTime: '2025-01-01T00:00:00.000Z', endTime: '2025-01-01T00:00:00.500Z' }),
        ]);
        expect(result).toBe('500ms');
    });

    it('returns Xs string for multi-second durations', () => {
        const result = groupDuration([
            tc({ id: 'a', toolName: 'view', startTime: '2025-01-01T00:00:00Z', endTime: '2025-01-01T00:00:03Z' }),
        ]);
        expect(result).toBe('3.0s');
    });

    it('spans from first start to last end across multiple calls', () => {
        const result = groupDuration([
            tc({ id: 'a', toolName: 'view', startTime: '2025-01-01T00:00:00Z', endTime: '2025-01-01T00:00:01Z' }),
            tc({ id: 'b', toolName: 'glob', startTime: '2025-01-01T00:00:01Z', endTime: '2025-01-01T00:00:03Z' }),
        ]);
        expect(result).toBe('3.0s');
    });
});
