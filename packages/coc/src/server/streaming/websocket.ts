/**
 * WebSocket Server for Process Events
 *
 * Uses the `ws` library for WebSocket protocol handling (RFC 6455).
 *
 * Features:
 * - Welcome message on connect
 * - Heartbeat using ws-level ping/pong with dead-connection pruning
 * - Workspace-scoped subscription filtering
 * - Process event broadcasting
 */

import * as http from 'http';
import * as crypto from 'crypto';
import type { Duplex } from 'stream';
import { WebSocketServer, WebSocket } from 'ws';
import type { AIProcess, ProcessCompactionState } from '@plusplusoneplusplus/forge';
import type { MarkdownComment } from '@plusplusoneplusplus/coc-shared';
import { getServerLogger } from '../logging/server-logger';
import { isLoopbackOrigin } from '../shared/cors';
import type { BotControlPresentation, ProcessAutoCompactState } from '@plusplusoneplusplus/coc-shared/coc';
import { projectBotControl } from '../processes/bot-control-read-model';
import { BrowserControlRelay } from './browser-control-relay';
import { DashboardDiscoveryRelay } from './dashboard-discovery-relay';
import type { DashboardDiscoveryServerEvent, DashboardDiscoveryClientEvent } from '@plusplusoneplusplus/coc-shared/coc';
import type { BrowserCommandRequest, BrowserCommandReply, BrowserNavigationPrompt } from '@plusplusoneplusplus/coc-shared/coc';

// ============================================================================
// Types
// ============================================================================

export interface WSClient {
    socket: WebSocket;
    id: string;
    send: (data: string) => void;
    close: () => void;
    workspaceId?: string;
    subscribedFiles?: Set<string>;
    /**
     * Workspaces whose File Explorer this connection watches. They get
     * `explorer-*` messages and those workspaces' `git-changed`, on top of
     * whatever the connection's workspace filter lets through (the dashboard's
     * shared live-update socket has no filter).
     */
    explorerWatches?: Set<string>;
    lastSeen: number;
}

/** Server side of Explorer live updates; see `repos/explorer-watcher.ts`. */
export interface ExplorerWatchHandler {
    acquire(workspaceId: string): Promise<boolean>;
    release(workspaceId: string): void;
    dispose(): void;
}

/** Lightweight comment projection for WebSocket messages. */
export interface MarkdownCommentSummary {
    id: string;
    filePath: string;
    selection: MarkdownComment['selection'];
    selectedText: string;
    comment: string;
    status: string;
    type?: string;
    author?: string;
    tags?: string[];
    createdAt: string;
    updatedAt: string;
}

/** Lightweight process summary for WebSocket messages. */
export interface ProcessSummary {
    botControl?: BotControlPresentation;
    id: string;
    promptPreview: string;
    status: string;
    type?: string;
    startTime: string;
    endTime?: string;
    error?: string;
    workspaceId?: string;
    workspaceName?: string;
    workingDirectory?: string;
    title?: string;
    customTitle?: string;
    lastMessagePreview?: string;
    lastEventAt?: string;
    /**
     * Number of unanswered interactive ask-user questions awaiting the user. Omitted
     * (or 0) when the process is not waiting for input. List/sidebar views use this
     * to surface an "awaiting input" indicator on running tasks.
     */
    pendingAskUserCount?: number;
    /**
     * In-progress `/compact` lifecycle, forwarded verbatim from the process
     * metadata (`GenericProcessMetadata.compaction`). Lets the chat-list sidebar
     * bucket a compacting conversation under RUNNING TASKS while
     * `compaction.state === 'running'`, then release it on settle. Omitted when
     * the process never ran `/compact`.
     */
    compaction?: ProcessCompactionState;
    /** Sentinel auto-compact setting and runtime state (`metadata.autoCompact`). */
    autoCompact?: ProcessAutoCompactState;
}

/** Lightweight queue task summary for WebSocket messages. */
export interface QueueTaskSummary {
    botControl?: BotControlPresentation;
    id: string;
    type: string;
    processId?: string;
    priority: string;
    status: string;
    displayName?: string;
    createdAt: number;
    startedAt?: number;
}

