/**
 * Closing ends every connection, also one made while the server was still
 * starting: coc-server connects as soon as the port answers and keeps its
 * connections, so one that is missed holds up the stop for both.
 */
import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { afterEach, expect, it, vi } from 'vitest';
import { createExecutionServer } from '../../src/server/index';
import { PeerChannel, type PeerChannelNative } from '../../src/server/peers/peer-channel';

afterEach(() => { vi.restoreAllMocks(); });

it('closes with a connection open that was there before the start was over', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-close-'));
    let early: net.Socket | undefined;
    const listen = http.Server.prototype.listen;
    vi.spyOn(http.Server.prototype, 'listen').mockImplementation(function (this: http.Server, ...args: unknown[]) {
        const ready = args.pop() as () => void;
        return listen.call(this, ...args as [], () => {
            early ??= net.connect((this.address() as net.AddressInfo).port, '127.0.0.1');
            // The start goes on once the server has the connection.
            this.once('connection', () => setImmediate(ready));
        });
    });
    const server = await createExecutionServer({ port: 0, host: '127.0.0.1', dataDir, queue: { autoStart: false } } as Parameters<typeof createExecutionServer>[0]);
    try {
        early!.on('error', () => undefined);
        const closed = server.close().then(() => 'closed');
        expect(await Promise.race([closed, new Promise(resolve => setTimeout(() => resolve('still open'), 4_000))])).toBe('closed');
    } finally {
        early?.destroy();
        fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
}, 30_000);

it('closes the native peer store before server close resolves', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-close-peer-'));
    const closePeer = vi.spyOn(PeerChannel.prototype, 'close');
    const server = await createExecutionServer({ port: 0, host: '127.0.0.1', dataDir, queue: { autoStart: false } });
    try {
        await server.close();
        expect(closePeer).toHaveBeenCalledOnce();
        const peer = closePeer.mock.instances[0];
        const native = Reflect.get(peer, 'native') as PeerChannelNative;
        await expect(native.send('remote', 'test', '{}')).rejects.toThrow();
        const db = path.join(dataDir, 'peer-channel.db');
        fs.renameSync(db, `${db}.closed`);
        await peer.close();
    } finally {
        fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
}, 30_000);
