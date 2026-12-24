/**
 * Regression coverage for the extracted WebSocket infrastructure builder.
 * Verifies that createWebSocketInfrastructure correctly:
 * - Creates and returns a ProcessWebSocketServer
 * - Wires drain events from the bridge to the WS server
 * - Wires store.onProcessChange to the WS server
 * - Wires queue-change events from the bridge to the WS server
 * - Wires schedule-change events from the scheduleManager to the WS server
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EventEmitter } from 'events';
import * as http from 'http';
import { createWebSocketInfrastructure } from '../../../src/server/infrastructure/websocket-infrastructure';
import { createTestDatabase } from '../../helpers/test-database';

// ============================================================================
// Helpers / minimal fakes
// ============================================================================

function makeServer(): http.Server {
    // ProcessWebSocketServer.attach() only calls server.on('upgrade', ...).
    return { on: vi.fn() } as unknown as http.Server;
}

function makeStore(): any {
    let changeCallback: any;
    const db = createTestDatabase();
    return {
        getDatabase: () => db,
        get onProcessChange() { return changeCallback; },
        set onProcessChange(cb: any) { changeCallback = cb; },
    };
}

function makeBridge(): any {
    const emitter = new EventEmitter();
    return {
        on: (event: string, listener: (...args: any[]) => void) => emitter.on(event, listener),
        emit: (event: string, ...args: any[]) => emitter.emit(event, ...args),
    };
}

function makeRegistry(): any {
    const mockManager = {
        getStats: vi.fn().mockReturnValue({ queued: 0, running: 0, total: 0, isPaused: false, isDraining: false }),
        getQueued: vi.fn().mockReturnValue([]),
        getRunning: vi.fn().mockReturnValue([]),
    };
    return {
        getAllQueues: vi.fn().mockReturnValue(new Map()),
        _mockManager: mockManager,
    };
}

function makeScheduleManager(): any {
    const emitter = new EventEmitter();
    return {
        on: (event: string, listener: (...args: any[]) => void) => emitter.on(event, listener),
        emit: (event: string, ...args: any[]) => emitter.emit(event, ...args),
    };
}

// ============================================================================
// Tests
// ============================================================================

describe('createWebSocketInfrastructure', () => {
    let server: http.Server;
    let store: ReturnType<typeof makeStore>;
    let bridge: ReturnType<typeof makeBridge>;
    let registry: ReturnType<typeof makeRegistry>;
    let scheduleManager: ReturnType<typeof makeScheduleManager>;

    beforeEach(() => {
        server = makeServer();
        store = makeStore();
        bridge = makeBridge();
        registry = makeRegistry();
        scheduleManager = makeScheduleManager();
    });

    it('preserves recovery lifecycle hooks installed before WebSocket setup', () => {
        const recovery = vi.fn();
        store.onProcessChange = recovery;
        const ws = createWebSocketInfrastructure(server, store, bridge, registry, scheduleManager);
        const broadcast = vi.spyOn(ws, 'broadcastProcessEvent');
        const process = { id: 'chat', status: 'completed', startTime: new Date(), metadata: { type: 'chat' } };
        const event = { type: 'process-updated', process };
        store.onProcessChange(event);
        expect(recovery).toHaveBeenCalledWith(event);
        expect(broadcast).toHaveBeenCalledWith(expect.objectContaining({ type: 'process-updated', process: expect.objectContaining({ status: 'completed' }) }));
    });

    describe('drain event wiring', () => {
        it.each(['drain-start', 'drain-progress', 'drain-complete', 'drain-timeout'] as const)(
            'forwards %s from bridge to wsServer',
            (eventType) => {
                const ws = createWebSocketInfrastructure(server, store, bridge, registry, scheduleManager);
                const broadcast = vi.spyOn(ws, 'broadcastProcessEvent');

                bridge.emit(eventType, { queued: 1, running: 2, outcome: 'completed' as const });

                expect(broadcast).toHaveBeenCalledOnce();
                expect(broadcast.mock.calls[0][0]).toMatchObject({ type: eventType });
            },
        );
    });

    describe('store process change wiring', () => {
        it('passes archive, removal and clear events to runtime lifecycle cleanup before broadcasting', () => {
            const lifecycle = vi.fn();
            const ws = createWebSocketInfrastructure(server, store, bridge, registry, scheduleManager,
                undefined, undefined, () => false, undefined, undefined, lifecycle);
            const broadcast = vi.spyOn(ws, 'broadcastProcessEvent');
            const process = { id: 'canvas-process', status: 'completed', output: [], archived: true,
                metadata: { workspaceId: 'ws-canvas' } };
            for (const event of [{ type: 'process-updated', process }, { type: 'process-removed', process }, { type: 'processes-cleared' }]) {
                store.onProcessChange(event);
                expect(lifecycle).toHaveBeenLastCalledWith(event);
            }
            expect(lifecycle).toHaveBeenCalledTimes(3);
            expect(lifecycle.mock.invocationCallOrder[0]).toBeLessThan(broadcast.mock.invocationCallOrder[0]);
        });

        it('passes the removed process to host-owned state cleanup', () => {
            const removed = vi.fn();
            const ws = createWebSocketInfrastructure(server, store, bridge, registry, scheduleManager,
                undefined, undefined, () => false, undefined, removed);
            const broadcast = vi.spyOn(ws, 'broadcastProcessEvent');
            const process = { id: 'browser-process', metadata: { workspaceId: 'ws-browser' } } as any;
            store.onProcessChange({ type: 'process-removed', process });
            expect(removed).toHaveBeenCalledOnce();
            expect(removed).toHaveBeenCalledWith(process);
            expect(broadcast).toHaveBeenCalledWith({ type: 'process-removed', processId: process.id });
        });
        it('invalidates linked modes only on mode/owner changes, including follow-ups and removal/re-add', () => {
            const changed = vi.fn();
            createWebSocketInfrastructure(server, store, bridge, registry, scheduleManager,
                undefined, undefined, () => false, changed);
            const process = { id: 'queue_child', status: 'running', output: [],
                metadata: { workspaceId: 'ws-child', mode: 'ask' } } as any;
            store.onProcessChange({ type: 'process-added', process });
            store.onProcessChange({ type: 'process-updated', process: { ...process, title: 'Updated title' } });
            expect(changed).toHaveBeenCalledTimes(1);
            const followUp = { ...process, metadata: { ...process.metadata, mode: 'autopilot' } };
            store.onProcessChange({ type: 'process-updated', process: followUp });
            expect(changed).toHaveBeenCalledTimes(2);
            expect(changed).toHaveBeenLastCalledWith(followUp);
            store.onProcessChange({ type: 'process-removed', process: followUp });
            store.onProcessChange({ type: 'process-added', process: followUp });
            expect(changed).toHaveBeenCalledTimes(3);
        });

        it('broadcasts process-added event', () => {
            const ws = createWebSocketInfrastructure(server, store, bridge, registry, scheduleManager);
            const broadcast = vi.spyOn(ws, 'broadcastProcessEvent');

            store.onProcessChange({
                type: 'process-added',
                process: { id: 'p1', status: 'running', output: [], metadata: {} } as any,
            });

            expect(broadcast).toHaveBeenCalledOnce();
            const [event] = broadcast.mock.calls[0];
            expect((event as any).type).toBe('process-added');
        });

        it('broadcasts process-removed event', () => {
            const ws = createWebSocketInfrastructure(server, store, bridge, registry, scheduleManager);
            const broadcast = vi.spyOn(ws, 'broadcastProcessEvent');

            store.onProcessChange({
                type: 'process-removed',
                process: { id: 'p1', status: 'completed', output: [], metadata: {} } as any,
            });

            expect(broadcast).toHaveBeenCalledOnce();
            expect((broadcast.mock.calls[0][0] as any).type).toBe('process-removed');
            expect((broadcast.mock.calls[0][0] as any).processId).toBe('p1');
        });

        it('broadcasts processes-cleared event', () => {
            const ws = createWebSocketInfrastructure(server, store, bridge, registry, scheduleManager);
            const broadcast = vi.spyOn(ws, 'broadcastProcessEvent');

            store.onProcessChange({ type: 'processes-cleared' });

            expect(broadcast).toHaveBeenCalledOnce();
            expect((broadcast.mock.calls[0][0] as any).type).toBe('processes-cleared');
        });

        it('does not broadcast process-added when event.process is undefined', () => {
            const ws = createWebSocketInfrastructure(server, store, bridge, registry, scheduleManager);
            const broadcast = vi.spyOn(ws, 'broadcastProcessEvent');

            store.onProcessChange({ type: 'process-added', process: undefined });

            expect(broadcast).not.toHaveBeenCalled();
        });
    });

    describe('queue change wiring', () => {
        it('signals the changed repo, without what is in its queue', () => {
            const ws = createWebSocketInfrastructure(server, store, bridge, registry, scheduleManager);
            const broadcast = vi.spyOn(ws, 'broadcastProcessEvent');

            bridge.emit('queueChange', { repoPath: '/repo', repoId: 'repo-123', type: 'enqueued', taskId: 't1' });

            expect(broadcast.mock.calls).toEqual([[{ type: 'queue-updated', repoId: 'repo-123' }]]);
        });

        it('logs the totals of every queue', () => {
            const stats = { queued: 2, running: 1, total: 3, isPaused: false, isDraining: false };
            registry._mockManager.getStats.mockReturnValue(stats);
            registry.getAllQueues.mockReturnValue(new Map([['/a', registry._mockManager], ['/b', registry._mockManager]]));
            createWebSocketInfrastructure(server, store, bridge, registry, scheduleManager);
            const log = vi.spyOn(process.stderr, 'write').mockReturnValue(true);

            bridge.emit('queueChange', { repoPath: '/a', repoId: 'r1', type: 'enqueued', taskId: 't1' });

            expect(log).toHaveBeenCalledWith('[Queue] enqueued task=t1 — queued=4 running=2 ws_clients=0\n');
            log.mockRestore();
        });
    });

    describe('schedule change wiring', () => {
        it('broadcasts schedule event when scheduleManager emits change', () => {
            const ws = createWebSocketInfrastructure(server, store, bridge, registry, scheduleManager);
            const broadcast = vi.spyOn(ws, 'broadcastProcessEvent');

            scheduleManager.emit('change', {
                type: 'schedule-added',
                repoId: 'r1',
                scheduleId: 's1',
                schedule: { id: 's1' },
                run: undefined,
            });

            expect(broadcast).toHaveBeenCalledOnce();
            const [event] = broadcast.mock.calls[0];
            expect((event as any).type).toBe('schedule-added');
            expect((event as any).repoId).toBe('r1');
            expect((event as any).scheduleId).toBe('s1');
        });

        it('forwards running schedule-triggered payloads to dashboard clients', () => {
            const ws = createWebSocketInfrastructure(server, store, bridge, registry, scheduleManager);
            const broadcast = vi.spyOn(ws, 'broadcastProcessEvent');

            scheduleManager.emit('change', {
                type: 'schedule-triggered',
                repoId: 'r1',
                scheduleId: 's1',
                schedule: { id: 's1', name: 'Nightly Ralph' },
                run: { id: 'run-1', scheduleId: 's1', repoId: 'r1', status: 'running' },
            });

            expect(broadcast).toHaveBeenCalledOnce();
            const [event] = broadcast.mock.calls[0];
            expect(event).toMatchObject({
                type: 'schedule-triggered',
                repoId: 'r1',
                scheduleId: 's1',
                run: { id: 'run-1', status: 'running' },
            });
        });

        it.each(['missed', 'completed', 'failed'] as const)(
            'forwards %s schedule-run-complete payloads to dashboard clients',
            (status) => {
                const ws = createWebSocketInfrastructure(server, store, bridge, registry, scheduleManager);
                const broadcast = vi.spyOn(ws, 'broadcastProcessEvent');

                scheduleManager.emit('change', {
                    type: 'schedule-run-complete',
                    repoId: 'r1',
                    scheduleId: 's1',
                    schedule: { id: 's1', name: 'Nightly Ralph' },
                    run: {
                        id: `run-${status}`,
                        scheduleId: 's1',
                        repoId: 'r1',
                        status,
                        error: status === 'failed' ? 'final-check-failed' : undefined,
                    },
                });

                expect(broadcast).toHaveBeenCalledOnce();
                const [event] = broadcast.mock.calls[0];
                expect(event).toMatchObject({
                    type: 'schedule-run-complete',
                    repoId: 'r1',
                    scheduleId: 's1',
                    run: { id: `run-${status}`, status },
                });
                if (status === 'failed') {
                    expect((event as any).run.error).toBe('final-check-failed');
                }
            },
        );
    });
});