/** Queue state snapshot sent via WebSocket. */
export interface QueueSnapshot {
    repoId?: string;
    queued: QueueTaskSummary[];
    running: QueueTaskSummary[];
    stats: {
        queued: number;
        running: number;
        total: number;
        isPaused: boolean;
        isDraining: boolean;
    };
}

/** Server → Client message types */
export type ServerMessage = DashboardDiscoveryServerEvent
    | { type: 'browser-command'; request: BrowserCommandRequest }
    | { type: 'browser-command-cancel'; id: string }
    | { type: 'browser-turn-finished'; workspaceId: string; processId: string; turnId: string }
    | { type: 'browser-navigation-decision'; checkId: string; allow: boolean }
    | { type: 'browser-navigation-prompt'; prompt: BrowserNavigationPrompt }
    | { type: 'browser-navigation-prompt-cleared'; checkId: string }
    | { type: 'welcome'; clientId: string; timestamp: number }
    | { type: 'pong' }
    | { type: 'process-added'; process: ProcessSummary }
    | { type: 'process-updated'; process: ProcessSummary }
    | { type: 'tool-inventory-changed'; workspaceId: string; processId: string; turnId: string; state: 'pending' | 'captured' }
    | { type: 'process-removed'; processId: string }
    | { type: 'processes-cleared'; count: number }
    | { type: 'queue-updated'; queue: QueueSnapshot }
    | { type: 'drain-start'; queued: number; running: number }
    | { type: 'drain-progress'; queued: number; running: number }
    | { type: 'drain-complete'; outcome: 'completed'; queued: number; running: number }
    | { type: 'drain-timeout'; queued: number; running: number; timeoutMs?: number }
    | { type: 'tasks-changed'; workspaceId: string; timestamp: number }
    | { type: 'workflows-changed'; workspaceId: string; timestamp: number }
    | { type: 'notes-changed'; workspaceId: string; changedPaths: string[]; timestamp: number }
    | { type: 'comment-added'; filePath: string; comment: MarkdownCommentSummary }
    | { type: 'comment-updated'; filePath: string; comment: MarkdownCommentSummary }
    | { type: 'comment-deleted'; filePath: string; commentId: string }
    | { type: 'comment-resolved'; filePath: string; commentId: string }
    | { type: 'comments-cleared'; filePath: string; count: number }
    | { type: 'document-updated'; filePath: string; content: string; comments: MarkdownCommentSummary[] }
    | { type: 'data-wiped'; timestamp: number }
    | { type: 'data-imported'; timestamp: number; mode: 'replace' | 'merge' }
    | { type: 'schedule-added'; repoId: string; scheduleId: string; schedule?: unknown }
    | { type: 'schedule-updated'; repoId: string; scheduleId: string; schedule?: unknown }
    | { type: 'schedule-removed'; repoId: string; scheduleId: string }
    | { type: 'schedule-triggered'; repoId: string; scheduleId: string; schedule?: unknown; run?: unknown }
    | { type: 'schedule-run-complete'; repoId: string; scheduleId: string; schedule?: unknown; run?: unknown }
    | { type: 'git-changed'; workspaceId: string; trigger: string; timestamp: number }
    | { type: 'explorer-watch-status'; workspaceId: string; live: boolean }
    | { type: 'explorer-changed'; workspaceId: string; dirs: string[]; rescan: boolean; timestamp: number }
    | { type: 'workspace-topology-changed'; workspaceId: string; action: 'added' | 'updated' | 'removed'; timestamp: number }
    /** The user's project order or project pins changed (UpdateProject sort_order / pinned). */
    | { type: 'project-order-changed'; timestamp: number }
    | { type: 'server-topology-changed'; serverId: string; action: 'added' | 'updated' | 'removed' | 'connection'; timestamp: number }
    | { type: 'diff-comment-updated'; workspaceId: string; action: 'added' | 'updated' | 'deleted'; storageKey: string; comment?: any; commentId?: string }
    | { type: 'canvas-updated'; refreshOnly?: boolean; workspaceId: string; canvasId: string; processId?: string; title?: string; revision: number; editor: 'ai' | 'user'; timestamp: number }
    | { type: 'work-item-added'; workspaceId: string; item: any }
    | { type: 'work-item-updated'; workspaceId: string; item: any }
    | { type: 'work-item-removed'; workspaceId: string; itemId: string }
    | { type: 'work-item-pr-created'; workspaceId: string; workItemId: string; prUrl: string; prNumber: number; iteration: number }
    | { type: 'turn-pinned'; processId: string; turnIndex: number; pinnedAt: string | null }
    | { type: 'turn-archived'; processId: string; turnIndex: number; archived: boolean }
    | { type: 'turn-rewound'; processId: string; turnIndex: number; turnsRemoved: number }
    | { type: 'ralph-session-complete'; workspaceId: string; sessionId?: string; processId: string; totalIterations: number; reason: 'signal' | 'cap' | string }
    | { type: 'ralph-session-awaiting-input'; workspaceId: string; sessionId: string; processId: string; iteration: number }
    | { type: 'ralph-session-changed'; workspaceId: string; sessionId: string }
    | { type: 'cron-created' | 'cron-updated' | 'cron-paused' | 'cron-resumed' | 'cron-cancelled' | 'cron-expired' | 'cron-tick'; cronId: string; processId: string; status: string; workspaceId?: string; timestamp: number }
    | { type: 'trigger-created' | 'trigger-updated' | 'trigger-fired' | 'trigger-disarmed' | 'trigger-expired' | 'trigger-paused'; triggerId: string; processId: string; status: string; workspaceId?: string; timestamp: number }
    | { type: 'wakeup-scheduled' | 'wakeup-fired' | 'wakeup-failed' | 'wakeup-cancelled'; wakeupId: string; processId: string; status: string; workspaceId?: string; timestamp: number };

