/**
 * Verifies tool-call tracking.
 */

import { describe, it, expect } from 'vitest';
import { SessionTelemetry } from '../../../src/agents/session-telemetry';

describe('SessionTelemetry — tool call tracking', () => {
    it('records tool start and creates a ToolCall entry', () => {
        const t = new SessionTelemetry();
        const { toolCall, event } = t.recordToolStart({
            toolCallId: 'tc1',
            toolName: 'view',
            arguments: { path: '/tmp/f' },
        });

        expect(toolCall.id).toBe('tc1');
        expect(toolCall.name).toBe('view');
        expect(toolCall.status).toBe('running');
        expect(event.type).toBe('tool-start');
        expect(event.toolCallId).toBe('tc1');
        expect(t.activeToolCalls.has('tc1')).toBe(true);
        expect(t.toolCallsMap.has('tc1')).toBe(true);
    });

    it('records tool complete with success', () => {
        const t = new SessionTelemetry();
        t.recordToolStart({ toolCallId: 'tc1', toolName: 'view', arguments: {} });
        const { event, tracked } = t.recordToolComplete({
            toolCallId: 'tc1',
            success: true,
            result: { content: 'file content' },
        });

        expect(event.type).toBe('tool-complete');
        expect(event.result).toBe('file content');
        expect(tracked?.toolName).toBe('view');
        expect(t.activeToolCalls.has('tc1')).toBe(false);
        expect(t.toolCallsMap.get('tc1')!.status).toBe('completed');
    });

    it('records tool complete with failure', () => {
        const t = new SessionTelemetry();
        t.recordToolStart({ toolCallId: 'tc2', toolName: 'bash', arguments: {} });
        const { event } = t.recordToolComplete({
            toolCallId: 'tc2',
            success: false,
            error: { message: 'permission denied' },
        });

        expect(event.type).toBe('tool-failed');
        expect(event.error).toBe('permission denied');
        expect(t.toolCallsMap.get('tc2')!.status).toBe('failed');
        expect(t.toolCallsMap.get('tc2')!.error).toBe('permission denied');
    });

    it('handles orphaned tool complete (no matching start)', () => {
        const t = new SessionTelemetry();
        const { event } = t.recordToolComplete({
            toolCallId: 'orphan',
            success: false,
            error: { message: 'timeout' },
        });

        expect(event.type).toBe('tool-failed');
        expect(t.toolCallsMap.get('orphan')!.error).toBe('Started outside observation window');
    });

    it('records tool progress and emits a tool-progress event', () => {
        const t = new SessionTelemetry();
        t.recordToolStart({ toolCallId: 'tc3', toolName: 'bash', parentToolCallId: 'parent-1', arguments: {} });
        const { event } = t.recordToolProgress('tc3', 'Running...');

        expect(t.toolCallsMap.get('tc3')!.progressMessage).toBe('Running...');
        expect(event).toEqual({
            type: 'tool-progress',
            toolCallId: 'tc3',
            toolName: 'bash',
            parentToolCallId: 'parent-1',
            progressMessage: 'Running...',
        });
    });

    it('keeps only the latest distinct progress message', () => {
        const t = new SessionTelemetry();
        t.recordToolStart({ toolCallId: 'tc3', toolName: 'read_batch', arguments: {} });

        expect(t.recordToolProgress('tc3', 'Reading 2 files…').event).toBeDefined();
        // A repeat of the message already shown is not a new update.
        expect(t.recordToolProgress('tc3', 'Reading 2 files…').event).toBeUndefined();
        expect(t.recordToolProgress('tc3', '  Reading 2 files…  ').event).toBeUndefined();
        expect(t.recordToolProgress('tc3', 'Reading 9 files…').event).toBeDefined();
        expect(t.toolCallsMap.get('tc3')!.progressMessage).toBe('Reading 9 files…');
    });

    it('ignores progress for unknown calls and blank messages', () => {
        const t = new SessionTelemetry();
        t.recordToolStart({ toolCallId: 'tc3', toolName: 'bash', arguments: {} });

        expect(t.recordToolProgress('nope', 'Working…').event).toBeUndefined();
        expect(t.toolCallsMap.has('nope')).toBe(false);
        expect(t.recordToolProgress('tc3', '   ').event).toBeUndefined();
        expect(t.recordToolProgress('tc3', undefined).event).toBeUndefined();
        expect(t.toolCallsMap.get('tc3')!.progressMessage).toBeUndefined();
    });

    it('clears progress on completion and ignores late progress', () => {
        const t = new SessionTelemetry();
        t.recordToolStart({ toolCallId: 'tc3', toolName: 'read_batch', arguments: {} });
        t.recordToolProgress('tc3', 'Reading 2 files…');
        t.recordToolComplete({ toolCallId: 'tc3', success: true, result: { content: 'ok' } });

        expect(t.toolCallsMap.get('tc3')!.progressMessage).toBeUndefined();
        expect(t.recordToolProgress('tc3', 'Reading 9 files…').event).toBeUndefined();
        expect(t.toolCallsMap.get('tc3')!.status).toBe('completed');
        expect(t.toolCallsMap.get('tc3')!.progressMessage).toBeUndefined();
    });

    it('clears progress on failure', () => {
        const t = new SessionTelemetry();
        t.recordToolStart({ toolCallId: 'tc3', toolName: 'read_batch', arguments: {} });
        t.recordToolProgress('tc3', 'Reading 2 files…');
        t.recordToolComplete({ toolCallId: 'tc3', success: false, error: { message: 'boom' } });

        expect(t.toolCallsMap.get('tc3')!.status).toBe('failed');
        expect(t.toolCallsMap.get('tc3')!.progressMessage).toBeUndefined();
    });

    it('tracks progress per tool call id', () => {
        const t = new SessionTelemetry();
        t.recordToolStart({ toolCallId: 'a', toolName: 'read_batch', arguments: {} });
        t.recordToolStart({ toolCallId: 'b', toolName: 'bash', arguments: {} });
        t.recordToolProgress('a', 'Reading 4 files…');
        t.recordToolProgress('b', 'Compiling…');

        expect(t.toolCallsMap.get('a')!.progressMessage).toBe('Reading 4 files…');
        expect(t.toolCallsMap.get('b')!.progressMessage).toBe('Compiling…');
    });

    it('uses shared toolCallsMap when provided', () => {
        const shared = new Map();
        const t = new SessionTelemetry(shared);
        t.recordToolStart({ toolCallId: 'tc4', toolName: 'read', arguments: {} });

        expect(shared.size).toBe(1);
        expect(t.toolCallsMap).toBe(shared);
    });

    it('generates unique ID for unknown toolCallId', () => {
        const t = new SessionTelemetry();
        const { toolCall } = t.recordToolStart({ arguments: {} });

        expect(toolCall.id).toMatch(/^tool-/);
        expect(toolCall.name).toBe('unknown');
    });

    it('getCapturedToolCalls returns undefined when empty', () => {
        const t = new SessionTelemetry();
        expect(t.getCapturedToolCalls()).toBeUndefined();
    });

    it('getCapturedToolCalls returns array when populated', () => {
        const t = new SessionTelemetry();
        t.recordToolStart({ toolCallId: 'tc5', toolName: 'view', arguments: {} });
        const calls = t.getCapturedToolCalls();
        expect(calls).toHaveLength(1);
        expect(calls![0].id).toBe('tc5');
    });

    it('getActiveToolDescriptions returns formatted strings', () => {
        const t = new SessionTelemetry();
        t.recordToolStart({ toolCallId: 'tc6', toolName: 'bash', arguments: {} });
        const descs = t.getActiveToolDescriptions();
        expect(descs).toHaveLength(1);
        expect(descs[0]).toContain('bash(tc6');
    });

    it('preserves parentToolCallId from complete event', () => {
        const t = new SessionTelemetry();
        t.recordToolStart({ toolCallId: 'child', toolName: 'view', parentToolCallId: 'parent-start', arguments: {} });
        const { event } = t.recordToolComplete({
            toolCallId: 'child',
            success: true,
            result: { content: 'ok' },
            parentToolCallId: 'parent-complete',
        });

        // Complete event parentToolCallId takes precedence
        expect(event.parentToolCallId).toBe('parent-complete');
        expect(t.toolCallsMap.get('child')!.parentToolCallId).toBe('parent-complete');
    });

    it('captures parentToolCallId that arrives only on the complete event', () => {
        const t = new SessionTelemetry();
        t.recordToolStart({ toolCallId: 'child', toolName: 'view', arguments: { path: 'file.ts' } });
        t.recordToolComplete({
            toolCallId: 'child',
            success: true,
            result: { content: 'ok' },
            parentToolCallId: 'task-parent',
        });

        const captured = t.getCapturedToolCalls();
        expect(captured).toHaveLength(1);
        expect(captured![0]).toMatchObject({
            id: 'child',
            parentToolCallId: 'task-parent',
            status: 'completed',
        });
    });
});
