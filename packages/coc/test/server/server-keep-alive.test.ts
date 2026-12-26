/**
 * coc-server sends its calls over connections it keeps, so the server must not
 * close one while a request waits on it.
 */
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { afterEach, expect, it } from 'vitest';
import { createExecutionServer } from '../../src/server/index';

/** Longer than Node keeps an idle connection by default. */
const BUSY_MS = 7_000;
const REQUEST = 'GET /api/health HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n';

let server: Awaited<ReturnType<typeof createExecutionServer>> | undefined;
let dataDir: string | undefined;
afterEach(async () => {
    await server?.close();
    if (dataDir) { fs.rmSync(dataDir, { recursive: true, force: true }); }
});

it('answers a request that waited on a kept connection while the server was busy', async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-keep-alive-'));
    server = await createExecutionServer({ port: 0, host: '127.0.0.1', dataDir, configPath: path.join(dataDir, 'config.yaml') });
    const socket = net.connect(server.port, '127.0.0.1');
    const answer = () => new Promise<string>((resolve, reject) => {
        socket.once('data', data => resolve(String(data)));
        socket.once('error', reject);
        socket.once('close', () => reject(new Error('the server closed the connection')));
    });
    try {
        const first = answer();
        socket.write(REQUEST);
        await first;

        const second = answer();
        // From here the timers run before the server reads.
        setImmediate(() => {
            socket.write(REQUEST);
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, BUSY_MS);
        });
        expect(await second).toMatch(/^HTTP\/1\.1 \d+/);
    } finally {
        socket.destroy();
    }
}, 30_000);
