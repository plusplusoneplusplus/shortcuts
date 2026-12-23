/**
 * WebSockets that `coc-server` serves, but that this server let in: it checks
 * their origin and the phone's access, then hands them on over the internal
 * channel.
 */
import type * as http from 'http';
import type { Duplex } from 'stream';
import { internalChannel, type InternalChannelClient } from '@plusplusoneplusplus/coc-native';

export function createFrontSockets(route: string, channel: Pick<InternalChannelClient, 'upgrade'> = internalChannel()) {
    const sockets = new Set<Duplex>();
    return {
        handleUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): void {
            sockets.add(socket);
            socket.on('close', () => { sockets.delete(socket); });
            channel.upgrade(route, req, socket, head);
        },
        closeAll(): void {
            for (const socket of sockets) {socket.destroy();}
        },
    };
}
