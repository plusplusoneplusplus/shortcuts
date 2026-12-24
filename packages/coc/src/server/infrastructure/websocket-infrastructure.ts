/**
 * Creates the ProcessWebSocketServer and wires all event sources
 * (drain events, process-store changes, queue changes, schedule changes)
 * to it. Extracted from createExecutionServer to keep index.ts focused
 * on composition.
 */

import * as http from 'http';
import type { Duplex } from 'stream';
import { ProcessWebSocketServer, toProcessSummary, attachWebSocketUpgradeHandler } from '../streaming/websocket';
import type { FrontPageSockets } from '../streaming/front-page-sockets';
import { gitInfoCache } from '../git/git-info-cache';
import { invalidateGitStatus } from '../git/repo-git-status';
import type { AIProcess, ProcessStore } from '@plusplusoneplusplus/forge';
import { RepoQueueRegistry, toQueueProcessId } from '@plusplusoneplusplus/forge';
import type { MultiRepoQueueRouter } from '../queue/multi-repo-queue-router';
import type { ScheduleManager } from '../schedule/schedule-manager';
import { isRalphTask } from '@plusplusoneplusplus/coc-native';

// ============================================================================
// Factory
// ============================================================================

/**
 * Creates a ProcessWebSocketServer, attaches it to the HTTP server, and wires
 * all event sources to it.
 *
 * @param store           - Process store whose changes are forwarded over WS.
 * @param bridge          - Multi-repo bridge for drain and queue-change events.
 * @param registry        - Queue registry: which queues hold a chat's tasks, and their counts for the log.
 * @param scheduleManager - Schedule manager for schedule-change events.
 */
export function createWebSocketInfrastructure(
    server: http.Server,
    store: ProcessStore,
    bridge: MultiRepoQueueRouter,
    registry: RepoQueueRegistry,
    scheduleManager: ScheduleManager,
    terminalWsServer?: { handleUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): void },
    languageServerWsServer?: { handleUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): void },
    botManagedConversationsEnabled: () => boolean = () => false,
    onProcessModeChanged?: (process: AIProcess) => void,
    onProcessRemoved?: (process: AIProcess) => void,
    onProcessLifecycle?: NonNullable<ProcessStore['onProcessChange']>,
    rpcWsServer?: { handleUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): void },
    browserWsServer?: { handleUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): void },
    frontPages?: FrontPageSockets,
): ProcessWebSocketServer {
    const wsServer = new ProcessWebSocketServer(frontPages);
    wsServer.attachConnectionHandler();
    attachWebSocketUpgradeHandler(server, wsServer, terminalWsServer, languageServerWsServer, rpcWsServer, browserWsServer);

    wsServer.onGitChanged(invalidateGitStatus);
    gitInfoCache.onChanged((workspaceId) => wsServer.broadcastGitInfoRefreshed(workspaceId));

    // Wire drain events from multi-repo bridge to WebSocket
    bridge.on('drain-start', (event: { queued: number; running: number }) => {
        wsServer.broadcastProcessEvent({ type: 'drain-start', queued: event.queued, running: event.running });
    });
    bridge.on('drain-progress', (event: { queued: number; running: number }) => {
        wsServer.broadcastProcessEvent({ type: 'drain-progress', queued: event.queued, running: event.running });
    });
    bridge.on('drain-complete', (event: { outcome: 'completed'; queued: number; running: number }) => {
        wsServer.broadcastProcessEvent({ type: 'drain-complete', outcome: event.outcome, queued: event.queued, running: event.running });
    });
    bridge.on('drain-timeout', (event: { queued: number; running: number; timeoutMs?: number }) => {
        wsServer.broadcastProcessEvent({ type: 'drain-timeout', queued: event.queued, running: event.running, timeoutMs: event.timeoutMs });
    });

    // Store process change → WS broadcast
    const processModeSnapshots = new Map<string, string>();
    const processControlSnapshots = new Map<string, string>();
    const previousProcessChange = store.onProcessChange;
    store.onProcessChange = (event) => {
        previousProcessChange?.(event);
        onProcessLifecycle?.(event);
        const enabled = botManagedConversationsEnabled();
        let controlChanged = false;
        let modeChanged = false;
        switch (event.type) {
            case 'process-added':
            case 'process-updated':
                if (event.process) {
                    const summary = toProcessSummary(event.process, enabled);
                    const controlSnapshot = JSON.stringify([summary.workspaceId, summary.botControl ?? null]);
                    controlChanged = enabled && processControlSnapshots.get(summary.id) !== controlSnapshot;
                    if (enabled) processControlSnapshots.set(summary.id, controlSnapshot);
                    else processControlSnapshots.delete(summary.id);
                    wsServer.broadcastProcessEvent({ type: event.type, process: summary });
                    const modeSnapshot = JSON.stringify([summary.workspaceId, event.process.metadata?.mode ?? null, isRalphTask(event.process)]);
                    modeChanged = processModeSnapshots.get(summary.id) !== modeSnapshot;
                    if (modeChanged) {
                        processModeSnapshots.set(summary.id, modeSnapshot);
                        try { onProcessModeChanged?.(event.process); }
                        catch (error) { console.error('[websocket] Mode change hook failed:', error); }
                    }
                }
                break;
            case 'process-removed':
                if (event.process) {
                    onProcessRemoved?.(event.process);
                    processControlSnapshots.delete(event.process.id);
                    processModeSnapshots.delete(event.process.id);
                    wsServer.broadcastProcessEvent({
                        type: 'process-removed',
                        processId: event.process.id,
                    });
                }
                break;
            case 'processes-cleared':
                processControlSnapshots.clear();
                processModeSnapshots.clear();
                wsServer.broadcastProcessEvent({
                    type: 'processes-cleared',
                    count: 0,
                });
                break;
        }
        if (((enabled && controlChanged) || modeChanged) && event.process
            && (event.type === 'process-added' || event.type === 'process-updated')) {
            const process = event.process;
            for (const [, manager] of registry.getAllQueues()) {
                const affectedRepoIds = new Set([...manager.getQueued(), ...manager.getRunning()]
                    .filter(task => task.type === 'chat'
                        && (task.payload.processId ?? task.processId ?? toQueueProcessId(task.id)) === process.id)
                    .map(task => task.repoId));
                for (const repoId of affectedRepoIds) {
                    if (repoId) signalQueue({ repoId, type: event.type });
                }
            }
        }
    };

    // A signal only: clients that watch the queue read it again (ChatService).
    function signalQueue(event: { repoId: string; type: string; taskId?: string }): void {
        let queued = 0;
        let running = 0;
        for (const [, manager] of registry.getAllQueues()) {
            const stats = manager.getStats();
            queued += stats.queued;
            running += stats.running;
        }
        const taskInfo = event.taskId ? ` task=${event.taskId}` : '';
        process.stderr.write(`[Queue] ${event.type}${taskInfo} — queued=${queued} running=${running} ws_clients=${wsServer.clientCount}\n`);
        wsServer.broadcastProcessEvent({ type: 'queue-updated', repoId: event.repoId });
    }
    bridge.on('queueChange', signalQueue);

    // Bridge schedule change events to WebSocket
    scheduleManager.on('change', (event: any) => {
        wsServer.broadcastProcessEvent({
            type: event.type,
            repoId: event.repoId,
            scheduleId: event.scheduleId,
            schedule: event.schedule,
            run: event.run,
        } as any);
    });

    return wsServer;
}
