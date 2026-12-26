import type * as http from 'http';
import type { Duplex } from 'stream';
import { WebSocketServer } from 'ws';
import { getServerLogger } from '../logging/server-logger';
import { needsRustServer } from '../shared/needs-rust-server';
import type { TerminalServerMessage } from './types';

/** `/ws/terminal` of a Node server without coc-server: says what is missing, then closes. */
export function createMissingTerminalSockets() {
    const sockets = new WebSocketServer({ noServer: true });
    return {
        handleUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): void {
            sockets.handleUpgrade(req, socket, head, ws => {
                ws.on('error', err => {
                    getServerLogger().warn({ err }, 'Terminal WebSocket error');
                    ws.terminate();
                });
                const message: TerminalServerMessage = { type: 'terminal-error', sessionId: null, message: needsRustServer('Terminals need').rawMessage };
                ws.send(JSON.stringify(message));
                ws.close(4001, 'Terminals need coc-server');
            });
        },
        closeAll(): void { sockets.close(); },
    };
}
