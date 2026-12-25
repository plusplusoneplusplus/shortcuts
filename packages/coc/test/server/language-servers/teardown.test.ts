/**
 * What is left running after language support goes away.
 *
 * The rest of the server suites prove behavior while things are up; this one
 * proves the opposite end — closing every document, removing a workspace and
 * shutting CoC down each leave no process, timer, listener or pending request
 * behind. Every case runs real fixture processes and watches their real pids
 * disappear, because a session object the host has forgotten says nothing
 * about the child process it started.
 */

import { LanguageServerHost, writeLanguageServerConfig, type LanguageServerDefinition } from '@plusplusoneplusplus/coc-native';
import { describe, it, expect, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as http from 'http';
import { AddressInfo } from 'net';
import { WebSocket } from 'ws';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { createExecutionServer } from '../../../src/server/index';
import { LanguageServerWebSocketServer, HEARTBEAT_INTERVAL_MS } from '../../../src/server/language-servers/ws-bridge';
import { attachWebSocketUpgradeHandler, ProcessWebSocketServer } from '../../../src/server/streaming/websocket';
import { echoDefinition as fixtureDefinition, FIXTURE_SERVER, HostHarness, waitFor, type HostClient, type Message } from './host-harness';
import { safeRm } from '../../helpers/safe-rm';
import { isWorkspaceWireRequest, workspaceRequest } from '../../helpers/workspace-rpc-request';

const cleanups: (() => Promise<void> | void)[] = [];
const tempDirs: string[] = [];
/** Pids the fixtures reported, so a failing case cannot leak a process. */
const spawned: number[] = [];

afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) {
        await cleanup();
    }
    vi.restoreAllMocks();
    for (const pid of spawned.splice(0)) {
        if (isRunning(pid)) {
            try {
                process.kill(pid, 'SIGKILL');
            } catch {
                // Already gone between the check and the signal.
            }
        }
    }
    for (const dir of tempDirs.splice(0)) {
        await safeRm(dir);
    }
});

function tempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
}

/**
 * A definition whose process writes its pid where the test can find it.
 * `--stubborn` additionally makes it refuse `exit`, a closed stdin and
 * SIGTERM, which is the only way to exercise the escalation path.
 */
function echoDefinition(
    pidFile: string,
    overrides: Partial<LanguageServerDefinition> = {},
    extraArgs: string[] = [],
): LanguageServerDefinition {
    return fixtureDefinition({ args: [FIXTURE_SERVER, '--pid-file', pidFile, ...extraArgs], ...overrides });
}

function isRunning(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
}

/** The pid the fixture wrote, once it is up. */
async function readPid(pidFile: string): Promise<number> {
    await waitFor(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').trim().length > 0, 'the pid file');
    const pid = Number.parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10);
    expect(Number.isInteger(pid)).toBe(true);
    spawned.push(pid);
    return pid;
}

function pidPath(): string {
    return path.join(tempDir('coc-lsp-teardown-pid-'), 'server.pid');
}

// ============================================================================
// The host
// ============================================================================

describe('LanguageServerHost teardown', () => {
    function createHarness(options?: ConstructorParameters<typeof HostHarness>[0]): HostHarness {
        const harness = new HostHarness(options);
        cleanups.push(() => harness.dispose());
        return harness;
    }

    /** One workspace with one document attached and its server up. */
    async function running(harness: HostHarness, definition: LanguageServerDefinition, workspaceId = 'ws-a'): Promise<{ client: HostClient; attachment: Message }> {
        harness.configure(workspaceId, [definition]);
        const client = harness.connect(workspaceId, harness.tempDir());
        const attachment = await client.attach('notes.txt');
        await client.status(attachment, 'ready');
        return { client, attachment };
    }

    // Regression: stopping used to send SIGTERM and return without waiting, so
    // a server that traps the signal outlived the CoC process that started it.
    it('kills a server that ignores shutdown, a closed stdin and SIGTERM', async () => {
        const pidFile = pidPath();
        // The host also gives up on a killed process after this long, and a busy
        // machine can take over 100 ms to report that it is gone.
        const harness = createHarness({ killGraceMs: 1_000 });
        await running(harness, echoDefinition(pidFile, {}, ['--stubborn']));
        const pid = await readPid(pidFile);

        await harness.host.dispose();

        expect(isRunning(pid)).toBe(false);
    });

    it('stops the process once the last document releases the session', async () => {
        const pidFile = pidPath();
        const harness = createHarness({ idleTimeoutMs: 30 });
        const { client, attachment } = await running(harness, echoDefinition(pidFile));
        const pid = await readPid(pidFile);

        client.detach(attachment);

        await waitFor(async () => (await harness.host.listStates())[0].status === 'disabled', 'the idle session to stop');
        expect(isRunning(pid)).toBe(false);
    });

    // The restart timer is the one timer that survives a crash, so disposal
    // has to cancel it: a restart afterwards would spawn a process nothing
    // owns and nothing would ever stop it.
    it('never lets a scheduled restart fire after dispose', async () => {
        const pidFile = pidPath();
        const harness = createHarness();
        const { client, attachment } = await running(harness, echoDefinition(pidFile));
        const pid = await readPid(pidFile);

        client.notify(attachment, 'crash');
        await client.status(attachment, 'reconnecting');
        await harness.host.dispose();

        // The first restart is due a second after the crash.
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        expect(Number.parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10)).toBe(pid);
    });

    it('ends the removed workspace’s process and leaves the other one running', async () => {
        const [fileA, fileB] = [pidPath(), pidPath()];
        const harness = createHarness();
        await running(harness, echoDefinition(fileA), 'ws-a');
        await running(harness, echoDefinition(fileB), 'ws-b');
        const [pidA, pidB] = [await readPid(fileA), await readPid(fileB)];

        await harness.host.disposeWorkspace('ws-a');

        // No polling on purpose: the call resolves only once the child is gone.
        expect(isRunning(pidA)).toBe(false);
        expect(isRunning(pidB)).toBe(true);
        expect(await harness.host.listStates()).toHaveLength(1);
    });

    it('ends every process on shutdown and fails the requests still in flight', async () => {
        const pidFile = pidPath();
        const harness = createHarness();
        const { client, attachment } = await running(harness, echoDefinition(pidFile));
        const pid = await readPid(pidFile);
        // `slow` never answers, so only the teardown can settle this.
        const inFlight = client.exchange(attachment, 'slow');

        await harness.host.dispose();

        expect((await inFlight).error).toBeDefined();
        expect(isRunning(pid)).toBe(false);
        expect(await harness.host.listStates()).toEqual([]);
    });
});

