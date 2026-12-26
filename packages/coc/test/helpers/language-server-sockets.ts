/**
 * A WebSocket end of `/ws/language-server` around coc-native's language server
 * host, for suites that try its rules in this process. coc-server has its own
 * (`rust/server/src/language_servers.rs`).
 *
 * One socket belongs to exactly one workspace and one browser editing session,
 * both taken from the upgrade URL and validated before any process is touched.
 * From then on its messages go to the native {@link LanguageServerHost}, which
 * speaks the protocol; this file only owns the sockets.
 */

import * as http from 'http';
import * as crypto from 'crypto';
import type { Duplex } from 'stream';
import { WebSocketServer, WebSocket } from 'ws';
import type { LanguageServerClient, LanguageServerHost } from '@plusplusoneplusplus/coc-native';
import { getServerLogger } from '../../src/server/logging/server-logger';

/** Exported so a teardown test can identify this interval among all timers. */
export const HEARTBEAT_INTERVAL_MS = 60_000;

/** Minimal workspace lookup; `ProcessStore` satisfies it. */
export interface WorkspaceLookup {
    getWorkspaces(): Promise<{ id: string; rootPath: string }[]>;
}

interface BridgeClient {
    id: string;
    socket: WebSocket;
    host: LanguageServerClient;
    isAlive: boolean;
}

export class LanguageServerWebSocketServer {
    private readonly wss = new WebSocketServer({ noServer: true });
    private readonly clients = new Set<BridgeClient>();
    private heartbeatTimer: ReturnType<typeof setInterval> | null = null;

    constructor(
        private readonly workspaces: WorkspaceLookup,
        private readonly host: LanguageServerHost,
    ) {}

    get clientCount(): number {
        return this.clients.size;
    }

    attach(server: http.Server): void {
        server.on('upgrade', (req, socket, head) => this.handleUpgrade(req, socket, head));
    }

    private handleUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): void {
        this.wss.handleUpgrade(req, socket, head, (ws) => {
            ws.on('error', err => {
                getServerLogger().warn({ err }, 'Language-server WebSocket error');
                ws.terminate();
            });
            void this.onConnection(ws, req).catch(err => {
                getServerLogger().error({ err }, 'Language server WebSocket connection failed');
                ws.close(1011, 'Internal server error');
            });
        });
    }

    /** Drops every socket. The host owns the processes and is not disposed here. */
    closeAll(): void {
        if (this.heartbeatTimer) {
            clearInterval(this.heartbeatTimer);
            this.heartbeatTimer = null;
        }
        for (const client of this.clients) {
            client.host.close();
            try { client.socket.close(1001, 'Server shutting down'); } catch { /* ignore */ }
        }
        this.clients.clear();
        try { this.wss.close(); } catch { /* ignore */ }
    }

    private async onConnection(ws: WebSocket, req: http.IncomingMessage): Promise<void> {
        const refuse = (code: number, message: string, reason = message): void => {
            if (ws.readyState !== WebSocket.OPEN) { return; }
            ws.send(JSON.stringify({ type: 'lsp-error', message }));
            ws.close(code, reason);
        };

        let workspaceId = '';
        let editingSessionId = '';
        try {
            const url = new URL(req.url ?? '', `http://${req.headers.host ?? 'localhost'}`);
            workspaceId = url.searchParams.get('workspaceId') ?? '';
            editingSessionId = url.searchParams.get('editingSessionId') ?? '';
        } catch {
            // Leaves both empty; rejected below.
        }
        if (!workspaceId || !editingSessionId) {
            refuse(4001, 'Missing workspaceId or editingSessionId parameter', 'Missing parameters');
            return;
        }

        // The browser attaches its documents the moment the socket opens, and
        // `ws` drops a message nobody is listening for. Listen now and hold
        // what arrives until the workspace is known, or the attach is lost and
        // the document waits on "connecting…" for good.
        let client: BridgeClient | undefined;
        const early: string[] = [];
        ws.on('message', (raw: Buffer | string) => {
            const text = raw.toString('utf-8');
            if (client) {
                client.host.receive(text);
            } else {
                early.push(text);
            }
        });

        let workspace: { rootPath: string } | undefined;
        try {
            workspace = (await this.workspaces.getWorkspaces()).find((entry) => entry.id === workspaceId);
        } catch {
            refuse(4002, 'Failed to validate workspace');
            return;
        }
        if (!workspace) {
            refuse(4001, 'Unknown workspace');
            return;
        }
        if (ws.readyState !== WebSocket.OPEN) { return; }

        const id = crypto.randomUUID();
        const connected: BridgeClient = {
            id,
            socket: ws,
            host: this.host.connect(
                { id, workspaceId, workspaceRoot: workspace.rootPath, editingSessionId },
                (text) => { if (ws.readyState === WebSocket.OPEN) { ws.send(text); } },
            ),
            isAlive: true,
        };
        client = connected;
        this.clients.add(connected);
        getServerLogger().info({ clientId: id, workspaceId }, 'Language-server WebSocket connected');

        ws.on('pong', () => { connected.isAlive = true; });
        ws.on('close', () => { this.dropClient(connected); });
        ws.send(JSON.stringify({ type: 'lsp-welcome', clientId: id, workspaceId, editingSessionId }));
        for (const text of early.splice(0)) {
            connected.host.receive(text);
        }
        this.startHeartbeat();
    }

    private dropClient(client: BridgeClient): void {
        if (this.clients.delete(client)) {
            client.host.close();
        }
    }

    private startHeartbeat(): void {
        if (this.heartbeatTimer) { return; }
        this.heartbeatTimer = setInterval(() => {
            for (const client of [...this.clients]) {
                if (!client.isAlive) {
                    this.dropClient(client);
                    try { client.socket.terminate(); } catch { /* ignore */ }
                    continue;
                }
                client.isAlive = false;
                try { client.socket.ping(); } catch { /* ignore */ }
            }
        }, HEARTBEAT_INTERVAL_MS);
        this.heartbeatTimer.unref?.();
    }
}