/** Client → Server message types */
export type ClientMessage = DashboardDiscoveryClientEvent
    | { type: 'browser-capability'; workspaceId: string; focused: boolean; background?: string[]; humanTakeoverSupported?: boolean }
    | { type: 'browser-capability-clear'; background?: string[] }
    | { type: 'browser-takeover-state'; state: unknown }
    | { type: 'browser-command-result'; reply: BrowserCommandReply }
    | { type: 'browser-command-waiting'; id: string; waiting: boolean }
    | { type: 'browser-navigation-check'; checkId: string; workspaceId: string; processId: string; turnId: string; url: string }
    | { type: 'browser-navigation-answer'; checkId: string; answer: string }
    | { type: 'ping' }
    | { type: 'subscribe'; workspaceId: string }
    | { type: 'subscribe-file'; filePath: string }
    | { type: 'unsubscribe-file'; filePath: string }
    | { type: 'watch-explorer'; workspaceId: string }
    | { type: 'unwatch-explorer'; workspaceId: string };

// ============================================================================
// ProcessWebSocketServer
// ============================================================================

const HEARTBEAT_INTERVAL_MS = 60_000;

/**
 * Minimal WebSocket server that attaches to an existing HTTP server
 * and broadcasts process lifecycle events to connected clients.
 */
export class ProcessWebSocketServer {
    readonly browserControl = new BrowserControlRelay();
    readonly dashboardDiscovery = new DashboardDiscoveryRelay();
    private clients: Set<WSClient> = new Set();
    private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
    private wss: WebSocketServer;
    private gitChangedListeners: Array<(workspaceId: string) => void> = [];
    private broadcastListeners: Array<(data: string) => void> = [];
    private processEventListeners: Array<(message: ServerMessage, workspaceId: string | undefined) => void> = [];
    private explorerWatcher?: ExplorerWatchHandler;

    constructor() {
        this.wss = new WebSocketServer({ noServer: true });
    }

    get clientCount(): number {
        return this.clients.size;
    }

    /**
     * Attach the WebSocket server to an HTTP server.
     * Backward-compat shim — registers its own upgrade listener and
     * connection handler.  Production code should prefer calling
     * `attachConnectionHandler()` + `attachWebSocketUpgradeHandler()`.
     */
    attach(server: http.Server): void {
        attachWebSocketUpgradeHandler(server, this);
        this.attachConnectionHandler();
    }

