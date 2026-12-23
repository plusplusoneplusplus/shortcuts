import * as net from 'net';

export async function rawRequest(baseUrl: string, target: string, upgrade = false, host = 'localhost'): Promise<{ status: number; body: string }> {
    const port = Number(new URL(baseUrl).port);
    if (port === 4000 || port === 4001) {throw new Error(`Refusing to test port ${port}`);}
    return new Promise((resolve, reject) => {
        const socket = net.connect(port, '127.0.0.1');
        let response = '';
        socket.setTimeout(5000, () => socket.destroy(new Error(`request ${target} timed out after response: ${response}`)));
        socket.on('error', reject);
        socket.on('connect', () => socket.write(
            `GET ${target} HTTP/1.1\r\nHost: ${host}\r\nConnection: ${upgrade ? 'Upgrade' : 'close'}\r\n${upgrade ? 'Upgrade: websocket\r\n' : ''}\r\n`,
        ));
        const finish = () => {
            const status = /^HTTP\/1\.[01] (\d{3})/.exec(response);
            if (!status) {reject(new Error(`No HTTP response: ${response}`)); return;}
            socket.destroy();
            resolve({ status: Number(status[1]), body: response.split('\r\n\r\n').slice(1).join('\r\n\r\n') });
        };
        socket.on('data', chunk => {
            response += chunk.toString();
            const end = response.indexOf('\r\n\r\n');
            if (end < 0) {return;}
            const length = /\r\ncontent-length:\s*(\d+)/i.exec(response.slice(0, end));
            if (length && Buffer.byteLength(response.slice(end + 4)) >= Number(length[1])) {finish();}
        });
        socket.on('end', finish);
    });
}

export const invalidAddresses: Array<[string, boolean]> = [
    ['/%ZZ', false],
    ['/api/workspaces/%ZZ/info', false],
    ['/static/%ZZ.js', false],
    ['/%00', false],
    ['/static/%00.txt', false],
    ['/%E0%A4%A', false],
    ['http://[', false],
    ['/ws/%ZZ', true],
    ['/ws/%00', true],
    ['http://[', true],
];

function upgradeRequest(target: string, headers: Record<string, string> = {}): string {
    return `GET ${target} HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n${
        Object.entries(headers).map(([name, value]) => `${name}: ${value}\r\n`).join('')
    }\r\n`;
}

function testSocket(baseUrl: string): net.Socket {
    const port = Number(new URL(baseUrl).port);
    if (port === 4000 || port === 4001) {throw new Error(`Refusing to test port ${port}`);}
    return net.connect(port, '127.0.0.1');
}

export async function resetUpgrade(baseUrl: string, target: string, headers?: Record<string, string>): Promise<void> {
    return new Promise((resolve, reject) => {
        const socket = testSocket(baseUrl);
        socket.setTimeout(5000, () => socket.destroy(new Error('Upgrade reset timed out')));
        socket.on('error', error => {
            if (!['ECONNRESET', 'EPIPE'].includes((error as NodeJS.ErrnoException).code ?? '')) {reject(error);}
        });
        socket.on('close', () => resolve());
        socket.on('connect', () => {
            socket.write(upgradeRequest(target, headers), () => socket.resetAndDestroy());
        });
    });
}

export const damagedFrames: Array<[string, Buffer]> = [
    ['invalid UTF-8', Buffer.from([0x81, 0x82, 0, 0, 0, 0, 0xff, 0xfe])],
    ['reserved bits', Buffer.from([0xf1, 0x81, 0, 0, 0, 0, 0x78])],
    ['unmasked frame', Buffer.from([0x81, 0x01, 0x78])],
    ['reserved opcode', Buffer.from([0x85, 0x81, 0, 0, 0, 0, 0x78])],
];

/** Send the frame with the handshake so it can arrive before workspace validation. */
export async function sendDamagedFrame(baseUrl: string, target: string, frame: Buffer): Promise<void> {
    return new Promise((resolve, reject) => {
        const socket = testSocket(baseUrl);
        let response = Buffer.alloc(0);
        socket.setTimeout(5000, () => socket.destroy(new Error(`Damaged frame on ${target} did not close`)));
        socket.on('error', reject);
        socket.on('connect', () => socket.write(Buffer.concat([Buffer.from(upgradeRequest(target)), frame])));
        socket.on('data', chunk => {
            response = Buffer.concat([response, chunk]);
            const end = response.indexOf('\r\n\r\n');
            if (end < 0) {return;}
            // Acknowledge a protocol close instead of waiting for ws's close timeout.
            if ((response[end + 4] & 0x0f) === 8) {socket.end();}
        });
        socket.on('close', () => {
            if (!response.toString().startsWith('HTTP/1.1 101 ')) {
                reject(new Error(`WebSocket handshake failed on ${target}: ${response.toString()}`));
                return;
            }
            resolve();
        });
    });
}
