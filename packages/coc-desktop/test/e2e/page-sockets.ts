import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import { BrowserControlRelay, type BrowserRelayClient } from '../../../coc/test/helpers/live-browser-relay';

/**
 * The dashboard's `/ws` with the browser relay of coc-native behind it, for
 * fixtures that serve a page themselves. coc-server has its own
 * (`rust/server/src/page_sockets.rs`), with the same relay.
 */
export class PageSockets {
    readonly browserControl = new BrowserControlRelay();
    private readonly server: WebSocketServer;

    constructor(server: Server) {
        this.server = new WebSocketServer({ server, path: '/ws' });
        this.server.on('connection', socket => {
            const client: BrowserRelayClient = {
                id: randomUUID(),
                send: data => { if (socket.readyState === WebSocket.OPEN) socket.send(data); },
                close: () => { socket.close(); },
            };
            client.send(JSON.stringify({ type: 'welcome', clientId: client.id, timestamp: Date.now() }));
            socket.on('message', data => { this.received(client, JSON.parse(String(data))); });
            socket.on('close', () => { this.browserControl.disconnect(client); });
        });
    }

    tell(message: object): void {
        for (const socket of this.server.clients) socket.send(JSON.stringify(message));
    }

    closeAll(): void {
        for (const socket of this.server.clients) socket.terminate();
        this.server.close();
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    private received(client: BrowserRelayClient, message: any): void {
        const relay = this.browserControl;
        switch (message.type) {
            case 'browser-capability': return relay.advertise(client, message.workspaceId, message.focused, message.background, message.humanTakeoverSupported);
            case 'browser-capability-clear': return relay.clear(client, message.background);
            case 'browser-takeover-state': return relay.takeoverState(client, message.state);
            case 'browser-command-result': return relay.reply(client, message.reply);
            case 'browser-command-waiting': return relay.waiting(client, message.id, message.waiting);
            case 'browser-navigation-check': return relay.navigationCheck(client, message);
            case 'browser-navigation-answer': return relay.navigationAnswer(client, message.checkId, message.answer);
            case 'ping': return client.send(JSON.stringify({ type: 'pong' }));
        }
    }
}
