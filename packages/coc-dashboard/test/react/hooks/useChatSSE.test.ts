/**
 * Tests for useChatSSE — SSE EventSource lifecycle and streaming state updates.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useChatSSE } from '../../../src/react/features/chat/hooks/useChatSSE';
import type { UseChatSSEOptions } from '../../../src/react/features/chat/hooks/useChatSSE';
import type { ClientConversationTurn } from '../../../src/react/types/dashboard';
import { buildToolCallRenderModel } from '../../../src/react/features/chat/conversation/tool-calls/toolCallRenderModel';
import { projectSteeringSections } from '../../../src/react/features/chat/conversation/steeringSections';
import { clearBrowserControlActivities, getBrowserControlActivity, startBrowserControlActivity } from '../../../src/react/shared/file-path/browser-control-activity';

// ── Minimal EventSource mock ──────────────────────────────────────────

class MockEventSource {
    static instances: MockEventSource[] = [];
    url: string;
    listeners: Map<string, Set<(e: Event) => void>> = new Map();
    onerror: ((e: Event) => void) | null = null;
    onopen: ((e: Event) => void) | null = null;
    close = vi.fn();

    constructor(url: string) {
        this.url = url;
        MockEventSource.instances.push(this);
    }

    addEventListener(type: string, handler: (e: Event) => void) {
        if (!this.listeners.has(type)) this.listeners.set(type, new Set());
        this.listeners.get(type)!.add(handler);
    }

    removeEventListener(type: string, handler: (e: Event) => void) {
        this.listeners.get(type)?.delete(handler);
    }

    _emit(type: string, data: any) {
        const event = { data: JSON.stringify(data) } as MessageEvent;
        for (const h of this.listeners.get(type) ?? []) h(event);
    }

    _emitError() {
        if (this.onerror) this.onerror(new Event('error'));
    }

    _emitOpen() {
        if (this.onopen) this.onopen(new Event('open'));
    }

    static reset() {
        MockEventSource.instances = [];
    }

    static get last(): MockEventSource {
        return MockEventSource.instances[MockEventSource.instances.length - 1];
    }
}

vi.mock('../../../src/react/utils/config', () => ({
    getApiBase: () => '/api',
    isRalphEnabled: () => false,
}));

function makeOptions(overrides: Partial<UseChatSSEOptions> = {}): UseChatSSEOptions {
    return {
        taskId: 'task-1',
        task: { status: 'running' },
        processId: 'pid-1',
        setIsStreaming: vi.fn(),
        setTask: vi.fn(),
        setPendingQueue: vi.fn(),
        setSuggestions: vi.fn(),
        setSessionTokenLimit: vi.fn(),
        setSessionCurrentTokens: vi.fn(),
        setSessionSystemTokens: vi.fn(),
        setSessionToolTokens: vi.fn(),
        setSessionConversationTokens: vi.fn(),
        setBackgroundTasks: vi.fn(),
        setTurnsAndRef: vi.fn(),
        refreshConversation: vi.fn().mockResolvedValue(undefined),
        onSendComplete: vi.fn(),
        ...overrides,
    };
}

describe('useChatSSE', () => {
    it('replaces tool history on replayed snapshots and ignores tools from an abandoned view stream', () => {
        let turns: ClientConversationTurn[] = [];
        const setTurnsAndRef: UseChatSSEOptions['setTurnsAndRef'] = next => {
            turns = typeof next === 'function' ? next(turns) : next;
        };
        const options = makeOptions({ setTurnsAndRef });
        const { rerender } = renderHook(({ taskId }) => useChatSSE({ ...options, taskId }), {
            initialProps: { taskId: 'first' },
        });
        const old = MockEventSource.last;
        const snapshot = { turns: [{
            role: 'assistant', content: '', streaming: true, turnIndex: 1,
            timeline: [{ type: 'tool-start', timestamp: '2026-01-01T00:00:00Z',
                toolCall: { id: 'task-1', toolName: 'task', status: 'running' } }],
        }] };
        act(() => old._emit('conversation-snapshot', snapshot));
        act(() => old._emit('conversation-snapshot', snapshot));
        expect(turns).toHaveLength(1);
        expect(turns[0].timeline).toHaveLength(1);
        rerender({ taskId: 'second' });
        act(() => MockEventSource.last._emit('conversation-snapshot', { turns: [] }));
        act(() => {
            old._emit('tool-start', { toolCallId: 'task-1', toolName: 'task' });
            old._emit('tool-complete', { toolCallId: 'task-1', result: 'late' });
        });
        expect(turns).toEqual([]);
    });

    it('keeps streaming on the refreshed canonical response when persistence moved its index after a steer', () => {
        let turns: ClientConversationTurn[] = [];
        renderHook(() => useChatSSE(makeOptions({
            setTurnsAndRef: next => { turns = typeof next === 'function' ? next(turns) : next; },
        })));
        act(() => MockEventSource.last._emit('provider-session', {
            activeProviderSession: { provider: 'copilot', segmentId: 'current', firstTurnIndex: 0 },
            turnIndex: 1,
        }));
        turns = [{
            role: 'user', content: 'Change', turnIndex: 2, optimisticId: 'steer-1', steered: true,
            timeline: [{
                type: 'steering', steeringId: 'steer-1', contentOffset: 9, timelineIndex: 1,
                eventOffset: 0, timestamp: '2026-01-01T00:00:01Z',
            }],
        }, {
            role: 'assistant', content: 'Before.\n\nAfter.', turnIndex: 3, provider: 'copilot', streaming: true,
            timeline: [
                { type: 'content', content: 'Before.\n\n', timestamp: '2026-01-01T00:00:00Z' },
                { type: 'content', content: 'After.', timestamp: '2026-01-01T00:00:01Z' },
            ],
        }];
        act(() => MockEventSource.last._emit('chunk', { content: ' More.' }));
        expect(turns.filter(turn => turn.role === 'assistant')).toHaveLength(1);
        expect(turns[1]).toMatchObject({ turnIndex: 3, content: 'Before.\n\nAfter. More.' });
        expect(projectSteeringSections(turns).map(section => section.turn.content))
            .toEqual(['Before.\n\n', 'Change', 'After. More.']);
    });

    it('renders raced output below an accepted steer while retaining the canonical assistant', () => {
        let turns: ClientConversationTurn[] = [{
            role: 'assistant', content: 'Before.\n\n', turnIndex: 1, provider: 'copilot', streaming: true,
            timeline: [{ type: 'content', content: 'Before.\n\n', timestamp: '2026-01-01T00:00:00Z' }],
        }, { role: 'user', content: 'Change direction', turnIndex: 2, optimisticId: 'steer-1', timeline: [] }];
        renderHook(() => useChatSSE(makeOptions({
            setTurnsAndRef: next => { turns = typeof next === 'function' ? next(turns) : next; },
        })));
        act(() => MockEventSource.last._emit('provider-session', {
            activeProviderSession: { provider: 'copilot', segmentId: 'current', firstTurnIndex: 0 },
            turnIndex: 1,
        }));
        act(() => MockEventSource.last._emit('chunk', { content: 'After.' }));
        const acknowledgement = {
            turnIndex: 2, optimisticId: 'steer-1',
            boundary: { steeringId: 'steer-1', contentOffset: 9, timelineIndex: 1, timestamp: '2026-01-01T00:00:01Z' },
        };
        act(() => MockEventSource.last._emit('message-steering', acknowledgement));
        act(() => MockEventSource.last._emit('message-steering', acknowledgement));
        act(() => MockEventSource.last._emit('chunk', { content: ' More.' }));

        expect(turns.filter(turn => turn.role === 'assistant')).toHaveLength(1);
        expect(turns[0]).toMatchObject({ content: 'Before.\n\nAfter. More.', turnIndex: 1, provider: 'copilot' });
        expect(projectSteeringSections(turns).map(section => section.turn.content))
            .toEqual(['Before.\n\n', 'Change direction', 'After. More.']);
    });

    it('refreshes MCP callbacks when the hydrated chat owner changes', () => {
        const initial = vi.fn();
        const hydrated = vi.fn();
        const options = makeOptions();
        const { rerender } = renderHook(({ onMcpOAuthRequired }) => useChatSSE({ ...options, onMcpOAuthRequired }), {
            initialProps: { onMcpOAuthRequired: initial },
        });
        const abandoned = MockEventSource.last;
        rerender({ onMcpOAuthRequired: hydrated });
        const payload = { requestId: 'auth', serverName: 'Server', serverUrl: 'https://mcp.example' };
        act(() => {
            abandoned._emit('mcp-oauth-required', payload);
            MockEventSource.last._emit('mcp-oauth-required', payload);
        });
        expect(initial).not.toHaveBeenCalled();
        expect(hydrated).toHaveBeenCalledWith(payload);
    });

    it('ignores MCP auth events from an abandoned owner stream', () => {
        const onMcpOAuthRequired = vi.fn();
        const onMcpOAuthCompleted = vi.fn();
        const options = makeOptions({ onMcpOAuthRequired, onMcpOAuthCompleted });
        const { rerender } = renderHook(({ workspaceId }) => useChatSSE({ ...options, workspaceId }), {
            initialProps: { workspaceId: 'ws-a' },
        });
        const abandoned = MockEventSource.last;
        rerender({ workspaceId: 'ws-b' });
        const payload = { requestId: 'auth', serverName: 'Server', serverUrl: 'https://mcp.example' };
        act(() => {
            abandoned._emit('mcp-oauth-required', payload);
            abandoned._emit('mcp-oauth-completed', payload);
        });
        expect(onMcpOAuthRequired).not.toHaveBeenCalled();
        expect(onMcpOAuthCompleted).not.toHaveBeenCalled();
        act(() => {
            MockEventSource.last._emit('mcp-oauth-required', payload);
            MockEventSource.last._emit('mcp-oauth-completed', payload);
        });
        expect(onMcpOAuthRequired).toHaveBeenCalledWith(payload);
        expect(onMcpOAuthCompleted).toHaveBeenCalledWith(payload);
    });

    it.each(['kusto', 'markdown', undefined])('forwards canvas kind %s from the actual SSE payload', kind => {
        const onCanvasUpdated = vi.fn();
        renderHook(() => useChatSSE(makeOptions({ onCanvasUpdated })));
        const payload = { canvasId: 'query-result', canvasType: kind, title: 'Result', revision: 2, editor: 'ai' };
        act(() => MockEventSource.last._emit('canvas-updated', payload));
        expect(onCanvasUpdated).toHaveBeenCalledWith(payload);
    });

    it.each([true, false, 'true', undefined])('forwards only boolean true refresh-only intent (%s)', refreshOnly => {
        const onCanvasUpdated = vi.fn();
        renderHook(() => useChatSSE(makeOptions({ onCanvasUpdated })));
        const payload = { canvasId: 'installed-board', canvasType: 'copilot-extension', title: 'Board', revision: 2, editor: 'ai' };
        act(() => MockEventSource.last._emit('canvas-updated', { ...payload, refreshOnly }));
        expect(onCanvasUpdated).toHaveBeenCalledWith({ ...payload, ...(refreshOnly === true ? { refreshOnly: true } : {}) });
    });

    it('forwards pad-updated events to the latest handler without reopening the stream', () => {
        const first = vi.fn();
        const second = vi.fn();
        const options = makeOptions({ onPadUpdated: first });
        const { rerender } = renderHook(({ onPadUpdated }) => useChatSSE({ ...options, onPadUpdated }), { initialProps: { onPadUpdated: first } });
        const stream = MockEventSource.last;
        rerender({ onPadUpdated: second });
        expect(MockEventSource.last).toBe(stream);
        const payload = { rows: [{ id: 'r1', key: 'Region', value: 'westus', updatedAt: 't', updatedBy: 'ai' }], note: '', revision: 3, editor: 'ai', changedRowIds: ['r1'] };
        act(() => stream._emit('pad-updated', payload));
        expect(first).not.toHaveBeenCalled();
        expect(second).toHaveBeenCalledWith(payload);
    });

    it('drops malformed pad-updated payloads', () => {
        const onPadUpdated = vi.fn();
        renderHook(() => useChatSSE(makeOptions({ onPadUpdated })));
        act(() => MockEventSource.last._emit('pad-updated', { rows: 'nope', revision: 1 }));
        expect(onPadUpdated).not.toHaveBeenCalled();
    });

    it('ignores canvas events from an abandoned workspace stream', () => {
        const onCanvasUpdated = vi.fn();
        const options = makeOptions({ onCanvasUpdated });
        const { rerender } = renderHook(({ workspaceId }) => useChatSSE({ ...options, workspaceId }), { initialProps: { workspaceId: 'ws-a' } });
        const abandoned = MockEventSource.last;
        rerender({ workspaceId: 'ws-b' });
        const payload = { canvasId: 'query-result', canvasType: 'kusto', title: 'Result', revision: 2, editor: 'ai' };
        act(() => abandoned._emit('canvas-updated', payload));
        expect(onCanvasUpdated).not.toHaveBeenCalled();
        act(() => MockEventSource.last._emit('canvas-updated', payload));
        expect(onCanvasUpdated).toHaveBeenCalledWith(payload);
    });

    it.each(['completed', 'failed', 'cancelled'])('clears browser turn activity on terminal SSE %s without affecting other workspaces', async status => {
        startBrowserControlActivity({ workspaceId: 'workspace-a', processId: 'pid-1', tabId: 'tab-a' });
        startBrowserControlActivity({ workspaceId: 'workspace-b', processId: 'pid-1', tabId: 'tab-b' });
        renderHook(() => useChatSSE(makeOptions({ workspaceId: 'workspace-a' })));
        await act(async () => { MockEventSource.last._emit('status', { status }); });
        expect(getBrowserControlActivity('workspace-a', 'tab-a')).toBeNull();
        expect(getBrowserControlActivity('workspace-b', 'tab-b')?.processId).toBe('pid-1');
        clearBrowserControlActivities('workspace-a');
        clearBrowserControlActivities('workspace-b');
    });

    it('forwards paged snapshots to the shared merger while retaining running provider attribution and token fields', () => {
        const onConversationSnapshot = vi.fn();
        const options = makeOptions({ onConversationSnapshot });
        renderHook(() => useChatSSE(options));
        act(() => MockEventSource.last._emit('conversation-snapshot', {
            turns: [{ role: 'assistant', content: '', streaming: true, turnIndex: 199 }],
            oldestTurnIndex: 170, hasMore: true, totalTurns: 200, historyRevision: 3,
            runningTurn: { turnIndex: 199, provider: 'codex', segmentId: 'active' },
            sessionCurrentTokens: 456, sessionTokenLimit: 999,
        }));
        expect(onConversationSnapshot).toHaveBeenCalledWith([
            expect.objectContaining({ turnIndex: 199, streaming: true, provider: 'codex', segmentId: 'active' }),
        ], { oldestTurnIndex: 170, hasMore: true, totalTurns: 200, historyRevision: 3 });
        expect(options.setTurnsAndRef).not.toHaveBeenCalled();
        expect(options.setSessionCurrentTokens).toHaveBeenCalledWith(456);
        expect(options.setSessionTokenLimit).toHaveBeenCalledWith(999);
    });
    it('drops snapshots and chunks from an abandoned owner stream', () => {
        const options = makeOptions({ onConversationSnapshot: vi.fn() });
        const { rerender } = renderHook(({ id }) => useChatSSE({ ...options, processId: id }), { initialProps: { id: 'first' } });
        const abandoned = MockEventSource.last;
        rerender({ id: 'second' });
        act(() => {
            abandoned._emit('conversation-snapshot', { turns: [] });
            abandoned._emit('chunk', { content: 'late' });
        });
        expect(options.onConversationSnapshot).not.toHaveBeenCalled();
        expect(options.setTurnsAndRef).not.toHaveBeenCalled();
    });
    it('applies bot control snapshots to task and metadata details, including explicit release', () => {
        const setTask = vi.fn();
        const setProcessDetails = vi.fn();
        renderHook(() => useChatSSE(makeOptions({ setTask, setProcessDetails })));
        const control = { state: 'active', source: 'whatsapp', controllerLabel: 'WhatsApp bridge' };
        act(() => MockEventSource.last._emit('conversation-snapshot', { turns: [], botControl: control }));
        expect(setTask.mock.calls[0][0]({ id: 'task' }).botControl).toEqual(control);
        expect(setProcessDetails.mock.calls[0][0]({ id: 'queue_task' }).botControl).toEqual(control);
        expect(setProcessDetails.mock.calls[0][0](null)).toBeNull();
        act(() => MockEventSource.last._emit('conversation-snapshot', { turns: [], botControl: null }));
        expect(setTask.mock.calls[1][0]({ botControl: control }).botControl).toBeUndefined();
        expect(setProcessDetails.mock.calls[1][0]({ botControl: control }).botControl).toBeUndefined();
        act(() => MockEventSource.last._emit('conversation-snapshot', { turns: [] }));
        expect(setTask).toHaveBeenCalledTimes(2);
        expect(setProcessDetails).toHaveBeenCalledTimes(2);
        act(() => MockEventSource.last._emit('conversation-snapshot', { turns: [], botControl: { ...control, controllerKey: 'whatsapp-bridge' } }));
        expect(setProcessDetails.mock.calls[2][0]({ botControl: control }).botControl).toBeUndefined();
    });

    beforeEach(() => {
        MockEventSource.reset();
        vi.stubGlobal('EventSource', MockEventSource);
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it('repairs only the running snapshot assistant and mirrors the authoritative binding', () => {
        const binding = { provider: 'copilot', sessionId: 'new-session', segmentId: 'new', firstTurnIndex: 2 };
        let turns: ClientConversationTurn[] = [];
        const setTask = vi.fn();
        const setProcessDetails = vi.fn();
        renderHook(() => useChatSSE(makeOptions({
            setTask, setProcessDetails,
            setTurnsAndRef: next => { turns = typeof next === 'function' ? next(turns) : next; },
        })));
        const history = { role: 'assistant', content: 'old', turnIndex: 1, provider: 'codex', segmentId: 'old' };
        act(() => MockEventSource.last._emit('conversation-snapshot', {
            turns: [history, { role: 'user', content: 'switch', turnIndex: 2, provider: 'copilot' },
                { role: 'assistant', content: 'partial', turnIndex: 3, streaming: true }],
            activeProviderSession: binding,
            runningTurn: { turnIndex: 3, provider: 'copilot', segmentId: 'new' },
        }));
        expect(turns[0]).toEqual(history);
        expect(turns[2]).toMatchObject({ provider: 'copilot', segmentId: 'new', content: 'partial' });
        const saved = { metadata: { provider: 'codex' } };
        expect(setTask.mock.calls[0][0](saved)).toEqual({ ...saved, activeProviderSession: binding });
        expect(setProcessDetails.mock.calls[0][0](saved)).toEqual({ ...saved, activeProviderSession: binding });
        expect(setProcessDetails.mock.calls[0][0](null)).toBeNull();
        act(() => MockEventSource.last._emit('chunk', { content: ' more' }));
        expect(turns[2]).toMatchObject({ provider: 'copilot', content: 'partial more' });
    });

    it('uses running turn attribution before a switch replaces the outgoing binding', () => {
        let turns: ClientConversationTurn[] = [];
        renderHook(() => useChatSSE(makeOptions({
            setTurnsAndRef: next => { turns = typeof next === 'function' ? next(turns) : next; },
        })));
        act(() => MockEventSource.last._emit('conversation-snapshot', {
            turns: [{ role: 'user', content: 'switch', turnIndex: 2, provider: 'copilot' }],
            activeProviderSession: { provider: 'codex', segmentId: 'old', firstTurnIndex: 0 },
            runningTurn: { turnIndex: 3, provider: 'copilot' },
        }));
        act(() => MockEventSource.last._emit('tool-start', { toolCallId: 'tool-1', toolName: 'read' }));
        expect(turns[1]).toMatchObject({ turnIndex: 3, provider: 'copilot', streaming: true });
        expect(turns[1].segmentId).toBeUndefined();
    });

    it('corrects a live placeholder from the provider session without relabelling history or pending choices', () => {
        const history: ClientConversationTurn = { role: 'assistant', content: 'old', turnIndex: 1, provider: 'codex' };
        let turns: ClientConversationTurn[] = [history,
            { role: 'assistant', content: 'partial', turnIndex: 3, provider: 'codex', streaming: true }];
        const setTask = vi.fn();
        const setProcessDetails = vi.fn();
        renderHook(() => useChatSSE(makeOptions({
            setTask, setProcessDetails,
            setTurnsAndRef: next => { turns = typeof next === 'function' ? next(turns) : next; },
        })));
        const binding = { provider: 'copilot', segmentId: 'new', sessionId: 'new-session', firstTurnIndex: 2 };
        act(() => MockEventSource.last._emit('provider-session', { activeProviderSession: binding, turnIndex: 3 }));
        act(() => MockEventSource.last._emit('pending-message-added', { pendingMessage: { id: 'pending', provider: 'claude', content: 'later' } }));
        act(() => MockEventSource.last._emit('message-queued', { provider: 'claude', turnIndex: 4 }));
        act(() => MockEventSource.last._emit('chunk', { content: ' more' }));
        expect(turns[0]).toBe(history);
        expect(turns[1]).toMatchObject({ provider: 'copilot', segmentId: 'new', content: 'partial more' });
        expect(setTask.mock.calls[0][0]({})).toEqual({ activeProviderSession: binding });
        expect(setProcessDetails.mock.calls[0][0]({})).toEqual({ activeProviderSession: binding });
    });

    it('starts a new externally sent response without changing the preceding completed assistant', () => {
        const history: ClientConversationTurn = { role: 'assistant', content: 'old', turnIndex: 1, provider: 'codex' };
        let turns = [history];
        renderHook(() => useChatSSE(makeOptions({
            setTurnsAndRef: next => { turns = typeof next === 'function' ? next(turns) : next; },
        })));
        act(() => MockEventSource.last._emit('provider-session', {
            activeProviderSession: { provider: 'copilot', segmentId: 'new', firstTurnIndex: 2 },
            turnIndex: 3,
        }));
        expect(turns).toEqual([history]);
        act(() => MockEventSource.last._emit('chunk', { content: 'new response' }));
        expect(turns[0]).toBe(history);
        expect(turns[1]).toMatchObject({ provider: 'copilot', segmentId: 'new', turnIndex: 3, content: 'new response' });
    });

    it('keeps chunks and tool events on the running assistant after an optimistic steering message', () => {
        const steering: ClientConversationTurn = { role: 'user', content: 'Steer the response', turnIndex: 4, timeline: [] };
        let turns: ClientConversationTurn[] = [
            { role: 'assistant', content: 'partial', turnIndex: 3, provider: 'codex', streaming: true, timeline: [] },
            steering,
        ];
        renderHook(() => useChatSSE(makeOptions({
            setTurnsAndRef: next => { turns = typeof next === 'function' ? next(turns) : next; },
        })));
        act(() => MockEventSource.last._emit('provider-session', {
            activeProviderSession: { provider: 'copilot', segmentId: 'new', firstTurnIndex: 2 },
            turnIndex: 3,
        }));
        act(() => MockEventSource.last._emit('chunk', { content: ' more' }));
        act(() => MockEventSource.last._emit('tool-start', { toolCallId: 'tool-1', toolName: 'read' }));
        act(() => MockEventSource.last._emit('tool-progress', { toolCallId: 'tool-1', progressMessage: 'Reading' }));
        expect(turns[0].timeline?.at(-1)?.toolCall?.progressMessage).toBe('Reading');
        act(() => MockEventSource.last._emit('tool-complete', { toolCallId: 'tool-1', toolName: 'read', result: 'done' }));

        expect(turns).toHaveLength(2);
        expect(turns[0]).toMatchObject({ provider: 'copilot', turnIndex: 3, content: 'partial more' });
        expect(turns[0].timeline?.at(-1)?.toolCall?.status).toBe('completed');
        expect(turns[1]).toBe(steering);
    });

    it('derives response sizes from live and persisted owner streams without additional reads', () => {
        const fetch = vi.spyOn(globalThis, 'fetch');
        const states: ClientConversationTurn[][] = [[], []];
        const streams: MockEventSource[] = [];
        const options = ['workspace-a', 'workspace-b'].map((workspaceId, index) => makeOptions({
            workspaceId,
            sourceBaseUrl: `http://owner-${index}.example`,
            setTurnsAndRef: next => { states[index] = typeof next === 'function' ? next(states[index]) : next; },
        }));
        for (const opts of options) {
            renderHook(() => useChatSSE(opts));
            streams.push(MockEventSource.last);
        }
        expect(streams[0].url).toContain('owner-0.example');
        expect(streams[1].url).toContain('owner-1.example');
        const size = (index: number) => buildToolCallRenderModel(states[index][0].timeline!.at(-1)!.toolCall!, 'whisper-row').responseSize;
        act(() => {
            for (const stream of streams) stream._emit('tool-start', { toolCallId: 'same-tool', toolName: 'browser' });
        });
        expect(size(0)).toBeNull();
        expect(size(1)).toBeNull();
        act(() => streams[0]._emit('tool-complete', { toolCallId: 'same-tool', toolName: 'browser', result: 'é中😀' }));
        expect(size(0)?.bytes).toBe(9);
        expect(size(1)).toBeNull();
        act(() => streams[1]._emit('tool-complete', { toolCallId: 'same-tool', toolName: 'browser', result: '' }));
        expect(size(1)?.bytes).toBe(0);
        // Rehydration uses the same raw result, including empty strings. JSON
        // round-trip represents the saved wire snapshot rather than a local row cache.
        for (let index = 0; index < streams.length; index++) {
            const turns = JSON.parse(JSON.stringify(states[index]));
            act(() => streams[index]._emit('conversation-snapshot', { turns }));
            expect(size(index)?.bytes).toBe(index === 0 ? 9 : 0);
        }
        expect(options[0].refreshConversation).not.toHaveBeenCalled();
        expect(options[1].refreshConversation).not.toHaveBeenCalled();
        expect(fetch).not.toHaveBeenCalled();
        fetch.mockRestore();
    });

    it('opens EventSource at correct URL when processId is provided', () => {
        renderHook(() => useChatSSE(makeOptions({ processId: 'pid-1' })));
        expect(MockEventSource.instances).toHaveLength(1);
        expect(MockEventSource.last.url).toBe('/api/processes/pid-1/stream');
    });

    it('calls setIsStreaming(true) when opening EventSource', () => {
        const setIsStreaming = vi.fn();
        renderHook(() => useChatSSE(makeOptions({ setIsStreaming })));
        expect(setIsStreaming).toHaveBeenCalledWith(true);
    });

    it('does not open EventSource when processId is null', () => {
        renderHook(() => useChatSSE(makeOptions({ processId: null })));
        expect(MockEventSource.instances).toHaveLength(0);
    });

    it('does not open EventSource when task status is not running', () => {
        renderHook(() =>
            useChatSSE(makeOptions({ task: { status: 'completed' } })),
        );
        expect(MockEventSource.instances).toHaveLength(0);
    });

    it('does not close SSE on a single onerror (allows native auto-reconnect)', () => {
        const setIsStreaming = vi.fn();
        renderHook(() => useChatSSE(makeOptions({ setIsStreaming })));
        act(() => { MockEventSource.last._emitError(); });
        // Single error should NOT close the connection — EventSource auto-reconnects
        expect(MockEventSource.last.close).not.toHaveBeenCalled();
        expect(setIsStreaming).not.toHaveBeenCalledWith(false);
    });

    it('closes SSE after MAX_SSE_ERRORS consecutive errors', () => {
        const setIsStreaming = vi.fn();
        const refreshConversation = vi.fn().mockResolvedValue(undefined);
        renderHook(() => useChatSSE(makeOptions({ setIsStreaming, refreshConversation })));
        const es = MockEventSource.last;
        // Fire 5 consecutive errors (MAX_SSE_ERRORS)
        for (let i = 0; i < 5; i++) {
            act(() => { es._emitError(); });
        }
        expect(es.close).toHaveBeenCalled();
        expect(setIsStreaming).toHaveBeenCalledWith(false);
        expect(refreshConversation).toHaveBeenCalledWith('pid-1');
    });

    it('stopStreaming closes the EventSource and calls setIsStreaming(false)', () => {
        const setIsStreaming = vi.fn();
        const { result } = renderHook(() => useChatSSE(makeOptions({ setIsStreaming })));
        act(() => { result.current.stopStreaming(); });
        expect(MockEventSource.last.close).toHaveBeenCalled();
        expect(setIsStreaming).toHaveBeenCalledWith(false);
    });

    it('cleans up EventSource on unmount', () => {
        const { unmount } = renderHook(() => useChatSSE(makeOptions()));
        const es = MockEventSource.last;
        unmount();
        expect(es.close).toHaveBeenCalled();
    });

    it('does not open second EventSource when processId is unchanged on rerender', () => {
        const opts = makeOptions();
        const { rerender } = renderHook(() => useChatSSE(opts));
        rerender();
        // Effect deps haven't changed — only 1 instance
        expect(MockEventSource.instances).toHaveLength(1);
    });

    it('closes previous EventSource and opens a new one when processId changes', () => {
        const setIsStreaming = vi.fn();
        const { rerender } = renderHook(
            ({ processId }: { processId: string }) =>
                useChatSSE(makeOptions({ processId, setIsStreaming })),
            { initialProps: { processId: 'pid-1' } },
        );
        expect(MockEventSource.instances).toHaveLength(1);
        const firstEs = MockEventSource.last;

        act(() => { rerender({ processId: 'pid-2' }); });

        // Old EventSource was closed
        expect(firstEs.close).toHaveBeenCalled();
        // New EventSource opened for pid-2
        expect(MockEventSource.instances).toHaveLength(2);
        expect(MockEventSource.last.url).toContain('pid-2');
    });

    it('calls setTurnsAndRef on conversation-snapshot event', () => {
        const setTurnsAndRef = vi.fn();
        renderHook(() => useChatSSE(makeOptions({ setTurnsAndRef })));
        const turns = [{
            role: 'assistant',
            content: 'hi',
            provider: 'claude',
            segmentId: 'segment-2',
            model: 'claude-sonnet-4.6',
        }];
        act(() => {
            MockEventSource.last._emit('conversation-snapshot', {
                turns,
            });
        });
        expect(setTurnsAndRef).toHaveBeenCalledWith(turns);
    });

    it('attributes an SSE-created assistant placeholder to the accepted user-turn provider', () => {
        const setTurnsAndRef = vi.fn();
        renderHook(() => useChatSSE(makeOptions({ setTurnsAndRef })));

        act(() => {
            MockEventSource.last._emit('chunk', { content: 'Working' });
        });

        const updater = setTurnsAndRef.mock.calls[0][0];
        const turns = updater([{
            role: 'user',
            content: 'Continue with Codex',
            provider: 'codex',
            turnIndex: 2,
            timeline: [],
        }]);
        expect(turns.at(-1)).toMatchObject({
            role: 'assistant',
            content: 'Working',
            provider: 'codex',
            streaming: true,
        });
    });

    it('rehydrates preserved interrupted turns with tool history and later follow-ups from snapshots only', () => {
        const setTurnsAndRef = vi.fn();
        const snapshotTurns: ClientConversationTurn[] = [
            { role: 'user', content: 'Start the task', turnIndex: 0, timeline: [] },
            {
                role: 'assistant',
                content: 'Partial answer before timeout.',
                turnIndex: 1,
                interrupted: true,
                interruptionReason: 'Request timed out after 90000ms',
                timeline: [
                    {
                        type: 'content',
                        timestamp: '2026-01-15T14:19:01Z',
                        content: 'Partial answer before timeout.',
                    },
                    {
                        type: 'tool-start',
                        timestamp: '2026-01-15T14:19:02Z',
                        toolCall: {
                            id: 'tool-1',
                            toolName: 'bash',
                            args: { command: 'echo persisted' },
                            status: 'running',
                            startTime: '2026-01-15T14:19:02Z',
                        },
                    },
                    {
                        type: 'tool-complete',
                        timestamp: '2026-01-15T14:19:03Z',
                        toolCall: {
                            id: 'tool-1',
                            toolName: 'bash',
                            args: { command: 'echo persisted' },
                            result: 'persisted',
                            status: 'completed',
                            startTime: '2026-01-15T14:19:02Z',
                            endTime: '2026-01-15T14:19:03Z',
                        },
                    },
                ],
            },
            { role: 'user', content: 'Please continue', turnIndex: 2, timeline: [] },
            { role: 'assistant', content: 'Fresh answer after retry.', turnIndex: 3, timeline: [] },
        ];

        renderHook(() => useChatSSE(makeOptions({ setTurnsAndRef })));
        act(() => {
            MockEventSource.last._emit('conversation-snapshot', { turns: snapshotTurns });
        });

        expect(setTurnsAndRef).toHaveBeenCalledTimes(1);
        expect(setTurnsAndRef).toHaveBeenCalledWith(snapshotTurns);
    });

    it('carries the approval outcome from a tool-failed event onto the timeline row', () => {
        const setTurnsAndRef = vi.fn();
        renderHook(() => useChatSSE(makeOptions({ setTurnsAndRef })));
        act(() => {
            MockEventSource.last._emit('tool-failed', {
                toolCallId: 'tool-9',
                toolName: 'send_to_conversation',
                error: 'User denied this tool call.',
                approvalOutcome: 'deny',
            });
        });

        const update = setTurnsAndRef.mock.calls.at(-1)![0] as (prev: ClientConversationTurn[]) => ClientConversationTurn[];
        const turns = update([{ role: 'user', content: 'go', timeline: [] }]);
        const item = turns.at(-1)!.timeline!.at(-1)!;
        expect(item.toolCall).toMatchObject({ id: 'tool-9', status: 'failed', approvalOutcome: 'deny' });
    });

    // ── compaction ────────────────────────────────────────────────────────
    it('keeps one live timeline item per provider compaction, updated in place', () => {
        let turns: ClientConversationTurn[] = [{ role: 'user', content: 'go', turnIndex: 0, timeline: [] }];
        renderHook(() => useChatSSE(makeOptions({
            setTurnsAndRef: next => { turns = typeof next === 'function' ? next(turns) : next; },
        })));
        act(() => MockEventSource.last._emit('compaction', { id: 'a1', phase: 'started', trigger: 'threshold', tokensBefore: 160000 }));
        act(() => MockEventSource.last._emit('compaction', { id: 'a1', phase: 'completed', trigger: 'threshold', tokensAfter: 40000 }));
        act(() => MockEventSource.last._emit('compaction', { phase: 'completed' }));

        const reply = turns.at(-1)!;
        expect(reply).toMatchObject({ role: 'assistant', streaming: true });
        expect(reply.timeline).toHaveLength(1);
        expect(reply.timeline![0]).toMatchObject({
            type: 'compaction',
            compaction: { id: 'a1', phase: 'completed', trigger: 'threshold', tokensBefore: 160000, tokensAfter: 40000 },
        });
    });

    it('keeps one live timeline item per goal check, updated in place', () => {
        let turns: ClientConversationTurn[] = [{ role: 'user', content: '/goal tests pass', turnIndex: 0, timeline: [] }];
        renderHook(() => useChatSSE(makeOptions({
            setTurnsAndRef: next => { turns = typeof next === 'function' ? next(turns) : next; },
        })));
        act(() => MockEventSource.last._emit('goal-check', { id: 'goal-1', round: 1, phase: 'checking' }));
        act(() => MockEventSource.last._emit('goal-check', { id: 'goal-1', round: 1, phase: 'not_met', reason: 'lint fails' }));
        act(() => MockEventSource.last._emit('goal-check', { round: 2, phase: 'met' }));

        const reply = turns.at(-1)!;
        expect(reply).toMatchObject({ role: 'assistant', streaming: true });
        expect(reply.timeline).toHaveLength(1);
        expect(reply.timeline![0]).toMatchObject({
            type: 'goal-check',
            goalCheck: { id: 'goal-1', round: 1, phase: 'not_met', reason: 'lint fails' },
        });
    });

    it('ends the streaming reply when the run is stopped', () => {
        let turns: ClientConversationTurn[] = [
            { role: 'user', content: '/goal tests pass', turnIndex: 0, timeline: [] },
            { role: 'assistant', content: 'working', turnIndex: 1, streaming: true, timeline: [] },
        ];
        renderHook(() => useChatSSE(makeOptions({
            setTurnsAndRef: next => { turns = typeof next === 'function' ? next(turns) : next; },
        })));
        act(() => MockEventSource.last._emit('status', { status: 'cancelled' }));

        expect(turns.at(-1)).toMatchObject({ role: 'assistant', streaming: false });
    });

    // ── tool-progress ─────────────────────────────────────────────────────
    //
    // Progress must land on the existing running row: same name, args, parent,
    // startTime, and status. An event for an unknown or settled call cannot
    // create a phantom row or reopen a terminal one.
    describe('tool-progress', () => {
        const runningTurns = (): ClientConversationTurn[] => ([
            { role: 'user', content: 'read these', turnIndex: 0, timeline: [] },
            {
                role: 'assistant',
                content: '',
                turnIndex: 1,
                streaming: true,
                timeline: [{
                    type: 'tool-start',
                    timestamp: '2026-01-15T14:19:02Z',
                    toolCall: {
                        id: 'tool-1',
                        toolName: 'read_batch',
                        args: { paths: ['/a', '/b'] },
                        status: 'running',
                        startTime: '2026-01-15T14:19:02Z',
                        parentToolCallId: 'task-1',
                    },
                }],
            },
        ]);

        /** Emit a tool-progress event and return the resulting turns (or null when ignored). */
        function applyProgress(data: unknown, prev = runningTurns()): ClientConversationTurn[] | null {
            const setTurnsAndRef = vi.fn();
            renderHook(() => useChatSSE(makeOptions({ setTurnsAndRef })));
            act(() => { MockEventSource.last._emit('tool-progress', data); });
            const updater = setTurnsAndRef.mock.calls.at(-1)?.[0];
            if (typeof updater !== 'function') return null;
            return updater(prev);
        }

        it('updates the running call in place without adding a row', () => {
            const turns = applyProgress({ toolCallId: 'tool-1', progressMessage: 'Reading 28 files…' })!;
            expect(turns[1].timeline).toHaveLength(1);
            const toolCall = turns[1].timeline[0].toolCall!;
            expect(toolCall).toMatchObject({
                id: 'tool-1',
                toolName: 'read_batch',
                args: { paths: ['/a', '/b'] },
                status: 'running',
                startTime: '2026-01-15T14:19:02Z',
                parentToolCallId: 'task-1',
                progressMessage: 'Reading 28 files…',
            });
        });

        it('ignores an unknown call, a blank message, and a missing id', () => {
            expect(applyProgress({ toolCallId: 'ghost', progressMessage: 'Reading…' })).toEqual(runningTurns());
            expect(applyProgress({ toolCallId: 'tool-1', progressMessage: '   ' })).toBeNull();
            expect(applyProgress({ progressMessage: 'Reading…' })).toBeNull();
        });

        it('ignores a late event for a settled call', () => {
            const settled = runningTurns();
            settled[1].timeline.push({
                type: 'tool-complete',
                timestamp: '2026-01-15T14:19:09Z',
                toolCall: {
                    id: 'tool-1',
                    toolName: 'read_batch',
                    args: { paths: ['/a', '/b'] },
                    status: 'completed',
                    startTime: '2026-01-15T14:19:02Z',
                    endTime: '2026-01-15T14:19:09Z',
                    result: 'files',
                },
            });

            expect(applyProgress({ toolCallId: 'tool-1', progressMessage: 'Reading 28 files…' }, settled)).toEqual(settled);
        });

        it('ignores progress when the last turn is not an assistant turn', () => {
            const userLast: ClientConversationTurn[] = [
                { role: 'user', content: 'read these', turnIndex: 0, timeline: [] },
            ];
            expect(applyProgress({ toolCallId: 'tool-1', progressMessage: 'Reading…' }, userLast)).toEqual(userLast);
        });
    });

    it('hydrates context breakdown fields from conversation-snapshot', () => {
        const setSessionSystemTokens = vi.fn();
        const setSessionToolTokens = vi.fn();
        const setSessionConversationTokens = vi.fn();
        renderHook(() => useChatSSE(makeOptions({
            setSessionSystemTokens,
            setSessionToolTokens,
            setSessionConversationTokens,
        })));
        act(() => {
            MockEventSource.last._emit('conversation-snapshot', {
                turns: [{ role: 'user', content: 'hi' }],
                sessionSystemTokens: 12_000,
                sessionToolTokens: 24_000,
                sessionConversationTokens: 14_000,
            });
        });
        expect(setSessionSystemTokens).toHaveBeenCalledWith(12_000);
        expect(setSessionToolTokens).toHaveBeenCalledWith(24_000);
        expect(setSessionConversationTokens).toHaveBeenCalledWith(14_000);
    });

    it('calls setIsStreaming(false) and refreshConversation on done event', async () => {
        const setIsStreaming = vi.fn();
        const refreshConversation = vi.fn().mockResolvedValue(undefined);
        renderHook(() => useChatSSE(makeOptions({ setIsStreaming, refreshConversation })));
        await act(async () => { MockEventSource.last._emit('done', {}); });
        expect(setIsStreaming).toHaveBeenCalledWith(false);
        expect(refreshConversation).toHaveBeenCalledWith('pid-1');
    });

    it('encodes processId in the URL', () => {
        renderHook(() =>
            useChatSSE(makeOptions({ processId: 'pid with spaces' })),
        );
        expect(MockEventSource.last.url).toBe('/api/processes/pid%20with%20spaces/stream');
    });

    it('updates backgroundTasks state on background-tasks event', () => {
        const setBackgroundTasks = vi.fn();
        renderHook(() => useChatSSE(makeOptions({ setBackgroundTasks })));
        act(() => {
            MockEventSource.last._emit('background-tasks', {
                backgroundAgents: [{ id: 'a1', description: 'research' }],
                backgroundShells: [{ id: 's1' }],
                backgroundTotalActive: 2,
                backgroundWaitingForDrain: true,
            });
        });
        expect(setBackgroundTasks).toHaveBeenCalledWith({
            backgroundAgents: [{ id: 'a1', description: 'research' }],
            backgroundShells: [{ id: 's1' }],
            backgroundTotalActive: 2,
            backgroundWaitingForDrain: true,
            agentIdle: false,
        });
    });

    it('relays agentIdle when only background tasks keep the turn open', () => {
        const setBackgroundTasks = vi.fn();
        renderHook(() => useChatSSE(makeOptions({ setBackgroundTasks })));
        act(() => {
            MockEventSource.last._emit('background-tasks', {
                backgroundAgents: [], backgroundShells: [{ id: 's1', description: 'dev server' }],
                backgroundTotalActive: 1, backgroundWaitingForDrain: true, agentIdle: true,
            });
        });
        expect(setBackgroundTasks).toHaveBeenLastCalledWith(expect.objectContaining({ agentIdle: true, backgroundTotalActive: 1 }));
    });

    it('drops a queued message from the queue once it is steered in while the agent is idle', () => {
        let queue = [{ id: 'q1', content: 'first', status: 'queued' as const }, { id: 'q2', content: 'second', status: 'queued' as const }];
        const setPendingQueue = vi.fn((update: unknown) => {
            queue = typeof update === 'function' ? (update as (prev: typeof queue) => typeof queue)(queue) : update as typeof queue;
        });
        renderHook(() => useChatSSE(makeOptions({ setPendingQueue })));
        act(() => { MockEventSource.last._emit('message-steering', { turnIndex: 4, optimisticId: 'q1' }); });
        expect(queue.map(m => m.id)).toEqual(['q2']);
    });

    it('clears backgroundTasks on done event', async () => {
        const setBackgroundTasks = vi.fn();
        renderHook(() => useChatSSE(makeOptions({ setBackgroundTasks })));
        await act(async () => { MockEventSource.last._emit('done', {}); });
        expect(setBackgroundTasks).toHaveBeenCalledWith(null);
    });

    it('sets task status to failed when status SSE event reports failed', async () => {
        const setTask = vi.fn();
        renderHook(() => useChatSSE(makeOptions({ setTask })));
        await act(async () => {
            MockEventSource.last._emit('status', { status: 'failed' });
        });
        // setTask receives an updater function; invoke it to verify the status
        const updater = setTask.mock.calls.find(
            (call: any[]) => typeof call[0] === 'function',
        )?.[0];
        expect(updater).toBeDefined();
        const result = updater!({ status: 'running' });
        expect(result.status).toBe('failed');
    });

    it('sets task status to cancelled when status SSE event reports cancelled', async () => {
        const setTask = vi.fn();
        renderHook(() => useChatSSE(makeOptions({ setTask })));
        await act(async () => {
            MockEventSource.last._emit('status', { status: 'cancelled' });
        });
        const updater = setTask.mock.calls.find(
            (call: any[]) => typeof call[0] === 'function',
        )?.[0];
        expect(updater).toBeDefined();
        const result = updater!({ status: 'running' });
        expect(result.status).toBe('cancelled');
    });

    it('sets task status to completed on done event', async () => {
        const setTask = vi.fn();
        renderHook(() => useChatSSE(makeOptions({ setTask })));
        await act(async () => {
            MockEventSource.last._emit('done', {});
        });
        const updater = setTask.mock.calls.find(
            (call: any[]) => typeof call[0] === 'function',
        )?.[0];
        expect(updater).toBeDefined();
        const result = updater!({ status: 'running' });
        expect(result.status).toBe('completed');
    });

    // ── Regression: missing follow-up bubble after task completes ──
    //
    // Without the synchronous setProcessDetails update in finish(), the
    // window between SSE 'done' and the async refreshConversation() leaves
    // `effectiveStatus = processDetails?.status ?? task?.status` evaluating
    // to 'running' in ChatDetail. A follow-up sent during that window is
    // misrouted through the active-generation enqueue path, the optimistic
    // user bubble is skipped, and SSE never reopens — so the new message
    // stays invisible until the user re-selects the chat.

    it('regression: done event mirrors terminal status onto processDetails synchronously', async () => {
        const setProcessDetails = vi.fn();
        renderHook(() => useChatSSE(makeOptions({ setProcessDetails })));
        await act(async () => {
            MockEventSource.last._emit('done', {});
        });
        expect(setProcessDetails).toHaveBeenCalled();
        const updater = setProcessDetails.mock.calls.find(
            (call: any[]) => typeof call[0] === 'function',
        )?.[0];
        expect(updater).toBeDefined();
        const result = updater!({ id: 'pid-1', status: 'running' });
        expect(result.status).toBe('completed');
    });

    it('regression: status=failed event mirrors terminal status onto processDetails', async () => {
        const setProcessDetails = vi.fn();
        renderHook(() => useChatSSE(makeOptions({ setProcessDetails })));
        await act(async () => {
            MockEventSource.last._emit('status', { status: 'failed' });
        });
        const updater = setProcessDetails.mock.calls.find(
            (call: any[]) => typeof call[0] === 'function',
        )?.[0];
        expect(updater).toBeDefined();
        const result = updater!({ id: 'pid-1', status: 'running' });
        expect(result.status).toBe('failed');
    });

    it('regression: status=cancelled event mirrors terminal status onto processDetails', async () => {
        const setProcessDetails = vi.fn();
        renderHook(() => useChatSSE(makeOptions({ setProcessDetails })));
        await act(async () => {
            MockEventSource.last._emit('status', { status: 'cancelled' });
        });
        const updater = setProcessDetails.mock.calls.find(
            (call: any[]) => typeof call[0] === 'function',
        )?.[0];
        expect(updater).toBeDefined();
        const result = updater!({ id: 'pid-1', status: 'running' });
        expect(result.status).toBe('cancelled');
    });

    it('regression: terminal status update preserves existing endTime', async () => {
        const setProcessDetails = vi.fn();
        renderHook(() => useChatSSE(makeOptions({ setProcessDetails })));
        await act(async () => {
            MockEventSource.last._emit('done', {});
        });
        const updater = setProcessDetails.mock.calls.find(
            (call: any[]) => typeof call[0] === 'function',
        )?.[0];
        const existing = { id: 'pid-1', status: 'running', endTime: '2024-01-01T00:00:00Z' };
        const result = updater!(existing);
        expect(result.endTime).toBe('2024-01-01T00:00:00Z');
    });

    it('regression: terminal status update fills missing endTime with a fresh timestamp', async () => {
        const setProcessDetails = vi.fn();
        renderHook(() => useChatSSE(makeOptions({ setProcessDetails })));
        await act(async () => {
            MockEventSource.last._emit('done', {});
        });
        const updater = setProcessDetails.mock.calls.find(
            (call: any[]) => typeof call[0] === 'function',
        )?.[0];
        const result = updater!({ id: 'pid-1', status: 'running' });
        expect(typeof result.endTime).toBe('string');
        expect(result.endTime.length).toBeGreaterThan(0);
    });

    it('regression: terminal status update is a no-op when processDetails is null', async () => {
        const setProcessDetails = vi.fn();
        renderHook(() => useChatSSE(makeOptions({ setProcessDetails })));
        await act(async () => {
            MockEventSource.last._emit('done', {});
        });
        const updater = setProcessDetails.mock.calls.find(
            (call: any[]) => typeof call[0] === 'function',
        )?.[0];
        expect(updater!(null)).toBeNull();
    });

    it('regression: terminal status update is a no-op when processDetails is already terminal', async () => {
        const setProcessDetails = vi.fn();
        renderHook(() => useChatSSE(makeOptions({ setProcessDetails })));
        await act(async () => {
            MockEventSource.last._emit('done', {});
        });
        const updater = setProcessDetails.mock.calls.find(
            (call: any[]) => typeof call[0] === 'function',
        )?.[0];
        const existing = { id: 'pid-1', status: 'completed', endTime: '2024-01-01T00:00:00Z' };
        // Status was already terminal (e.g. cancelled by user); do not stomp it.
        expect(updater!(existing)).toBe(existing);
    });

    it('regression: terminal status update is harmlessly absent when setProcessDetails is not provided', async () => {
        // ChatDetail wires setProcessDetails through, but stand-alone callers
        // may omit it. The hook must not crash and must still update task.
        const setTask = vi.fn();
        renderHook(() => useChatSSE(makeOptions({ setTask })));
        await act(async () => {
            MockEventSource.last._emit('done', {});
        });
        expect(setTask).toHaveBeenCalled();
    });

    it('regression: token-usage event mirrors live token and cost totals onto processDetails', async () => {
        const setProcessDetails = vi.fn();
        renderHook(() => useChatSSE(makeOptions({ setProcessDetails })));

        act(() => {
            MockEventSource.last._emit('token-usage', {
                turnIndex: 1,
                tokenUsage: {
                    inputTokens: 100,
                    outputTokens: 50,
                    cacheReadTokens: 10,
                    cacheWriteTokens: 5,
                    totalTokens: 165,
                    turnCount: 1,
                },
                cumulativeTokenUsage: {
                    inputTokens: 300,
                    outputTokens: 150,
                    cacheReadTokens: 30,
                    cacheWriteTokens: 15,
                    totalTokens: 495,
                    turnCount: 3,
                },
                conversationCostEstimate: {
                    estimatedUsdCost: 0.024,
                    costBreakdown: { inputUsd: 0.004, cachedInputUsd: 0.001, cacheWriteUsd: 0.002, outputUsd: 0.017 },
                    pricingSource: 'Copilot pricing table',
                    unpricedTurnCount: 0,
                    pricingUnavailable: false,
                },
            });
        });

        const updater = setProcessDetails.mock.calls.find(
            (call: any[]) => typeof call[0] === 'function',
        )?.[0];
        expect(updater).toBeDefined();
        const result = updater!({ id: 'pid-1', status: 'running' });
        expect(result.cumulativeTokenUsage).toMatchObject({ totalTokens: 495, turnCount: 3 });
        expect(result.conversationCostEstimate).toMatchObject({ estimatedUsdCost: 0.024, pricingUnavailable: false });
    });

    // A session-level correction (e.g. after /compact) carries only the session
    // fields — no turnIndex, no tokenUsage. The per-turn branch is guarded by
    // `data.tokenUsage && typeof data.turnIndex === 'number'` (useChatSSE.ts:390),
    // so such an event must update session state and leave `turns` alone.
    it('token-usage with only session fields updates session state and never touches turns', () => {
        const setters = {
            setSessionTokenLimit: vi.fn(),
            setSessionCurrentTokens: vi.fn(),
            setSessionSystemTokens: vi.fn(),
            setSessionToolTokens: vi.fn(),
            setSessionConversationTokens: vi.fn(),
            setTurnsAndRef: vi.fn(),
            setProcessDetails: vi.fn(),
        };
        renderHook(() => useChatSSE(makeOptions(setters)));

        act(() => {
            MockEventSource.last._emit('token-usage', {
                sessionTokenLimit: 200_000,
                sessionCurrentTokens: 99_397,
                sessionSystemTokens: 12_000,
                sessionToolTokens: 24_000,
                sessionConversationTokens: 63_397,
            });
        });

        expect(setters.setSessionTokenLimit).toHaveBeenCalledWith(200_000);
        expect(setters.setSessionCurrentTokens).toHaveBeenCalledWith(99_397);
        expect(setters.setSessionSystemTokens).toHaveBeenCalledWith(12_000);
        expect(setters.setSessionToolTokens).toHaveBeenCalledWith(24_000);
        expect(setters.setSessionConversationTokens).toHaveBeenCalledWith(63_397);
        // No turn was named, so no turn is rewritten — and with neither
        // cumulativeTokenUsage nor conversationCostEstimate present, the
        // processDetails mirror is left alone too.
        expect(setters.setTurnsAndRef).not.toHaveBeenCalled();
        expect(setters.setProcessDetails).not.toHaveBeenCalled();
    });

    // The inverse guard: a turnIndex with no tokenUsage must also not rewrite a
    // turn (both halves of the `&&` are load-bearing).
    it('token-usage with a turnIndex but no tokenUsage does not rewrite a turn', () => {
        const setTurnsAndRef = vi.fn();
        renderHook(() => useChatSSE(makeOptions({ setTurnsAndRef })));

        act(() => {
            MockEventSource.last._emit('token-usage', {
                turnIndex: 1,
                sessionCurrentTokens: 99_397,
            });
        });

        expect(setTurnsAndRef).not.toHaveBeenCalled();
    });

    // ── Group 4: SSE event handling ──

    describe('SSE queue events', () => {
        it('SSE1: message-queued is acknowledged (no-op on pending queue)', () => {
            const setPendingQueue = vi.fn();
            renderHook(() => useChatSSE(makeOptions({ setPendingQueue })));
            act(() => {
                MockEventSource.last._emit('message-queued', { turnIndex: 2, deliveryMode: 'enqueue' });
            });
            // message-queued no longer touches pendingQueue
            expect(setPendingQueue).not.toHaveBeenCalled();
        });

        it('SSE2: message-steering is acknowledged (no-op on pending queue)', () => {
            const setPendingQueue = vi.fn();
            renderHook(() => useChatSSE(makeOptions({ setPendingQueue })));
            act(() => {
                MockEventSource.last._emit('message-steering', { turnIndex: 2 });
            });
            // message-steering no longer touches pendingQueue
            expect(setPendingQueue).not.toHaveBeenCalled();
        });

        it('SSE2b: message-steering labels the matching user turn as steered', () => {
            let turns: any[] = [
                { role: 'user', content: 'first', turnIndex: 0, timeline: [] },
                { role: 'assistant', content: '', turnIndex: 1, streaming: true, timeline: [] },
                { role: 'user', content: 'steer', turnIndex: 2, optimisticId: 'opt-1', timeline: [] },
            ];
            renderHook(() => useChatSSE(makeOptions({
                setTurnsAndRef: (next: any) => { turns = typeof next === 'function' ? next(turns) : next; },
            })));
            act(() => {
                MockEventSource.last._emit('message-steering', { turnIndex: 5, optimisticId: 'opt-1' });
            });
            expect(turns.map(t => !!t.steered)).toEqual([false, false, true]);
        });

        it('SSE3: pending-message-added adds a server-confirmed queued item', () => {
            const setPendingQueue = vi.fn();
            renderHook(() => useChatSSE(makeOptions({ setPendingQueue })));
            act(() => {
                MockEventSource.last._emit('pending-message-added', {
                    pendingMessage: { id: 'pm-1', content: 'queued msg', createdAt: '2024-01-01' },
                });
            });
            expect(setPendingQueue).toHaveBeenCalled();
            const updater = setPendingQueue.mock.calls[0][0];
            const result = updater([]);
            expect(result).toHaveLength(1);
            expect(result[0]).toEqual({ id: 'pm-1', content: 'queued msg', status: 'queued' });
        });

        it('SSE3b: pending-message-added carries images into the queue entry', () => {
            const setPendingQueue = vi.fn();
            renderHook(() => useChatSSE(makeOptions({ setPendingQueue })));
            const images = ['data:image/png;base64,AAA'];
            act(() => {
                MockEventSource.last._emit('pending-message-added', {
                    pendingMessage: { id: 'pm-img', content: 'with image', createdAt: '2024-01-01', images },
                });
            });
            const updater = setPendingQueue.mock.calls[0][0];
            const result = updater([]);
            expect(result).toHaveLength(1);
            expect(result[0]).toEqual({ id: 'pm-img', content: 'with image', status: 'queued', images });
        });

        it('SSE3c: pending-message-added omits images when none are present', () => {
            const setPendingQueue = vi.fn();
            renderHook(() => useChatSSE(makeOptions({ setPendingQueue })));
            act(() => {
                MockEventSource.last._emit('pending-message-added', {
                    pendingMessage: { id: 'pm-noimg', content: 'no image', createdAt: '2024-01-01' },
                });
            });
            const updater = setPendingQueue.mock.calls[0][0];
            const result = updater([]);
            expect(result[0]).not.toHaveProperty('images');
        });

        it('SSE4: pending-message-added deduplicates by id', () => {
            const setPendingQueue = vi.fn();
            renderHook(() => useChatSSE(makeOptions({ setPendingQueue })));
            act(() => {
                MockEventSource.last._emit('pending-message-added', {
                    pendingMessage: { id: 'pm-1', content: 'queued msg', createdAt: '2024-01-01' },
                });
            });
            const updater = setPendingQueue.mock.calls[0][0];
            const existing = [{ id: 'pm-1', content: 'queued msg', status: 'queued' as const }];
            const result = updater(existing);
            expect(result).toHaveLength(1); // no duplicate added
        });

        it('SSE5: done event clears all pending queue items', async () => {
            const setPendingQueue = vi.fn();
            renderHook(() => useChatSSE(makeOptions({ setPendingQueue })));
            await act(async () => {
                MockEventSource.last._emit('done', {});
            });
            expect(setPendingQueue).toHaveBeenCalledWith([]);
        });

        it('SSE6: onSendComplete is called on done event', async () => {
            const onSendComplete = vi.fn();
            renderHook(() => useChatSSE(makeOptions({ onSendComplete })));
            await act(async () => {
                MockEventSource.last._emit('done', {});
            });
            expect(onSendComplete).toHaveBeenCalled();
        });
    });
});
