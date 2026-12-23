/**
 * The handlers features register for the server-to-server event channel,
 * by event type. Both ends of the channel run received events through
 * them: `PeerChannel` when this process keeps the channel, and
 * `FrontPeerChannel` when `coc-server` keeps it and asks this process to run
 * each event.
 */

import type { NativeDeadPeerEvent } from '@plusplusoneplusplus/coc-native';
import { getServerLogger } from '../logging/server-logger';
import type { PeerHandler } from './peer-channel';

/** A received event as the channel hands it over. */
export interface ReceivedPeerEvent {
    id: string;
    type: string;
    payloadJson: string;
    createdAt: string;
}

export function parsePeerJson(json: string): unknown {
    if (!json) {return undefined;}
    try {
        return JSON.parse(json);
    } catch {
        return json;
    }
}

export class PeerHandlers {
    private readonly handlers = new Map<string, PeerHandler>();
    private readonly givenUpListeners = new Map<string, (event: NativeDeadPeerEvent) => Promise<void> | void>();
    private readonly unknownTypes = new Set<string>();

    /** Handle `type`; one handler per type. */
    public on<T>(type: string, handler: PeerHandler<T>): void {
        if (this.handlers.has(type)) {throw new Error(`A handler for peer event "${type}" is already registered`);}
        this.handlers.set(type, handler as PeerHandler);
    }

    /** Called for each event of `type` this server gave up delivering, after 24 hours; one listener per type. */
    public onGivenUp(type: string, listener: (event: NativeDeadPeerEvent) => Promise<void> | void): void {
        if (this.givenUpListeners.has(type)) {throw new Error(`A listener for given-up "${type}" events is already registered`);}
        this.givenUpListeners.set(type, listener);
    }

    /** Logs an event given up and tells its listener; a failing listener must not hide the rest of its batch. */
    public async givenUp(event: NativeDeadPeerEvent): Promise<void> {
        const log = getServerLogger().child({ component: 'peer-channel' });
        log.warn({ peer: event.peer, id: event.id, type: event.type, reason: event.reason }, 'Gave up delivering an event');
        try {
            await this.givenUpListeners.get(event.type)?.(event);
        } catch (error) {
            log.error({ err: error, id: event.id, type: event.type }, 'Could not handle an undelivered event');
        }
    }

    /** Run the handler for one event; resolves with its result as JSON. A thrown error leaves the event to be sent again. */
    public async dispatch(sender: string, event: ReceivedPeerEvent, dialedIn: boolean): Promise<string | undefined> {
        const handler = this.handlers.get(event.type);
        if (!handler) {
            // Acked as handled, so a newer sender never blocks this server.
            if (!this.unknownTypes.has(event.type)) {
                this.unknownTypes.add(event.type);
                getServerLogger().child({ component: 'peer-channel' }).info({ type: event.type, from: sender }, 'No handler for peer event type; dropping');
            }
            return undefined;
        }
        const result = await handler({ id: event.id, type: event.type, payload: parsePeerJson(event.payloadJson), from: sender, createdAt: event.createdAt, dialedIn });
        return result === undefined ? undefined : JSON.stringify(result);
    }
}
