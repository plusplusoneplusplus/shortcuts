import type { WebSocket } from 'ws';
import { getServerLogger } from '../logging/server-logger';

/** EventEmitter does not catch throws or rejected promises from message listeners. */
export function protectWebSocketMessage<Args extends unknown[]>(
    socket: WebSocket,
    handler: (...args: Args) => void | Promise<void>,
): (...args: Args) => void {
    const fail = (err: unknown) => {
        getServerLogger().error({ err }, 'WebSocket message handler error');
        socket.close(1011, 'Internal server error');
    };
    return (...args) => {
        try {
            Promise.resolve(handler(...args)).catch(fail);
        } catch (error) {
            fail(error);
        }
    };
}