    /**
     * Handle a WebSocket upgrade for this server.
     * Called by the upgrade dispatch function.
     */
    handleUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): void {
        this.wss.handleUpgrade(req, socket, head, (ws) => {
            this.wss.emit('connection', ws, req);
        });
    }

    /**
     * Register the `connection` handler on the internal WebSocketServer
     * and start the heartbeat timer.  Does not touch the HTTP server.
     */
    attachConnectionHandler(): void {
        this.wss.on('connection', (ws: WebSocket, req: http.IncomingMessage) => {
            const clientId = crypto.randomUUID();
            const remoteAddress = req.socket?.remoteAddress;
            (ws as any).isAlive = true;

            const client: WSClient = {
                socket: ws,
                id: clientId,
                lastSeen: Date.now(),
                send: (data: string) => {
                    if (ws.readyState === WebSocket.OPEN) {
                        ws.send(data);
                    }
                },
                close: () => {
                    this.disconnectClient(client);
                    try { ws.close(); } catch { /* ignore */ }
                },
            };

            this.clients.add(client);
            getServerLogger().info({ clientId, remoteAddress }, 'WebSocket connected');

            client.send(JSON.stringify({
                type: 'welcome',
                clientId,
                timestamp: Date.now(),
            }));

            ws.on('pong', () => { (ws as any).isAlive = true; });

            ws.on('message', (data: Buffer | string) => {
                try {
                    const text = typeof data === 'string' ? data : data.toString('utf-8');
                    const parsed = JSON.parse(text) as ClientMessage;
                    this.handleClientMessage(client, parsed);
                } catch {
                    getServerLogger().debug({ clientId }, 'WebSocket message parse error');
                }
            });

            ws.on('close', (code: number, reason: Buffer) => {
                this.disconnectClient(client);
                getServerLogger().debug({ clientId, reason: reason.toString() }, 'WebSocket disconnected');
            });
            ws.on('error', (err: Error) => {
                this.disconnectClient(client);
                getServerLogger().warn({ clientId, err }, 'WebSocket error');
            });
        });

        this.startHeartbeat();
    }

    /**
     * Broadcast a process event to connected clients, applying workspace filtering.
     */
    broadcastProcessEvent(message: ServerMessage): void {
        if (message.type === 'process-updated' && ['completed', 'cancelled', 'failed', 'cancelling'].includes(message.process.status)) {
            this.browserControl.finishProcess(message.process.workspaceId ?? '', message.process.id);
        }
        const data = JSON.stringify(message);
        const eventWorkspaceId = this.getMessageWorkspaceId(message);

        for (const client of this.clients) {
            // If client has no subscription, it receives everything
            if (!client.workspaceId) {
                client.send(data);
                continue;
            }
            if (!eventWorkspaceId) {
                client.send(data);
                continue;
            }
            if (client.workspaceId === eventWorkspaceId) {
                client.send(data);
            }
        }
        // Notify external listeners
        for (const listener of this.broadcastListeners) {
            try { listener(data); } catch { /* listener errors are non-fatal */ }
        }
        for (const listener of this.processEventListeners) {
            try { listener(message, eventWorkspaceId); } catch { /* listener errors are non-fatal */ }
        }
    }

    /**
     * Register a listener for every {@link broadcastProcessEvent} message,
     * unserialized, with the workspace it belongs to (the RPC watch streams'
     * change feed). Returns an unsubscribe function.
     */
    onProcessEvent(listener: (message: ServerMessage, workspaceId: string | undefined) => void): () => void {
        this.processEventListeners.push(listener);
        return () => {
            const idx = this.processEventListeners.indexOf(listener);
            if (idx >= 0) this.processEventListeners.splice(idx, 1);
        };
    }

    /**
     * Register a listener that is called whenever a `git-changed` event is broadcast.
     * Used by the git-info cache to invalidate stale entries after git mutations.
     */
    onGitChanged(listener: (workspaceId: string) => void): void {
        this.gitChangedListeners.push(listener);
    }

    /**
     * Register a listener that receives the serialized JSON of every broadcast event.
     * Returns an unsubscribe function.
     */
    onBroadcast(listener: (data: string) => void): () => void {
        this.broadcastListeners.push(listener);
        return () => {
            const idx = this.broadcastListeners.indexOf(listener);
            if (idx >= 0) this.broadcastListeners.splice(idx, 1);
        };
    }

    /**
     * Broadcast a git-changed event to clients subscribed to the given workspace.
     */
    broadcastGitChanged(workspaceId: string, trigger: string): void {
        const message: ServerMessage = {
            type: 'git-changed',
            workspaceId,
            trigger,
            timestamp: Date.now(),
        };
        const data = JSON.stringify(message);
        for (const client of this.clients) {
            // Explorer watchers re-read their Git decorations on it.
            if (!client.workspaceId || client.workspaceId === workspaceId || client.explorerWatches?.has(workspaceId)) {
                client.send(data);
            }
        }
        for (const listener of this.gitChangedListeners) {
            try { listener(workspaceId); } catch { /* listener errors are non-fatal */ }
        }
        for (const listener of this.processEventListeners) {
            try { listener(message, workspaceId); } catch { /* listener errors are non-fatal */ }
        }
        for (const listener of this.broadcastListeners) {
            try { listener(data); } catch { /* non-fatal */ }
        }
    }

    /**
     * Enable Explorer live updates. Without a handler, `watch-explorer` is
     * answered with `live: false` and the dashboard polls instead.
     */
    setExplorerWatcher(handler: ExplorerWatchHandler): void {
        this.explorerWatcher = handler;
    }

    /** Send an Explorer change to the connections watching that workspace's Explorer. */
    sendExplorerChanged(workspaceId: string, change: { dirs: string[]; rescan: boolean }): void {
        const data = JSON.stringify({
            type: 'explorer-changed', workspaceId, dirs: change.dirs, rescan: change.rescan, timestamp: Date.now(),
        } satisfies ServerMessage);
        for (const client of this.clients) {
            if (client.explorerWatches?.has(workspaceId)) client.send(data);
        }
    }

    /**
     * Broadcast a file-scoped event to connected clients.
     * Only sends to clients whose `subscribedFiles` includes the given path.
     * Clients with no file subscriptions do NOT receive file events.
     *
     * File paths are normalized via `decodeURIComponent` so that callers
     * may pass either encoded (`folder%2Ffile.md`) or decoded (`folder/file.md`)
     * forms and delivery still works correctly.
     */
    broadcastFileEvent(filePath: string, message: ServerMessage): void {
        const normalizedPath = decodeURIComponent(filePath);
        const event = { ...message, filePath: normalizedPath } as ServerMessage;
        const data = JSON.stringify(event);
        for (const client of this.clients) {
            if (client.subscribedFiles && client.subscribedFiles.has(normalizedPath)) {
                client.send(data);
            }
        }
        for (const listener of this.processEventListeners) {
            try { listener(event, undefined); } catch { /* listener errors are non-fatal */ }
        }
    }

    /**
     * Close all connections and clear the heartbeat interval.
     */
    closeAll(): void {
        if (this.heartbeatTimer) {
            clearInterval(this.heartbeatTimer);
            this.heartbeatTimer = null;
        }
        for (const client of this.clients) {
            client.close();
        }
        this.clients.clear();
        this.explorerWatcher?.dispose();
        try { this.wss.close(); } catch { /* ignore double-close */ }
    }

    // ========================================================================
    // Private
    // ========================================================================

    private handleClientMessage(client: WSClient, message: ClientMessage): void {
        client.lastSeen = Date.now();
        switch (message.type) {
            case 'dashboard-discovery-capability':
                this.dashboardDiscovery.advertise(client, message.workspaceId, message.revision, message.focused);
                break;
            case 'dashboard-discovery-clear':
                this.dashboardDiscovery.disconnect(client);
                break;
            case 'dashboard-workspaces-result':
                this.dashboardDiscovery.reply(client, message.reply);
                break;
            case 'dashboard-chats-result':
                this.dashboardDiscovery.reply(client, message.reply, 'chats');
                break;
            case 'browser-capability':
                this.browserControl.advertise(client, message.workspaceId, message.focused, message.background, message.humanTakeoverSupported);
                break;
            case 'browser-capability-clear':
                this.browserControl.clear(client, message.background);
                break;
            case 'browser-takeover-state':
                this.browserControl.takeoverState(client, message.state);
                break;
            case 'browser-command-result':
                this.browserControl.reply(client, message.reply);
                break;
            case 'browser-command-waiting':
                this.browserControl.waiting(client, message.id, message.waiting);
                break;
            case 'browser-navigation-check':
                this.browserControl.navigationCheck(client, message);
                break;
            case 'browser-navigation-answer':
                this.browserControl.navigationAnswer(client, message.checkId, message.answer);
                break;
            case 'ping':
                client.send(JSON.stringify({ type: 'pong' }));
                break;
            case 'subscribe':
                client.workspaceId = message.workspaceId;
                getServerLogger().debug({ clientId: client.id, channel: `workspace:${message.workspaceId}` }, 'WebSocket subscribed');
                break;
            case 'subscribe-file': {
                if (!client.subscribedFiles) {
                    client.subscribedFiles = new Set();
                }
                const subPath = decodeURIComponent(message.filePath);
                client.subscribedFiles.add(subPath);
                getServerLogger().debug({ clientId: client.id, channel: `file:${subPath}` }, 'WebSocket subscribed');
                break;
            }
            case 'unsubscribe-file': {
                const unsubPath = decodeURIComponent(message.filePath);
                client.subscribedFiles?.delete(unsubPath);
                break;
            }
            case 'watch-explorer':
                this.watchExplorer(client, message.workspaceId);
                break;
            case 'unwatch-explorer':
                if (client.explorerWatches?.delete(message.workspaceId)) {
                    this.explorerWatcher?.release(message.workspaceId);
                }
                break;
        }
    }

    private watchExplorer(client: WSClient, workspaceId: string): void {
        if (typeof workspaceId !== 'string' || !workspaceId) return;
        client.explorerWatches ??= new Set();
        if (client.explorerWatches.has(workspaceId)) return;
        client.explorerWatches.add(workspaceId);
        const status = (live: boolean) => {
            if (client.explorerWatches?.has(workspaceId)) {
                client.send(JSON.stringify({ type: 'explorer-watch-status', workspaceId, live } satisfies ServerMessage));
            }
        };
        if (!this.explorerWatcher) {
            status(false);
            return;
        }
        this.explorerWatcher.acquire(workspaceId).then(status, () => status(false));
    }

    /** Idempotent: every disconnect path (close, error, server close) ends here. */
    private disconnectClient(client: WSClient): void {
        this.browserControl.disconnect(client);
        this.dashboardDiscovery.disconnect(client);
        this.clients.delete(client);
        const watches = client.explorerWatches;
        if (watches) {
            client.explorerWatches = new Set();
            for (const workspaceId of watches) this.explorerWatcher?.release(workspaceId);
        }
    }

    private startHeartbeat(): void {
        this.heartbeatTimer = setInterval(() => {
            let prunedCount = 0;
            for (const client of this.clients) {
                const ws = client.socket;
                if (!(ws as any).isAlive) {
                    client.close();
                    ws.terminate();
                    prunedCount++;
                    continue;
                }
                (ws as any).isAlive = false;
                ws.ping();
            }
            if (prunedCount > 0) {
                getServerLogger().debug({ prunedCount }, 'Heartbeat pruned dead connections');
            }
        }, HEARTBEAT_INTERVAL_MS);

        // Don't prevent Node.js from exiting
        if (this.heartbeatTimer.unref) {
            this.heartbeatTimer.unref();
        }
    }

    private getMessageWorkspaceId(message: ServerMessage): string | undefined {
        if ('process' in message && message.process) {
            return message.process.workspaceId;
        }
        if (
            message.type === 'tasks-changed' ||
            message.type === 'workflows-changed' ||
            message.type === 'notes-changed' ||
            message.type === 'git-changed' ||
            message.type === 'workspace-topology-changed' ||
            message.type === 'diff-comment-updated' ||
            message.type === 'work-item-added' ||
            message.type === 'work-item-updated' ||
            message.type === 'work-item-removed' ||
            message.type === 'tool-inventory-changed'
        ) {
            return message.workspaceId;
        }
        return undefined;
    }
}

