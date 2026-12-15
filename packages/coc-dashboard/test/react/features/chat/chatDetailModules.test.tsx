/**
 * Modules split out of ChatDetail: follow-up availability, plan detection,
 * agent navigation and per-turn pin/archive.
 *
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { act, renderHook, waitFor } from '@testing-library/react';
import {
    deriveFollowUpAvailability,
    queuedFollowUpsFromProcess,
} from '../../../../src/react/features/chat/chat-follow-up-availability';
import { useDetectedPlanArtifacts } from '../../../../src/react/features/chat/hooks/useDetectedPlanArtifacts';
import { useAgentNavigation } from '../../../../src/react/features/chat/hooks/useAgentNavigation';
import { useTurnPinArchive } from '../../../../src/react/features/chat/hooks/useTurnPinArchive';

const base = { loading: false, sessionExpired: false, stoppedChatResumeUnavailableError: null };

describe('deriveFollowUpAvailability', () => {
    it('allows a follow-up on a completed chat with a session', () => {
        const r = deriveFollowUpAvailability({ ...base, effectiveStatus: 'completed', processDetails: { sdkSessionId: 's1' }, task: null });
        expect(r).toMatchObject({ isTerminal: true, inputDisabled: false, noSessionForFollowUp: false, nonRetryableFollowUpError: null, resumeSessionId: 's1' });
    });

    it('flags a completed chat with no session', () => {
        const r = deriveFollowUpAvailability({ ...base, effectiveStatus: 'completed', processDetails: {}, task: null });
        expect(r.noSessionForFollowUp).toBe(true);
    });

    it('treats a canonical fork as resumable', () => {
        const r = deriveFollowUpAvailability({ ...base, effectiveStatus: 'failed', processDetails: { metadata: { forkSourceId: 'p0' } }, task: null });
        expect(r.isCanonicalFork).toBe(true);
        expect(r.noSessionForFollowUp).toBe(false);
    });

    it('blocks a cancelled chat with no saved SDK session', () => {
        const r = deriveFollowUpAvailability({ ...base, effectiveStatus: 'cancelled', processDetails: {}, task: null });
        expect(r.nonRetryableFollowUpError).toMatch(/no SDK session was saved/);
        expect(r.inputDisabled).toBe(true);
        expect(r.noSessionForFollowUp).toBe(false);
    });

    it('surfaces a stopped-chat resume message ahead of the session check', () => {
        const r = deriveFollowUpAvailability({ ...base, effectiveStatus: 'cancelled', processDetails: { sdkSessionId: 's' }, task: null, stoppedChatResumeUnavailableError: 'Resume failed' });
        expect(r.nonRetryableFollowUpError).toBe('Resume failed');
        expect(r.inputDisabled).toBe(true);
    });

    it('disables input while pending, cancelling or loading', () => {
        expect(deriveFollowUpAvailability({ ...base, effectiveStatus: 'queued', processDetails: null, task: null }).inputDisabled).toBe(true);
        expect(deriveFollowUpAvailability({ ...base, effectiveStatus: 'cancelling', processDetails: null, task: null }).inputDisabled).toBe(true);
        expect(deriveFollowUpAvailability({ ...base, loading: true, effectiveStatus: 'running', processDetails: null, task: null }).inputDisabled).toBe(true);
        expect(deriveFollowUpAvailability({ ...base, effectiveStatus: 'running', processDetails: null, task: null }).inputDisabled).toBe(false);
    });

    it('says the chat is loading while it loads, not that the session expired', () => {
        const r = deriveFollowUpAvailability({ ...base, loading: true, effectiveStatus: 'completed', processDetails: null, task: null });
        expect(r.inputDisabled).toBe(true);
        expect(r.disabledPlaceholder).toBe('Loading conversation...');
    });

    it('says the session expired only when it did', () => {
        const expired = deriveFollowUpAvailability({ ...base, sessionExpired: true, effectiveStatus: 'completed', processDetails: { sdkSessionId: 's1' }, task: null });
        expect(expired).toMatchObject({ inputDisabled: true, disabledPlaceholder: 'Session expired.' });
        const loaded = deriveFollowUpAvailability({ ...base, effectiveStatus: 'completed', processDetails: { sdkSessionId: 's1' }, task: null });
        expect(loaded).toMatchObject({ inputDisabled: false, disabledPlaceholder: null });
    });
});

describe('queuedFollowUpsFromProcess', () => {
    it('maps pending messages and tolerates missing or malformed lists', () => {
        expect(queuedFollowUpsFromProcess({ pendingMessages: [{ id: 'm1', content: 'hi', extra: 1 }] }))
            .toEqual([{ id: 'm1', content: 'hi', status: 'queued' }]);
        expect(queuedFollowUpsFromProcess(null)).toEqual([]);
        expect(queuedFollowUpsFromProcess({ pendingMessages: 'nope' })).toEqual([]);
    });
});

function writeTurn(turnIndex: number, filePath: string, extra: Record<string, unknown> = {}) {
    return { role: 'assistant', content: '', turnIndex, timeline: [], ...extra, _files: filePath } as any;
}

describe('useDetectedPlanArtifacts', () => {
    const files = (...paths: string[]) => paths.map(filePath => ({ filePath }));

    it('prefers the first detected .plan.md and keeps all plans switchable', () => {
        const { result } = renderHook(() => useDetectedPlanArtifacts({
            createdFiles: files('a.ts', 'one.plan.md', 'two.plan.md', 'docs/goal.md'),
            turns: [], planPath: '', explicitPlanPath: undefined, persistedPlanCanvasId: undefined,
        }));
        expect(result.current.detectedPlanFile).toBe('one.plan.md');
        expect(result.current.effectivePlanPath).toBe('one.plan.md');
        expect(result.current.switchablePlanFiles).toEqual(['one.plan.md', 'two.plan.md']);
        expect(result.current.detectedGoalFile).toBe('docs/goal.md');
        expect(result.current.effectivePlanCanvasId).toBeUndefined();
    });

    it('uses a persisted plan canvas only when no file plan exists', () => {
        const { result, rerender } = renderHook((props: { createdFiles: { filePath: string }[] }) => useDetectedPlanArtifacts({
            createdFiles: props.createdFiles, turns: [writeTurn(0, 'x')], planPath: '', explicitPlanPath: undefined, persistedPlanCanvasId: 'canvas-1',
        }), { initialProps: { createdFiles: [] } });
        expect(result.current.effectivePlanCanvasId).toBe('canvas-1');
        rerender({ createdFiles: files('p.plan.md') });
        expect(result.current.effectivePlanCanvasId).toBeUndefined();
    });

    it('matches *.goal.md and Windows paths', () => {
        const { result } = renderHook(() => useDetectedPlanArtifacts({
            createdFiles: files('C:\\repo\\GOAL.md'), turns: [], planPath: 'given.plan.md', explicitPlanPath: 'given.plan.md', persistedPlanCanvasId: 42,
        }));
        expect(result.current.detectedGoalFile).toBe('C:\\repo\\GOAL.md');
        expect(result.current.effectivePlanPath).toBe('given.plan.md');
    });
});

describe('useAgentNavigation', () => {
    afterEach(() => { window.history.replaceState(null, '', '#'); });

    it('pins to the thread when the chat has no sub-agents', () => {
        window.history.replaceState(null, '', '#repos/ws/chats/p1?view=agents');
        const { result } = renderHook(() => useAgentNavigation({ turns: [], rootTitle: 'Chat', status: 'completed', taskId: 't1', hashViewSync: true }));
        expect(result.current.hasSubAgents).toBe(false);
        expect(result.current.effectiveNav).toEqual({ kind: 'thread' });
        expect(result.current.showAgentDetail).toBe(false);
        expect(result.current.agentRoot.name).toBe('Chat');
    });

    it('mirrors map navigation into the hash when syncing', async () => {
        window.history.replaceState(null, '', '#repos/ws/chats/p1');
        const { result } = renderHook(() => useAgentNavigation({ turns: [], rootTitle: 'Chat', status: 'running', taskId: 't1', hashViewSync: true }));
        act(() => result.current.handleOpenMap());
        await waitFor(() => expect(window.location.hash).toContain('view=agents'));
    });

    it('leaves the hash alone without hash sync', () => {
        window.history.replaceState(null, '', '#repos/ws/chats/p1');
        const { result } = renderHook(() => useAgentNavigation({ turns: [], rootTitle: undefined, status: undefined, taskId: 't1', hashViewSync: false }));
        act(() => result.current.handleOpenMap());
        expect(window.location.hash).toBe('#repos/ws/chats/p1');
    });
});

describe('useTurnPinArchive', () => {
    function setup(client: any) {
        const turnsRef = { current: [{ role: 'assistant', content: 'a', turnIndex: 1, timeline: [] }] as any[] };
        const historyRef = { current: { refreshPins: vi.fn() } };
        const setTurnsAndRef = vi.fn((next: any) => {
            turnsRef.current = typeof next === 'function' ? next(turnsRef.current) : next;
        });
        const hook = renderHook(() => useTurnPinArchive({ client, processId: 'p1', turnsRef, historyRef, setTurnsAndRef }));
        return { hook, turnsRef, historyRef };
    }

    it('pins optimistically, then applies the server result and refreshes pins', async () => {
        const pinnedAt = timestampFromDate(new Date('2026-01-01T00:00:00Z'));
        const client = { chatRpc: { updateMessage: vi.fn().mockResolvedValue({ message: { id: 't1', pinned: true, pinnedAt, archived: false } }) } };
        const { hook, turnsRef, historyRef } = setup(client);
        act(() => hook.result.current.handlePinTurn(1, true));
        expect(turnsRef.current[0].pinnedAt).toBeTruthy();
        await waitFor(() => expect(turnsRef.current[0].pinnedAt).toBe('2026-01-01T00:00:00.000Z'));
        expect(historyRef.current.refreshPins).toHaveBeenCalled();
        expect(client.chatRpc.updateMessage).toHaveBeenCalledWith({ message: { id: 't1', chatId: 'p1', pinned: true }, updateMask: { paths: ['pinned'] } });
    });

    it('rolls an archive back when the request fails', async () => {
        const client = { chatRpc: { updateMessage: vi.fn().mockRejectedValue(new Error('x')) } };
        const { hook, turnsRef } = setup(client);
        act(() => hook.result.current.handleArchiveTurn(1, true));
        expect(turnsRef.current[0].archived).toBe(true);
        await waitFor(() => expect(turnsRef.current[0].archived).toBeUndefined());
    });
});