// ============================================================================
// The bridge
// ============================================================================

describe('LanguageServerWebSocketServer teardown', () => {
    interface BridgeHarness {
        bridge: LanguageServerWebSocketServer;
        host: LanguageServerHost;
        connect: () => Promise<{ socket: WebSocket; next: (type: string) => Promise<any>; send: (msg: unknown) => void }>;
    }

    async function createBridgeHarness(pidFile: string): Promise<BridgeHarness> {
        const dataDir = tempDir('coc-lsp-teardown-bridge-data-');
        const workspaceRoot = tempDir('coc-lsp-teardown-bridge-repo-');
        const write = writeLanguageServerConfig(dataDir, 'ws-a', {
            definitions: [echoDefinition(pidFile)],
        });
        expect(write.ok).toBe(true);
        const host = new LanguageServerHost({ dataDir, idleTimeoutMs: 30, startTimeoutMs: 10_000, requestTimeoutMs: 30_000 });
        const bridge = new LanguageServerWebSocketServer(
            { getWorkspaces: async () => [{ id: 'ws-a', rootPath: workspaceRoot }] } as never,
            host,
        );
        const server = http.createServer();
        attachWebSocketUpgradeHandler(server, new ProcessWebSocketServer(), undefined, bridge);
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        const port = (server.address() as AddressInfo).port;
        cleanups.push(async () => {
            bridge.closeAll();
            await host.dispose();
            await new Promise<void>((resolve) => server.close(() => resolve()));
        });

        const connect = async (): Promise<{
            socket: WebSocket;
            next: (type: string) => Promise<any>;
            send: (msg: unknown) => void;
        }> => {
            const socket = new WebSocket(`ws://127.0.0.1:${port}/ws/language-server?workspaceId=ws-a&editingSessionId=session-1`);
            const received: Message[] = [];
            let waiters: { type: string; resolve: (msg: any) => void }[] = [];
            socket.on('message', (raw: Buffer) => {
                const message = JSON.parse(raw.toString('utf-8')) as Message;
                received.push(message);
                waiters = waiters.filter((waiter) => {
                    if (waiter.type !== message.type) {
                        return true;
                    }
                    waiter.resolve(message);
                    return false;
                });
            });
            await new Promise<void>((resolve, reject) => {
                socket.once('open', () => resolve());
                socket.once('error', reject);
            });
            cleanups.push(() => { socket.close(); });
            return {
                socket,
                send: (msg) => socket.send(JSON.stringify(msg)),
                next: (type) => {
                    const buffered = received.find((msg) => msg.type === type);
                    if (buffered) {
                        return Promise.resolve(buffered);
                    }
                    return new Promise((resolve, reject) => {
                        const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${type}`)), 15_000);
                        waiters.push({ type, resolve: (msg) => { clearTimeout(timer); resolve(msg); } });
                    });
                },
            };
        };
        return { bridge, host, connect };
    }

    it('runs one heartbeat for every socket and clears it on closeAll', async () => {
        const started = vi.spyOn(globalThis, 'setInterval');
        const cleared = vi.spyOn(globalThis, 'clearInterval');
        const harness = await createBridgeHarness(pidPath());
        const first = await harness.connect();
        await first.next('lsp-welcome');
        const second = await harness.connect();
        await second.next('lsp-welcome');

        const heartbeats = started.mock.calls
            .map((call, index) => ({ delay: call[1], handle: started.mock.results[index].value }))
            .filter((entry) => entry.delay === HEARTBEAT_INTERVAL_MS);
        expect(heartbeats).toHaveLength(1);

        harness.bridge.closeAll();

        expect(cleared.mock.calls.map((call) => call[0])).toContain(heartbeats[0].handle);
        expect(harness.bridge.clientCount).toBe(0);
    });

    it('releases every session reference the sockets held', async () => {
        const pidFile = pidPath();
        const harness = await createBridgeHarness(pidFile);
        const client = await harness.connect();
        await client.next('lsp-welcome');
        client.send({ type: 'lsp-attach', requestId: 'r1', path: 'notes.txt' });
        await client.next('lsp-attached');
        const pid = await readPid(pidFile);

        harness.bridge.closeAll();

        await waitFor(() => !isRunning(pid), 'the idle server to stop');
    });
});

// ============================================================================
// The composed server
// ============================================================================

describe('language-server teardown on a composed execution server', () => {
    function httpRequest(url: string, options: { method?: string; body?: string } = {}): Promise<{ status: number }> {
    if (isWorkspaceWireRequest(url, options.method)) {return workspaceRequest(url, options) as never;}
        return new Promise((resolve, reject) => {
            const parsed = new URL(url);
            const req = http.request(
                {
                    hostname: parsed.hostname,
                    port: parsed.port,
                    path: parsed.pathname + parsed.search,
                    method: options.method ?? 'GET',
                    headers: options.body ? { 'content-type': 'application/json' } : undefined,
                },
                (res) => {
                    res.resume();
                    res.on('end', () => resolve({ status: res.statusCode ?? 0 }));
                },
            );
            req.on('error', reject);
            if (options.body) {
                req.write(options.body);
            }
            req.end();
        });
    }

    /**
     * A running CoC with language support enabled for one workspace and one
     * document attached, i.e. exactly one fixture process alive.
     */
    async function startServerWithAttachedDocument(workspaceId: string): Promise<{
        url: string;
        pid: number;
        close: () => Promise<void>;
    }> {
        const dataDir = tempDir('coc-lsp-teardown-server-data-');
        const pidFile = pidPath();
        const write = writeLanguageServerConfig(dataDir, workspaceId, {
            definitions: [echoDefinition(pidFile)],
        });
        expect(write.ok).toBe(true);
        const workspaceRoot = tempDir('coc-lsp-teardown-server-repo-');
        fs.writeFileSync(path.join(workspaceRoot, 'notes.txt'), 'hello\n');

        const store = new SqliteProcessStore({ dbPath: ':memory:' });
        const server = await createExecutionServer({ port: 0, host: '127.0.0.1', store, dataDir });
        let closed = false;
        const close = async (): Promise<void> => {
            if (closed) {
                return;
            }
            closed = true;
            await server.close();
        };
        cleanups.push(close);

        const registered = await httpRequest(`${server.url}/api/workspaces`, {
            method: 'POST',
            body: JSON.stringify({ id: workspaceId, name: 'LSP', rootPath: workspaceRoot }),
        });
        expect(registered.status).toBe(201);

        const socket = new WebSocket(
            `${server.url.replace('http://', 'ws://')}/ws/language-server?workspaceId=${workspaceId}&editingSessionId=session-1`,
        );
        cleanups.push(() => { socket.close(); });
        // Wait for the welcome before attaching. Listen before the socket
        // opens, because the welcome can arrive in the same tick as 'open'.
        const welcomed = new Promise<void>((resolve) => {
            socket.on('message', (raw: Buffer) => {
                if (JSON.parse(raw.toString('utf-8')).type === 'lsp-welcome') {
                    resolve();
                }
            });
        });
        await new Promise<void>((resolve, reject) => {
            socket.once('open', () => resolve());
            socket.once('error', reject);
        });
        await welcomed;
        socket.send(JSON.stringify({ type: 'lsp-attach', requestId: 'r1', path: 'notes.txt' }));
        const pid = await readPid(pidFile);
        return { url: server.url, pid, close };
    }

    it('kills the workspace’s language server when the workspace is deleted', async () => {
        const server = await startServerWithAttachedDocument('ws-teardown-1');
        expect(isRunning(server.pid)).toBe(true);

        const deleted = await httpRequest(`${server.url}/api/workspaces/ws-teardown-1`, { method: 'DELETE' });
        expect(deleted.status).toBe(204);

        await waitFor(() => !isRunning(server.pid), 'the removed workspace’s process to exit');
    });

    it('kills every language server left running when CoC shuts down', async () => {
        const server = await startServerWithAttachedDocument('ws-teardown-2');
        expect(isRunning(server.pid)).toBe(true);

        await server.close();

        // The close handler awaits the language-server dispose, so by the time
        // it resolves there is nothing left to poll for.
        expect(isRunning(server.pid)).toBe(false);
    });
});
