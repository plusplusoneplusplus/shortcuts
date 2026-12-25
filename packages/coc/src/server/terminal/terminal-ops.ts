/**
 * Terminal session management, served over ServerService (ListTerminals,
 * DeleteTerminal, RestartTerminal in rpc/server-service.ts). coc-server runs
 * the terminals (front-terminals.ts); a Node server without one has none.
 */

import type * as http from 'http';
import type { Duplex } from 'stream';
import { WebSocketServer } from 'ws';
import { getServerLogger } from '../logging/server-logger';
import { needsRustServer } from '../shared/needs-rust-server';
import type { TerminalServerMessage, TerminalSessionInfo } from './types';

export class TerminalOpError extends Error {
    constructor(readonly kind: 'not-found' | 'running', message: string) {
        super(message);
    }
}

export interface TerminalRestart {
    session: TerminalSessionInfo;
    /** Set when the recorded directory was gone and the repo root was used. */
    notice?: string;
}

export interface TerminalOps {
    /** Every session of the repo, live and exited; none while terminals are off. */
    list(repoId: string): Promise<TerminalSessionInfo[]>;
    delete(repoId: string, sessionId: string): Promise<void>;
    restart(repoId: string, sessionId: string): Promise<TerminalRestart>;
    /** Whether the repo, registered or not, has any session. */
    hasAny(repoId: string): Promise<boolean>;
}

const refusal = () => needsRustServer('Terminals need');

/** The operations of a Node server without coc-server: each says what is missing. */
export function createMissingTerminalOps(): TerminalOps {
    const refuse = async () => { throw refusal(); };
    return { list: refuse, delete: refuse, restart: refuse, hasAny: async () => false };
}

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
                const message: TerminalServerMessage = { type: 'terminal-error', sessionId: null, message: refusal().rawMessage };
                ws.send(JSON.stringify(message));
                ws.close(4001, 'Terminals need coc-server');
            });
        },
        closeAll(): void { sockets.close(); },
    };
}
