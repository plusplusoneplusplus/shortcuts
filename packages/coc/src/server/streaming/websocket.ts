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
import { protectWebSocketMessage } from '../shared/websocket-message';
import { InvalidRequestAddress, parseRequestPath, respondToUpgradeError } from '../shared/request-boundary';
import { clientAddress } from '../front';
import type { BotControlPresentation, ProcessAutoCompactState } from '@plusplusoneplusplus/coc-shared/coc';
import { projectBotControl } from '../processes/bot-control-read-model';
import { BrowserControlRelay } from './browser-control-relay';
import type { FrontPageSockets } from './front-page-sockets';
import { DashboardDiscoveryRelay } from './dashboard-discovery-relay';
import type { DashboardDiscoveryServerEvent, DashboardDiscoveryClientEvent } from '@plusplusoneplusplus/coc-shared/coc';
import type { BrowserCommandRequest, BrowserCommandReply, BrowserNavigationPrompt } from '@plusplusoneplusplus/coc-shared/coc';
import { openAskUserCount } from '../llm-tools/ask-user-resume';

// ============================================================================
// Types
// ============================================================================

export interface WSClient {
    socket: WebSocket;
    id: string;
    send: (data: string) => void;
    close: () => void;
    lastSeen: number;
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
    | { type: 'workspace-topology-changed'; workspaceId: string; action: 'added' | 'updated' | 'removed'; timestamp: number }
    /** The user's project order or project pins changed (UpdateProject sort_order / pinned). */
    | { type: 'project-order-changed'; timestamp: number }
    | { type: 'server-topology-changed'; serverId: string; action: 'added' | 'updated' | 'removed' | 'connection'; timestamp: number }
    | { type: 'diff-comment-updated'; workspaceId: string; action: 'added' | 'updated' | 'deleted'; storageKey: string; comment?: any; commentId?: string }
    | { type: 'page-comment-updated'; workspaceId: string; processId: string }
    | { type: 'canvas-updated'; refreshOnly?: boolean; workspaceId: string; canvasId: string; processId?: string; title?: string; revision: number; editor: 'ai' | 'user'; timestamp: number }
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
    | { type: 'ping' };

// ============================================================================
// ProcessWebSocketServer
// ============================================================================

const HEARTBEAT_INTERVAL_MS = 60_000;

/**
 * The `/ws` WebSocket server. It carries the two-way browser-control and
 * dashboard-discovery relays (and `process-updated`, which the dashboard's
 * browser-control relay reads to settle a finished turn). Every other live
 * update reaches clients through EventService.Watch: the events passed to
 * {@link ProcessWebSocketServer.broadcastProcessEvent} and friends feed the
 * server's change feed through {@link ProcessWebSocketServer.onProcessEvent}.
 */
export class ProcessWebSocketServer {
    readonly browserControl: BrowserControlRelay;
    readonly dashboardDiscovery: DashboardDiscoveryRelay;
    private clients: Set<WSClient> = new Set();
    private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
    private wss: WebSocketServer;
    private gitChangedListeners: Array<(workspaceId: string) => void> = [];
    private processEventListeners: Array<(message: ServerMessage, workspaceId: string | undefined) => void> = [];

