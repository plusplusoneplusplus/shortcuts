import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync, spawn } from 'child_process';
import { once } from 'events';
import { WebSocket } from 'ws';
import { describe, expect, it } from 'vitest';
import { createCocClient, createCocTransport, ProjectService } from '@plusplusoneplusplus/coc-api';
import { createExecutionServer } from '../../src/server/index';
import { damagedFrames, invalidAddresses, rawRequest, resetUpgrade, sendDamagedFrame } from '../server/request-address-fixture';
import { rustFrontUnavailable, startRustFront } from './targets';

async function startNodeServer(dataDir: string): Promise<{ url: string; close(): Promise<void> }> {
    // Use built Node code: Vitest cannot load the terminal's dynamic require.
    const child = spawn(process.execPath, ['-e', `
        const { createExecutionServer } = require(process.argv[1]);
        createExecutionServer({
            port: 0, host: '127.0.0.1', dataDir: process.argv[2], queue: { autoStart: false },
            fileConfig: {
                queue: { autoStart: false }, terminal: { enabled: true },
                skills: { autoUpdate: false, defaultSkills: [] },
            },
        }).then(server => {
            process.on('SIGTERM', () => {
                server.close().then(() => process.exit(0), error => { console.error(error); process.exit(1); });
            });
            process.send({ url: server.url });
        }).catch(error => { console.error(error); process.exit(1); });
    `, path.resolve(__dirname, '../../dist/server'), dataDir], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    let output = '';
    child.stdout!.on('data', chunk => { output += chunk.toString(); });
    child.stderr!.on('data', chunk => { output += chunk.toString(); });
    const exited = new Promise<void>(resolve => child.once('close', () => resolve()));
    async function close(): Promise<void> {
        child.kill('SIGTERM');
        const timer = setTimeout(() => child.kill('SIGKILL'), 15_000);
        try {
            await exited;
        } finally {
            clearTimeout(timer);
        }
    }
    try {
        const url = await new Promise<string>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error(`Node server startup timed out:\n${output}`)), 60_000);
            const finish = (action: () => void) => { clearTimeout(timer); action(); };
            child.once('error', error => finish(() => reject(error)));
            child.once('exit', (code, signal) => finish(() => reject(new Error(`Node server exited (${code ?? signal}):\n${output}`))));
            child.once('message', message => {
                if (typeof message === 'object' && message !== null && 'url' in message && typeof message.url === 'string') {
                    finish(() => resolve(message.url));
                } else {
                    finish(() => reject(new Error('Invalid Node server readiness message')));
                }
            });
        });
        return { url, close };
    } catch (error) {
        await close();
        throw error;
    }
}

async function checkAddresses(url: string): Promise<void> {
    for (const [target, upgrade] of invalidAddresses) {
        const result = await rawRequest(url, target, upgrade);
        expect([400, 404], `${target} ${upgrade ? 'upgrade' : 'HTTP'}`).toContain(result.status);
        const health = await rawRequest(url, '/api/health');
        expect(health.status, `health after ${target}`).toBe(200);
        expect(JSON.parse(health.body).status).toBe('ok');
    }
    for (const [target, headers] of [
        ['/%ZZ', {}],
        ['/ws', { Origin: 'https://example.invalid' }],
        [`/remote/${encodeURIComponent('https://unregistered.invalid')}/ws`, {}],
    ] as const) {
        for (let attempt = 0; attempt < 15; attempt++) {
            await resetUpgrade(url, target, headers);
            expect((await rawRequest(url, '/api/health')).status, `health after resetting ${target}`).toBe(200);
        }
    }
}

async function checkFrames(url: string): Promise<void> {
    for (const target of ['/ws/terminal', '/ws/language-server']) {
        for (const query of ['', '?workspaceId=missing&editingSessionId=missing']) {
            for (const [name, frame] of damagedFrames) {
                await sendDamagedFrame(url, target + query, frame);
                expect((await rawRequest(url, '/api/health')).status, `health after ${name} on ${target}${query}`).toBe(200);
            }
        }
    }
}

async function checkTerminalMessages(url: string, dataDir: string): Promise<void> {
    const rootPath = path.join(dataDir, 'terminal-workspace');
    fs.mkdirSync(rootPath);
    execFileSync('git', ['init', '-q', rootPath]);
    const projects = createCocClient(ProjectService, createCocTransport({ baseUrl: url }));
    const { repo } = await projects.createRepo({ rootPath, name: 'Terminal message test' });
    expect(repo?.id).toBeTruthy();
    const socket = new WebSocket(`${url.replace(/^http/, 'ws')}/ws/terminal?workspaceId=${encodeURIComponent(repo!.id)}`);
    try {
        await once(socket, 'open');
        const messages = [
            null,
            ...['terminal-attach', 'terminal-close'].flatMap(type => [
                { type }, { type, sessionId: null }, { type, sessionId: {} },
            ]),
        ];
        for (const message of messages) {
            const response = once(socket, 'message');
            socket.send(JSON.stringify(message));
            const [data] = await response;
            expect(JSON.parse(String(data))).toEqual({
                type: 'terminal-error', sessionId: null, message: 'Invalid terminal message',
            });
            expect(socket.readyState).toBe(WebSocket.OPEN);
            expect((await rawRequest(url, '/api/health')).status, `health after ${JSON.stringify(message)}`).toBe(200);
        }
        const response = once(socket, 'message');
        socket.send(JSON.stringify({ type: 'terminal-attach', sessionId: 'missing' }));
        const [data] = await response;
        expect(JSON.parse(String(data))).toMatchObject({ type: 'terminal-error', message: 'Terminal session not found' });
    } finally {
        socket.terminate();
    }
}

describe('malformed addresses on real servers', () => {
    it('rejects them on a fresh Node server without stopping it', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-invalid-address-'));
        const server = await createExecutionServer({
            port: 0, host: '127.0.0.1', dataDir: dir, queue: { autoStart: false },
            fileConfig: { queue: { autoStart: false }, terminal: { enabled: false }, skills: { autoUpdate: false, defaultSkills: [] } },
        } as Parameters<typeof createExecutionServer>[0]);
        try {
            await checkAddresses(server.url);
            const bad = await rawRequest(server.url, '/%ZZ');
            expect(JSON.parse(bad.body).error).toBe('Invalid request address');
            expect((await rawRequest(server.url, '/ws', true, '[')).status).toBe(400);
            expect((await rawRequest(server.url, '/api/health')).status).toBe(200);
        } finally {
            await server.close();
            fs.rmSync(dir, { recursive: true, force: true });
        }
    }, 120_000);

    const why = rustFrontUnavailable();
    it.skipIf(why !== undefined)(`survives resets and damaged frames in a built Node process${why ? ` [${why}]` : ''}`, async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-invalid-frame-'));
        let server: Awaited<ReturnType<typeof startNodeServer>> | undefined;
        try {
            server = await startNodeServer(dir);
            await checkAddresses(server.url);
            await checkFrames(server.url);
            await checkTerminalMessages(server.url, dir);
        } finally {
            await server?.close();
            fs.rmSync(dir, { recursive: true, force: true });
        }
    }, 120_000);

    it.skipIf(why !== undefined)(`rejects them through coc-server without stopping Node${why ? ` [${why}]` : ''}`, async () => {
        const front = await startRustFront('127.0.0.1', {}, true);
        try {
            await checkAddresses(front.url);
            await checkFrames(front.url);
            await checkTerminalMessages(front.url, front.dataDir);
        } finally {
            await front.close();
        }
    }, 120_000);
});
