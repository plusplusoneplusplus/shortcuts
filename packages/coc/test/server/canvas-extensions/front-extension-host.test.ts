import { describe, expect, it, vi } from 'vitest';
import type { InternalChannelClient, StartCanvasExtensionChild } from '@plusplusoneplusplus/coc-native';
import { createFrontExtensionChild } from '../../../src/server/canvas-extensions/front-extension-host';

type Start = Parameters<StartCanvasExtensionChild>[0];

function setup() {
    let line!: (line: unknown) => void;
    let finish!: () => void;
    let fail!: (error: Error) => void;
    let signal!: AbortSignal;
    const call = vi.fn(async (_store: string, _op: string, _body: unknown): Promise<unknown> => true);
    const stream = vi.fn((_store: string, _op: string, _body: unknown, onLine: typeof line, abort: AbortSignal) => {
        [line, signal] = [onLine, abort];
        return new Promise<void>((resolve, reject) => { [finish, fail] = [resolve, reject]; });
    });
    const events: Record<string, unknown>[] = [];
    const child = createFrontExtensionChild({ call, stream } as unknown as InternalChannelClient)(
        { command: 'node' } as Start, event => events.push({ ...event }));
    const told = () => call.mock.calls.flatMap(([, , body]) => (body as { commands: { do: string; id?: number }[] }).commands);
    return { child, call, stream, events, told, line: (value: unknown) => line(value), finish: () => finish(),
        fail: (error: Error) => fail(error), signal: () => signal };
}
const settle = () => new Promise(resolve => setImmediate(resolve));

describe('a canvas extension run by coc-server', () => {
    it('tells the host nothing before it started, then everything in order', async () => {
        const front = setup();
        expect(front.stream).toHaveBeenCalledWith('canvas_extensions', 'run',
            expect.objectContaining({ command: 'node', host: expect.any(String) }), expect.any(Function), expect.any(AbortSignal));
        front.child.request(1, 'open', '{}');
        front.child.cancel(1);
        await settle();
        expect(front.call).not.toHaveBeenCalled();

        let release!: (value: boolean) => void;
        front.call.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
        front.line({ kind: 'started' });
        front.child.output('session.idle', undefined);
        front.child.cancelScripts();
        expect(front.call).toHaveBeenCalledOnce();
        release(true);
        await settle();
        expect(front.told().map(command => command.do)).toEqual(['request', 'cancel', 'output', 'cancelScripts']);
        expect(front.events).toEqual([]);
    });

    it('fails the start when coc-server cannot be reached', async () => {
        const front = setup();
        front.fail(new Error('coc-server is gone'));
        await settle();
        expect(front.events).toEqual([{ kind: 'startFailed', error: 'coc-server is gone' }]);
        expect(front.child.running).toBe(false);
    });

    it('fails what still waits when the stream ends, and refuses what comes after', async () => {
        const front = setup();
        front.line({ kind: 'started' });
        front.line({ kind: 'joined', text: '{}' });
        front.child.request(1, 'open', '{}');
        front.child.request(2, 'dispose', '{}');
        front.finish();
        await settle();
        front.child.request(3, 'invoke', '{}');
        front.child.request(4, 'dispose', '{}');
        await settle();
        expect(front.events.slice(1)).toEqual([
            { kind: 'reply', id: 1, error: JSON.stringify({ message: 'Canvas extension stopped' }) },
            { kind: 'reply', id: 2, text: 'null' },
            { kind: 'reply', id: 3, error: JSON.stringify({ message: 'Canvas extension is not running' }) },
            { kind: 'reply', id: 4, text: 'null' },
        ]);
    });

    it('lets go of the stream once the extension was disposed', async () => {
        const front = setup();
        front.line({ kind: 'started' });
        front.line({ kind: 'joined', text: '{}' });
        expect(front.child.running).toBe(true);
        front.child.request(1, 'dispose', '{}');
        expect(front.child.running).toBe(false);
        front.line({ kind: 'stopped' });
        expect(front.signal().aborted).toBe(false);
        front.line({ kind: 'reply', id: 1, text: 'null' });
        expect(front.signal().aborted).toBe(true);
        expect(front.events.at(-1)).toEqual({ kind: 'reply', id: 1, text: 'null' });
    });

    it('ends when the host is unknown to coc-server', async () => {
        const front = setup();
        front.line({ kind: 'started' });
        front.line({ kind: 'joined', text: '{}' });
        front.call.mockResolvedValueOnce(false);
        front.child.request(1, 'open', '{}');
        await settle();
        expect(front.events.at(-1)).toMatchObject({ kind: 'reply', id: 1, error: expect.stringContaining('stopped') });
        expect(front.signal().aborted).toBe(true);
    });
});