// ============================================================================
// Process Summary Helper
// ============================================================================

/**
 * Convert an AIProcess to a lightweight ProcessSummary for WebSocket messages.
 * Strips large fields (fullPrompt, result, structuredResult) to keep messages small.
 */
export function toProcessSummary(process: AIProcess, botManagedConversationsEnabled = false): ProcessSummary {
    const askUserCount = Array.isArray(process.pendingAskUser) ? process.pendingAskUser.length : 0;
    const botControl = projectBotControl(process.metadata?.botControl, botManagedConversationsEnabled);
    return {
        id: process.id,
        promptPreview: process.promptPreview,
        status: process.status,
        type: process.type,
        startTime: process.startTime instanceof Date ? process.startTime.toISOString() : String(process.startTime),
        endTime: process.endTime instanceof Date ? process.endTime.toISOString() : (process.endTime ? String(process.endTime) : undefined),
        error: process.error,
        workspaceId: process.metadata?.workspaceId,
        workspaceName: process.metadata?.workspaceName,
        workingDirectory: process.workingDirectory,
        title: process.title,
        customTitle: process.customTitle,
        lastMessagePreview: process.lastMessagePreview,
        lastEventAt: process.lastEventAt instanceof Date ? process.lastEventAt.toISOString() : (process.lastEventAt ? String(process.lastEventAt) : undefined),
        pendingAskUserCount: askUserCount > 0 ? askUserCount : 0,
        compaction: process.metadata?.compaction,
        ...(process.metadata?.autoCompact ? { autoCompact: process.metadata.autoCompact as ProcessAutoCompactState } : {}),
        ...(botControl ? { botControl } : {}),
    };
}