    /** `frontPages` when `coc-server` owns the sockets; this server then only checks who asks. */
    constructor(readonly frontPages?: FrontPageSockets) {
        this.browserControl = frontPages?.browserControl ?? new BrowserControlRelay();
        this.dashboardDiscovery = frontPages?.dashboardDiscovery ?? new DashboardDiscoveryRelay();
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
        if (this.frontPages) {return this.frontPages.sockets.handleUpgrade(req, socket, head);}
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
            const remoteAddress = clientAddress(req);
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

            ws.on('message', protectWebSocketMessage(ws, (data: Buffer | string) => {
                let parsed: ClientMessage;
                try {
                    const text = typeof data === 'string' ? data : data.toString('utf-8');
                    parsed = JSON.parse(text) as ClientMessage;
                } catch {
                    getServerLogger().debug({ clientId }, 'WebSocket message parse error');
                    return;
                }
                try {
                    return this.handleClientMessage(client, parsed);
                } catch (err) {
                    getServerLogger().warn({ clientId, err }, 'WebSocket message failed');
                }
            }));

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
     * Publish a server event to the change feed (see {@link onProcessEvent});
     * `process-updated` also goes to every `/ws` client for its browser-control relay.
     */
    broadcastProcessEvent(message: ServerMessage): void {
        if (message.type === 'process-updated' && ['completed', 'cancelled', 'failed', 'cancelling'].includes(message.process.status)) {
            this.browserControl.finishProcess(message.process.workspaceId ?? '', message.process.id);
        }
        const eventWorkspaceId = this.getMessageWorkspaceId(message);
        if (message.type === 'process-updated') {
            const data = JSON.stringify(message);
            for (const client of this.clients) client.send(data);
            this.frontPages?.tell({ all: data });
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
     * Publish a git-changed event (git-info cache invalidation and the change feed).
     */
    broadcastGitChanged(workspaceId: string, trigger: string): void {
        const message: ServerMessage = {
            type: 'git-changed',
            workspaceId,
            trigger,
            timestamp: Date.now(),
        };
        for (const listener of this.gitChangedListeners) {
            try { listener(workspaceId); } catch { /* listener errors are non-fatal */ }
        }
        for (const listener of this.processEventListeners) {
            try { listener(message, workspaceId); } catch { /* listener errors are non-fatal */ }
        }
    }

    /**
     * Tell open pages a background git read found new data. Unlike
     * `broadcastGitChanged` this does not call the git-changed listeners, so it
     * does not invalidate the git-info cache or start another read.
     */
    broadcastGitInfoRefreshed(workspaceId: string): void {
        const message: ServerMessage = {
            type: 'git-changed',
            workspaceId,
            trigger: 'git-info-refresh',
            timestamp: Date.now(),
        };
        for (const listener of this.processEventListeners) {
            try { listener(message, workspaceId); } catch { /* listener errors are non-fatal */ }
        }
    }

    /**
     * Publish a file-scoped event (a file comment change) to the change feed.
     *
     * File paths come from comment storage, not a URL; keep literal percent
     * signs and percent-like sequences in file names unchanged.
     */
    broadcastFileEvent(filePath: string, message: ServerMessage): void {
        const event = { ...message, filePath } as ServerMessage;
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
        this.frontPages?.sockets.closeAll();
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
        }
    }

    /** Idempotent: every disconnect path (close, error, server close) ends here. */
    private disconnectClient(client: WSClient): void {
        this.browserControl.disconnect(client);
        this.dashboardDiscovery.disconnect(client);
        this.clients.delete(client);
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
            message.type === 'page-comment-updated' ||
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
    const askUserCount = openAskUserCount(process);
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
 * - `/ws/browser`         → browserWs (BrowserStreamServer), if provided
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
    rpcWs?: { handleUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): void },
    browserWs?: { handleUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): void },
): void {
    server.on('upgrade', (req, socket: Duplex, head: Buffer) => {
        try {
            parseRequestPath(req.url);
            if (!isWebSocketOriginAllowed(req.headers['origin'])) {
                // Reject cross-origin (non-loopback) browser upgrades before handing
                // off to any ws server. Reply with 403 then destroy the socket.
                socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
                socket.destroy();
                return;
            }
            let url: URL;
            try {
                url = new URL(req.url!, `http://${req.headers.host}`);
            } catch (error) {
                if (error instanceof TypeError) {throw new InvalidRequestAddress();}
                throw error;
            }
            if (url.pathname === '/ws') {
                processWs.handleUpgrade(req, socket, head);
            } else if (url.pathname === '/ws/terminal' && terminalWs) {
                terminalWs.handleUpgrade(req, socket, head);
            } else if (url.pathname === '/ws/language-server' && languageServerWs) {
                languageServerWs.handleUpgrade(req, socket, head);
            } else if (url.pathname === '/ws/rpc' && rpcWs) {
                rpcWs.handleUpgrade(req, socket, head);
            } else if (url.pathname === '/ws/browser' && browserWs) {
                browserWs.handleUpgrade(req, socket, head);
            } else {
                socket.destroy();
            }
        } catch (error) {
            respondToUpgradeError(req, socket, error);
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
