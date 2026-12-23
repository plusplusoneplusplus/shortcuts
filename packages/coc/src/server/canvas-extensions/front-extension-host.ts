/**
 * One canvas extension run by `coc-server`
 * (`COC_STORE_OWNER_CANVAS_EXTENSIONS=server`,
 * `rust/server/src/canvas_extensions.rs` in coc-native): the addon's host over
 * the internal channel. Its events come as a stream, and what it is told goes
 * as calls, one after the other so they keep their order.
 */
import { randomUUID } from 'crypto';
import { internalChannel, type InternalChannelClient, type StartCanvasExtensionChild } from '@plusplusoneplusplus/coc-native';

const STOPPED = 'Canvas extension stopped';
const NOT_RUNNING = 'Canvas extension is not running';

type Event = Parameters<Parameters<StartCanvasExtensionChild>[1]>[0];

export function createFrontExtensionChild(channel: Pick<InternalChannelClient, 'call' | 'stream'> = internalChannel()): StartCanvasExtensionChild {
    return (start, onEvent) => {
        const host = randomUUID();
        const closing = new AbortController();
        /** The requests that wait for a reply, by id. */
        const requests = new Map<number, string>();
        const commands: object[] = [];
        let started = false;
        let settled = false;
        let sending = false;
        let running = true;
        let over = false;

        const reply = (id: number, op: string, message: string) => onEvent(op === 'dispose'
            ? { kind: 'reply', id, text: 'null' } : { kind: 'reply', id, error: JSON.stringify({ message }) });

        /** The extension is gone, or out of reach, which ends it too. */
        const end = (message: string) => {
            if (over) {return;}
            over = true;
            running = false;
            closing.abort();
            if (!settled) {onEvent({ kind: 'startFailed', error: message });}
            for (const [id, op] of requests) {reply(id, op, message);}
            requests.clear();
        };

        const flush = async () => {
            if (!started || sending) {return;}
            sending = true;
            try {
                while (!over && commands.length > 0) {
                    if (!await channel.call<boolean>('canvas_extensions', 'tell', { host, commands: commands.splice(0) })) {end(STOPPED);}
                }
            } catch (error) {
                end(error instanceof Error ? error.message : String(error));
            } finally {
                sending = false;
            }
        };
        const tell = (command: object) => {
            if (over) {return;}
            commands.push(command);
            void flush();
        };

        const onLine = (line: unknown) => {
            const event = line as Event;
            if (over || event.kind === 'ping') {return;}
            if (event.kind === 'started') {
                started = true;
                void flush();
                return;
            }
            if (event.kind === 'stopped') {running = false;}
            if (event.kind === 'joined' || event.kind === 'startFailed') {settled = true;}
            const op = event.kind === 'reply' ? requests.get(event.id!) : undefined;
            if (op) {requests.delete(event.id!);}
            onEvent(event);
            if (op === 'dispose' || event.kind === 'startFailed') {end(STOPPED);}
        };
        channel.stream('canvas_extensions', 'run', { host, ...start }, onLine, closing.signal).then(
            () => end(STOPPED),
            error => end(error instanceof Error ? error.message : String(error)),
        );

        return {
            get running() { return running; },
            request(id, op, params) {
                if (op === 'dispose') {running = false;}
                if (over) {
                    queueMicrotask(() => reply(id, op, NOT_RUNNING));
                    return;
                }
                requests.set(id, op);
                tell({ do: 'request', id, op, params });
            },
            cancel(id) { tell({ do: 'cancel', id }); },
            answer(id, result, error) { tell({ do: 'answer', id, result, error }); },
            output(event, snapshot) { tell({ do: 'output', event, snapshot }); },
            cancelScripts() { tell({ do: 'cancelScripts' }); },
        };
    };
}