/**
 * Convert a MarkdownComment to a lightweight MarkdownCommentSummary for WebSocket messages.
 */
export function toCommentSummary(comment: MarkdownComment): MarkdownCommentSummary {
    return {
        id: comment.id,
        filePath: comment.filePath,
        selection: comment.selection,
        selectedText: comment.selectedText,
        comment: comment.comment,
        status: comment.status,
        type: comment.type,
        author: comment.author,
        tags: comment.tags,
        createdAt: comment.createdAt,
        updatedAt: comment.updatedAt,
    };
}

// ============================================================================
// Upgrade Dispatch
// ============================================================================

/**
 * Standalone upgrade dispatcher that routes incoming WebSocket upgrades
 * to the correct server based on the request URL pathname.
 *
 * - `/ws`                 → processWs (ProcessWebSocketServer)
 * - `/ws/terminal`        → terminalWs (TerminalWebSocketServer), if provided
 * - `/ws/language-server` → languageServerWs (LanguageServerWebSocketServer), if provided
 * - anything else         → socket.destroy()
 *
 * Cross-origin policy (mirrors the REST CORS layer via {@link isLoopbackOrigin}):
 * a browser always sends an `Origin` on a WS upgrade. When present, it MUST be a
 * loopback origin — this lets the dashboard SPA open the terminal/activity WS on
 * a forwarded remote CoC at `http://127.0.0.1:{localPort}` while rejecting any
 * non-loopback page (e.g. http://evil.com). A missing Origin (non-browser
 * clients such as tooling) is allowed, matching the REST path.
 */
export function attachWebSocketUpgradeHandler(
    server: http.Server,
    processWs: ProcessWebSocketServer,
    terminalWs?: { handleUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): void },
    languageServerWs?: { handleUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): void },
): void {
    server.on('upgrade', (req, socket: Duplex, head: Buffer) => {
        if (!isWebSocketOriginAllowed(req.headers['origin'])) {
            // Reject cross-origin (non-loopback) browser upgrades before handing
            // off to any ws server. Reply with 403 then destroy the socket.
            socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
            socket.destroy();
            return;
        }
        const url = new URL(req.url!, `http://${req.headers.host}`);
        if (url.pathname === '/ws') {
            processWs.handleUpgrade(req, socket, head);
        } else if (url.pathname === '/ws/terminal' && terminalWs) {
            terminalWs.handleUpgrade(req, socket, head);
        } else if (url.pathname === '/ws/language-server' && languageServerWs) {
            languageServerWs.handleUpgrade(req, socket, head);
        } else {
            socket.destroy();
        }
    });
}

/**
 * WebSocket-origin acceptance decision, shared with the REST CORS layer via
 * {@link isLoopbackOrigin}. Returns true when the upgrade may proceed:
 *   - no `Origin` header (non-browser client) → allowed
 *   - `Origin` is a loopback origin           → allowed
 *   - any other `Origin`                       → rejected
 *
 * Exported for direct unit testing of the WS-origin rule.
 */
export function isWebSocketOriginAllowed(origin: string | string[] | undefined): boolean {
    if (origin === undefined) {
        return true;
    }
    // A duplicated Origin header (string[]) is non-conformant for upgrades; reject.
    if (Array.isArray(origin)) {
        return false;
    }
    return isLoopbackOrigin(origin);
}
