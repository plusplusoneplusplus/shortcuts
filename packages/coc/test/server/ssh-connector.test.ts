import { EventEmitter } from 'events';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { SshConnector as RealSshConnector, killLiveSshChildren, type SshConnectorOptions } from '../../src/server/servers/ssh-connector';
import type { SshRemoteServer, ManagedChildProcess } from '../../src/server/servers/remote-server-types';
import * as loggerModule from '@plusplusoneplusplus/coc-core';

class SshConnector extends RealSshConnector {
    constructor(options: SshConnectorOptions = {}) {
        super({ requireForwardConfirmation: false, ...options });
    }
}

function makeServer(overrides?: Partial<SshRemoteServer>): SshRemoteServer {
    return {
        id: 'srv-1',
        label: 'My SSH Server',
        kind: 'ssh',
        host: 'ubuntu-arm',
        localPort: 4000,
        addedAt: 0,
        updatedAt: 0,
        ...overrides,
    };
}

class FakeChild extends EventEmitter implements ManagedChildProcess {
    killed = false;
    stderr = new EventEmitter();
    kill(): boolean {
        this.killed = true;
        return true;
    }
    override once(event: 'exit' | 'error', listener: (...args: any[]) => void): this {
        return super.once(event, listener);
    }
}

describe('SshConnector', () => {
    it('connect-success: spawns ssh -N and resolves online when health passes', async () => {
        const child = new FakeChild();
        const processStarter = vi.fn(() => child);
        const connector = new SshConnector({
            processStarter,
            healthChecker: async () => true,
            readinessPollMs: 1,
        });

        const server = makeServer();
        const state = await connector.connect(server);

        expect(processStarter).toHaveBeenCalledWith('ssh', [
            '-v', '-N', '-o', 'ExitOnForwardFailure=yes', '-o', 'ServerAliveInterval=15',
            '-o', 'ServerAliveCountMax=3', 'ubuntu-arm',
        ]);
        expect(state.status).toBe('online');
        expect(state.effectiveUrl).toBe('http://127.0.0.1:4000');
        expect(state.serverId).toBe('srv-1');
        expect(state.host).toBe('ubuntu-arm');
        expect(state.localPort).toBe(4000);
    });

    it('kills ssh children still running when the server process exits, not ones already gone', async () => {
        const live = new FakeChild();
        const gone = new FakeChild();
        const children = [gone, live];
        const connector = new SshConnector({
            processStarter: vi.fn(() => children.shift()!),
            healthChecker: async () => true,
            readinessPollMs: 1,
        });

        await connector.connect(makeServer({ id: 'gone', host: 'a', localPort: 4001 }));
        await connector.connect(makeServer({ id: 'live', host: 'b', localPort: 4002 }));
        gone.emit('exit', 0, null);

        // What the process 'exit' hook runs, without ending the test worker.
        killLiveSshChildren();

        expect(live.killed).toBe(true);
        expect(gone.killed).toBe(false);
        connector.dispose();
    });

    it('deduplicates concurrent connect attempts for the same server', async () => {
        const child = new FakeChild();
        let healthCalls = 0;
        const connector = new SshConnector({
            processStarter: vi.fn(() => child),
            healthChecker: async () => {
                healthCalls++;
                await new Promise(resolve => setTimeout(resolve, 10));
                return true;
            },
            readinessPollMs: 1,
        });

        const server = makeServer();
        const [a, b] = await Promise.all([
            connector.connect(server),
            connector.connect(server),
        ]);

        expect(a).toMatchObject({ status: 'online', effectiveUrl: 'http://127.0.0.1:4000' });
        expect(b).toEqual(a);
    });

    it('connect-timeout: marks failed when health never passes', async () => {
        const child = new FakeChild();
        const connector = new SshConnector({
            processStarter: vi.fn(() => child),
            healthChecker: async () => false,
            readinessTimeoutMs: 20,
            readinessPollMs: 5,
        });

        const server = makeServer();
        await expect(connector.connect(server)).rejects.toThrow(/did not become healthy/);
        expect(connector.getState('srv-1')?.status).toBe('failed');
        expect(connector.getState('srv-1')?.lastError).toMatch(/did not become healthy/);
        expect(child.killed).toBe(true);
        connector.dispose();
    });

    it.each([
        {
            stage: 'has not connected',
            chunks: ['debug1: Connecting to ubuntu-arm port 22.', '\n'],
            expected: "My SSH Server doesn't answer over SSH. It may be off, asleep or not on the network.",
        },
        {
            stage: 'has connected but not signed in',
            chunks: ['debug1: Connection estab', 'lished.\n'],
            expected: "Connected to My SSH Server, but SSH sign-in didn't finish.",
        },
        {
            stage: 'has a tunnel but no healthy CoC answer',
            chunks: [
                'debug1: Connection established.\n',
                'debug1: Local forwarding listening on 127.0.0.1 port 4000.\ndebug1: Entering interactive ',
                'session.\n',
            ],
            expected: "Connected to My SSH Server, but CoC isn't answering there.",
        },
    ])('reports when SSH $stage at readiness timeout, including split lines', async ({ chunks, expected }) => {
        const child = new FakeChild();
        const connector = new SshConnector({
            processStarter: vi.fn(() => {
                setTimeout(() => chunks.forEach(chunk => child.stderr.emit('data', chunk)), 0);
                return child;
            }),
            healthChecker: async () => false,
            readinessTimeoutMs: 25,
            readinessPollMs: 2,
        });

        await expect(connector.connect(makeServer())).rejects.toThrow(expected);
        expect(connector.getState('srv-1')?.lastError).toBe(expected);
        expect(expected).not.toMatch(/ubuntu-arm|@|\.ssh|\/Users\//);
        connector.dispose();
    });

    it('keeps the existing timeout when ssh has emitted no debug lines', async () => {
        const connector = new SshConnector({
            processStarter: vi.fn(() => new FakeChild()),
            healthChecker: async () => { throw new Error('fetch failed'); },
            readinessTimeoutMs: 10,
            readinessPollMs: 2,
        });

        await expect(connector.connect(makeServer())).rejects.toThrow(
            'SSH tunnel did not become healthy within 10ms: fetch failed',
        );
        connector.dispose();
    });

    it.each([
        {
            scenario: 'a shared connection',
            chunks: ['debug1: auto-mux: Trying existing master\n'],
            expected: 'SSH tunnel did not become healthy within 25ms: fetch failed',
        },
        {
            scenario: 'a jump host before its remote protocol version',
            chunks: ['debug1: Executing proxy command: ssh jump.example nc remote.example 22\n'],
            expected: 'SSH tunnel did not become healthy within 25ms: fetch failed',
        },
        {
            scenario: 'a jump host after its remote protocol version',
            chunks: [
                'debug1: Executing proxy command: ssh jump.example nc remote.example 22\n',
                'debug1: Remote protocol version 2.0, remote software version OpenSSH_9.9\n',
            ],
            expected: "Connected to My SSH Server, but SSH sign-in didn't finish.",
        },
        {
            scenario: 'SSH authentication starting',
            chunks: ["debug1: Authenticating to remote.example:22 as 'someone'\n"],
            expected: "Connected to My SSH Server, but SSH sign-in didn't finish.",
        },
        {
            scenario: 'two direct address attempts',
            chunks: [
                'debug1: Connecting to remote.example [192.0.2.1] port 22.\n',
                'debug1: Connecting to remote.example [192.0.2.2] port 22.\n',
            ],
            expected: "My SSH Server doesn't answer over SSH. It may be off, asleep or not on the network.",
        },
    ])('uses positive connection evidence for $scenario', async ({ chunks, expected }) => {
        const child = new FakeChild();
        const connector = new SshConnector({
            processStarter: vi.fn(() => {
                setTimeout(() => chunks.forEach(chunk => child.stderr.emit('data', chunk)), 0);
                return child;
            }),
            healthChecker: async () => { throw new Error('fetch failed'); },
            readinessTimeoutMs: 25,
            readinessPollMs: 2,
        });

        await expect(connector.connect(makeServer())).rejects.toThrow(expected);
        expect(connector.getState('srv-1')?.lastError).toBe(expected);
        expect(expected).not.toMatch(/remote\.example|jump\.example|someone|192\.0\.2/);
        connector.dispose();
    });

    it.each([
        'Host key verification failed.',
        'Permission denied (publickey).',
        'ssh: Could not resolve hostname ubuntu-arm: Name or service not known',
    ])('keeps SSH error output instead of replacing it with a readiness timeout: %s', async output => {
        const child = new FakeChild();
        const connector = new SshConnector({
            processStarter: vi.fn(() => {
                setTimeout(() => {
                    child.stderr.emit('data', `${output}\n`);
                    child.emit('exit', 255, null);
                }, 0);
                return child;
            }),
            healthChecker: async () => false,
            readinessTimeoutMs: 60_000,
            readinessPollMs: 5,
        });

        await expect(connector.connect(makeServer())).rejects.toThrow(output);
        connector.dispose();
    });

    it('binary-not-found: surfaces "ssh binary not found on PATH" when process emits ENOENT error', async () => {
        const child = new FakeChild();
        const connector = new SshConnector({
            processStarter: vi.fn(() => child),
            healthChecker: async () => false,
            readinessTimeoutMs: 50,
            readinessPollMs: 5,
        });

        const server = makeServer();
        setTimeout(() => {
            child.emit('error', Object.assign(new Error('spawn ssh ENOENT'), { code: 'ENOENT' }));
        }, 1);

        await expect(connector.connect(server)).rejects.toThrow('ssh binary not found on PATH');
        expect(connector.getState('srv-1')?.status).toBe('failed');
        expect(connector.getState('srv-1')?.lastError).toBe('ssh binary not found on PATH');
    });

    it('unexpected-exit: marks failed when ssh process exits after connect', async () => {
        const child = new FakeChild();
        const connector = new SshConnector({
            processStarter: vi.fn(() => child),
            healthChecker: async () => true,
            readinessPollMs: 1,
            initialReconnectBackoffMs: 100_000,
        });

        const server = makeServer();
        await connector.connect(server);
        expect(connector.getState('srv-1')?.status).toBe('online');

        child.emit('exit', 1, null);

        expect(connector.getState('srv-1')?.status).toBe('failed');
        expect(connector.getState('srv-1')?.lastError).toMatch(/exited unexpectedly/);
    });

    it('auto-reconnects after unexpected exit', async () => {
        const child1 = new FakeChild();
        const child2 = new FakeChild();
        let childIdx = 0;
        const children = [child1, child2];
        const processStarter = vi.fn(() => children[childIdx++]);
        const connector = new SshConnector({
            processStarter,
            healthChecker: async () => true,
            readinessPollMs: 1,
            initialReconnectBackoffMs: 10,
        });

        const server = makeServer();
        await connector.connect(server);
        expect(connector.getState('srv-1')?.status).toBe('online');

        child1.emit('exit', 1, null);
        expect(connector.getState('srv-1')?.status).toBe('failed');

        await new Promise(resolve => setTimeout(resolve, 100));

        expect(connector.getState('srv-1')?.status).toBe('online');
        expect(processStarter).toHaveBeenCalledTimes(2);
        expect(child2.killed).toBe(false);
    });

    it('reconnect: kills prior child and reconnects successfully', async () => {
        const child1 = new FakeChild();
        const child2 = new FakeChild();
        let childIdx = 0;
        const children = [child1, child2];
        const connector = new SshConnector({
            processStarter: vi.fn(() => children[childIdx++]),
            healthChecker: async () => true,
            readinessPollMs: 1,
        });

        const server = makeServer();
        await connector.connect(server);
        expect(child1.killed).toBe(false);

        const state = await connector.reconnect(server);
        expect(child1.killed).toBe(true);
        expect(state.status).toBe('online');
        expect(state.effectiveUrl).toBe('http://127.0.0.1:4000');
    });

    it('old exit listener cannot clobber state after reconnect', async () => {
        const child1 = new FakeChild();
        const child2 = new FakeChild();
        let childIdx = 0;
        const children = [child1, child2];
        const connector = new SshConnector({
            processStarter: vi.fn(() => children[childIdx++]),
            healthChecker: async () => true,
            readinessPollMs: 1,
        });

        const server = makeServer();
        await connector.connect(server);
        await connector.reconnect(server);

        child1.emit('exit', 1, null);
        expect(connector.getState('srv-1')?.status).toBe('online');
    });

    it('disconnect: kills child and sets status to idle', async () => {
        const child = new FakeChild();
        const connector = new SshConnector({
            processStarter: vi.fn(() => child),
            healthChecker: async () => true,
            readinessPollMs: 1,
        });

        const server = makeServer();
        await connector.connect(server);
        const state = connector.disconnect('srv-1');
        expect(child.killed).toBe(true);
        expect(state.status).toBe('idle');
    });

    it('disconnect on unknown serverId returns idle state gracefully', () => {
        const connector = new SshConnector();
        const state = connector.disconnect('unknown');
        expect(state.status).toBe('idle');
        expect(state.serverId).toBe('unknown');
    });

    it('getState returns undefined for unknown serverId', () => {
        const connector = new SshConnector();
        expect(connector.getState('missing')).toBeUndefined();
    });

    it('getStates returns all connection states', async () => {
        const connector = new SshConnector({
            processStarter: vi.fn(() => new FakeChild()),
            healthChecker: async () => true,
            readinessPollMs: 1,
        });

        const s1 = makeServer({ id: 'srv-1', host: 'host1', localPort: 4001 });
        const s2 = makeServer({ id: 'srv-2', host: 'host2', localPort: 4002 });
        await connector.connect(s1);
        await connector.connect(s2);

        const states = connector.getStates();
        expect(states).toHaveLength(2);
        expect(states.map(s => s.serverId)).toContain('srv-1');
        expect(states.map(s => s.serverId)).toContain('srv-2');
    });

    it('dispose: kills all children and clears state', async () => {
        const child = new FakeChild();
        const connector = new SshConnector({
            processStarter: vi.fn(() => child),
            healthChecker: async () => true,
            readinessPollMs: 1,
        });

        const server = makeServer();
        await connector.connect(server);
        connector.dispose();
        expect(child.killed).toBe(true);
        expect(connector.getStates()).toEqual([]);
    });

    it('connectConfigured connects all ssh-kind servers', async () => {
        const children: FakeChild[] = [];
        const connector = new SshConnector({
            processStarter: vi.fn(() => {
                const c = new FakeChild();
                children.push(c);
                return c;
            }),
            healthChecker: async () => true,
            readinessPollMs: 1,
        });

        const servers = [
            makeServer({ id: 'srv-1', host: 'host1', localPort: 4001 }),
            makeServer({ id: 'srv-2', host: 'host2', localPort: 4002 }),
            { id: 'srv-3', label: 'url-server', kind: 'url' as const, url: 'http://example.com', addedAt: 0, updatedAt: 0 },
        ];
        const states = await connector.connectConfigured(servers);
        expect(states).toHaveLength(2);
        expect(states.every(s => s.status === 'online')).toBe(true);
        expect(children).toHaveLength(2);
    });

    it('returns connected state immediately when already online', async () => {
        const child = new FakeChild();
        let healthCalls = 0;
        const connector = new SshConnector({
            processStarter: vi.fn(() => child),
            healthChecker: async () => { healthCalls++; return true; },
            readinessPollMs: 1,
        });

        const server = makeServer();
        await connector.connect(server);
        const callsAfterFirst = healthCalls;

        await connector.connect(server);
        expect(healthCalls).toBe(callsAfterFirst);
    });

    it('auto-reconnect failure logs error and reschedules instead of crashing', async () => {
        const child1 = new FakeChild();
        const child2 = new FakeChild();
        const child3 = new FakeChild();
        let childIdx = 0;
        const children = [child1, child2, child3];
        const processStarter = vi.fn(() => children[childIdx++]);

        let healthCallCount = 0;
        const connector = new SshConnector({
            processStarter,
            healthChecker: async () => {
                healthCallCount++;
                if (healthCallCount <= 1) return true;
                return false;
            },
            readinessTimeoutMs: 15,
            readinessPollMs: 5,
            initialReconnectBackoffMs: 10,
        });

        const warnSpy = vi.spyOn(loggerModule.getLogger(), 'warn');
        const debugSpy = vi.spyOn(loggerModule.getLogger(), 'debug');

        const server = makeServer();
        await connector.connect(server);
        expect(connector.getState('srv-1')?.status).toBe('online');

        child1.emit('exit', 1, null);
        expect(connector.getState('srv-1')?.status).toBe('failed');
        expect(warnSpy).toHaveBeenCalledWith(
            loggerModule.LogCategory.GENERAL,
            expect.stringContaining('SSH tunnel to srv-1 (ubuntu-arm) failed'),
        );

        await vi.waitFor(() => {
            expect(debugSpy).toHaveBeenCalledWith(
                loggerModule.LogCategory.GENERAL,
                expect.stringContaining('SSH reconnect attempt 2 for srv-1'),
            );
        }, { timeout: 500, interval: 20 });
        warnSpy.mockRestore();
        debugSpy.mockRestore();

        await vi.waitFor(() => {
            expect(connector.getState('srv-1')?.status).toBe('failed');
        }, { timeout: 500, interval: 20 });

        connector.dispose();
    });

    it('auto-reconnect failure eventually recovers when health comes back', async () => {
        const children = Array.from({ length: 10 }, () => new FakeChild());
        let childIdx = 0;
        const processStarter = vi.fn(() => children[childIdx++]);

        let shouldSucceed = true;
        const connector = new SshConnector({
            processStarter,
            healthChecker: async () => shouldSucceed,
            readinessTimeoutMs: 50,
            readinessPollMs: 5,
            initialReconnectBackoffMs: 10,
            maxReconnectBackoffMs: 20,
        });

        const server = makeServer();
        await connector.connect(server);
        expect(connector.getState('srv-1')?.status).toBe('online');

        shouldSucceed = false;
        children[0].emit('exit', 1, null);
        expect(connector.getState('srv-1')?.status).toBe('failed');

        await vi.waitFor(() => {
            const s = connector.getState('srv-1')?.status;
            expect(s === 'failed' || s === 'connecting').toBe(true);
        }, { timeout: 500, interval: 20 });

        shouldSucceed = true;

        await vi.waitFor(() => {
            expect(connector.getState('srv-1')?.status).toBe('online');
        }, { timeout: 2000, interval: 50 });

        connector.dispose();
    });
});

describe('SshConnector retry state machine', () => {
    afterEach(() => {
        vi.useRealTimers();
    });

    /** Spawns a fresh FakeChild per attempt and records when each attempt started. */
    function setup(options: { healthy: () => boolean; readinessTimeoutMs?: number; jitterRatio?: number; random?: () => number }) {
        vi.useFakeTimers();
        const children: FakeChild[] = [];
        const spawnTimes: number[] = [];
        const processStarter = vi.fn(() => {
            const child = new FakeChild();
            children.push(child);
            spawnTimes.push(Date.now());
            return child;
        });
        const connector = new SshConnector({
            processStarter,
            healthChecker: async () => {
                if (options.healthy()) return true;
                throw new Error('fetch failed');
            },
            readinessTimeoutMs: options.readinessTimeoutMs ?? 100,
            readinessPollMs: 50,
            initialReconnectBackoffMs: 1_000,
            maxReconnectBackoffMs: 4_000,
            reconnectJitterRatio: options.jitterRatio ?? 0,
            random: options.random,
        });
        return { connector, processStarter, children, spawnTimes };
    }

    it('recovers within 10 seconds after a five-minute CoC outage without replacing its confirmed forward', async () => {
        vi.useFakeTimers();
        let healthy = false;
        const child = new FakeChild();
        const processStarter = vi.fn(() => child);
        const onStateChanged = vi.fn();
        const connector = new RealSshConnector({
            processStarter, healthChecker: async () => healthy, onStateChanged,
            readinessTimeoutMs: 100, readinessPollMs: 50, reconnectJitterRatio: 0,
        });
        try {
            const pending = connector.connect(makeServer());
            child.stderr.emit('data', 'debug1: Local forwarding listening on 127.0.0.1 port 4000.\ndebug1: Entering interactive session.\n');
            const failed = expect(pending).rejects.toThrow("Connected to My SSH Server, but CoC isn't answering there.");
            await vi.advanceTimersByTimeAsync(100);
            await failed;
            expect(connector.getState('srv-1')?.status).toBe('failed');
            expect(child.killed).toBe(false);

            await vi.advanceTimersByTimeAsync(300_000);
            expect(connector.getState('srv-1')?.status).toBe('failed');
            expect(processStarter).toHaveBeenCalledTimes(1);
            const notificationsBeforeRecovery = onStateChanged.mock.calls.length;
            healthy = true;
            await vi.advanceTimersByTimeAsync(10_000);
            expect(connector.getState('srv-1')).toMatchObject({
                status: 'online', effectiveUrl: 'http://127.0.0.1:4000',
            });
            expect(connector.getState('srv-1')?.lastError).toBeUndefined();
            expect(onStateChanged).toHaveBeenCalledTimes(notificationsBeforeRecovery + 1);
            expect(onStateChanged).toHaveBeenLastCalledWith('srv-1');
            expect(processStarter).toHaveBeenCalledTimes(1);
            expect(child.killed).toBe(false);
            expect(vi.getTimerCount()).toBe(0);
        } finally {
            connector.dispose();
        }
    });

    it('restarts a confirmed forward on the first SSH retry when its child exits while CoC is down', async () => {
        vi.useFakeTimers();
        let healthy = false;
        const children: FakeChild[] = [];
        const processStarter = vi.fn(() => {
            const child = new FakeChild();
            children.push(child);
            queueMicrotask(() => child.stderr.emit('data',
                'debug1: Local forwarding listening on 127.0.0.1 port 4000.\ndebug1: Entering interactive session.\n'));
            return child;
        });
        const connector = new RealSshConnector({
            processStarter, healthChecker: async () => healthy,
            readinessTimeoutMs: 100, readinessPollMs: 50, reconnectJitterRatio: 0,
        });
        try {
            const pending = connector.connect(makeServer());
            const failed = expect(pending).rejects.toThrow("CoC isn't answering");
            await vi.advanceTimersByTimeAsync(100);
            await failed;
            await vi.advanceTimersByTimeAsync(5_100);
            expect(processStarter).toHaveBeenCalledTimes(1);
            children[0].emit('exit', 255, null);
            expect(connector.getState('srv-1')).toMatchObject({
                status: 'failed', nextRetryAt: Date.now() + 2_000,
            });
            healthy = true;
            await vi.advanceTimersByTimeAsync(1_999);
            expect(processStarter).toHaveBeenCalledTimes(1);
            await vi.advanceTimersByTimeAsync(1);
            expect(processStarter).toHaveBeenCalledTimes(2);
            await vi.advanceTimersByTimeAsync(50);
            expect(connector.getState('srv-1')).toMatchObject({
                status: 'online', effectiveUrl: 'http://127.0.0.1:4000',
            });
            expect(children[1].killed).toBe(false);
        } finally {
            connector.dispose();
        }
    });

    it('keeps exponential SSH backoff independent of another server with a confirmed forward', async () => {
        vi.useFakeTimers();
        const spawnTimes: number[] = [];
        const children: FakeChild[] = [];
        const processStarter = vi.fn((_command: string, args: string[]) => {
            const child = new FakeChild();
            if (args.at(-1) === 'unreachable') {
                spawnTimes.push(Date.now());
                children.push(child);
                queueMicrotask(() => child.stderr.emit('data', 'debug1: Connecting to unreachable port 22.\n'));
            } else {
                queueMicrotask(() => child.stderr.emit('data',
                    'debug1: Local forwarding listening on 127.0.0.1 port 4000.\ndebug1: Entering interactive session.\n'));
            }
            return child;
        });
        const connector = new RealSshConnector({
            processStarter, healthChecker: async () => false,
            readinessTimeoutMs: 100, readinessPollMs: 50, reconnectJitterRatio: 0,
        });
        try {
            const attempts = [
                connector.connect(makeServer()),
                connector.connect(makeServer({ id: 'offline', host: 'unreachable', localPort: 4001 })),
            ];
            const failed = Promise.all(attempts.map(attempt => expect(attempt).rejects.toThrow()));
            await vi.advanceTimersByTimeAsync(100);
            await failed;
            await vi.advanceTimersByTimeAsync(300_000);
            expect(spawnTimes.slice(1).map((time, index) => time - spawnTimes[index] - 100))
                .toEqual([2_000, 4_000, 8_000, 16_000, 32_000, 64_000, 128_000]);
            expect(children.every(child => child.killed)).toBe(true);
            expect(processStarter).toHaveBeenCalledTimes(spawnTimes.length + 1);
            expect(connector.getState('offline')?.status).toBe('failed');
            expect(connector.getState('srv-1')?.lastError).toContain("CoC isn't answering");
        } finally {
            connector.dispose();
        }
    });

    it('keeps retrying a failed startup with capped exponential backoff, then recovers', async () => {
        let healthy = false;
        const { connector, processStarter, children, spawnTimes } = setup({ healthy: () => healthy });
        const server = makeServer();

        const first = connector.connect(server);
        const firstResult = expect(first).rejects.toThrow('SSH tunnel did not become healthy within 100ms: fetch failed');
        await vi.advanceTimersByTimeAsync(100);
        await firstResult;
        expect(connector.getState('srv-1')).toMatchObject({ status: 'failed' });
        expect(children[0].killed).toBe(true);

        // Retries: +1s, +2s, +4s, then capped at +4s.
        await vi.advanceTimersByTimeAsync(1_000 + 100 + 2_000 + 100 + 4_000 + 100 + 4_000 + 100);
        expect(processStarter).toHaveBeenCalledTimes(5);
        const gaps = spawnTimes.slice(1).map((t, i) => t - spawnTimes[i] - 100);
        expect(gaps).toEqual([1_000, 2_000, 4_000, 4_000]);
        expect(vi.getTimerCount()).toBe(1);

        healthy = true;
        await vi.advanceTimersByTimeAsync(4_000);
        expect(processStarter).toHaveBeenCalledTimes(6);
        expect(connector.getState('srv-1')).toMatchObject({
            status: 'online',
            effectiveUrl: 'http://127.0.0.1:4000',
        });
        expect(connector.getState('srv-1')?.lastError).toBeUndefined();
        expect(vi.getTimerCount()).toBe(0);

        // Backoff resets after success: the next drop retries after the initial delay.
        healthy = false;
        children[5].emit('exit', 255, null);
        expect(connector.getState('srv-1')?.status).toBe('failed');
        healthy = true;
        await vi.advanceTimersByTimeAsync(999);
        expect(processStarter).toHaveBeenCalledTimes(6);
        await vi.advanceTimersByTimeAsync(1);
        expect(connector.getState('srv-1')?.status).toBe('online');
        expect(processStarter).toHaveBeenCalledTimes(7);
        connector.dispose();
    });

    it('fails fast when ssh exits during startup and retries', async () => {
        const { connector, processStarter, children } = setup({ healthy: () => false, readinessTimeoutMs: 60_000 });
        const attempt = connector.connect(makeServer());
        const result = expect(attempt).rejects.toThrow(/ssh process exited unexpectedly with code 255: ssh: connect to host ubuntu-arm port 22: Connection refused/);
        children[0].stderr.emit('data', 'ssh: connect to host ubuntu-arm port 22: Connection refused\n');
        children[0].emit('exit', 255, null);
        await result;
        expect(connector.getState('srv-1')?.status).toBe('failed');

        await vi.advanceTimersByTimeAsync(1_000);
        expect(processStarter).toHaveBeenCalledTimes(2);
        connector.dispose();
    });

    it('does not retry an ssh auth failure until a manual reconnect', async () => {
        let healthy = false;
        const { connector, processStarter, children } = setup({ healthy: () => healthy, readinessTimeoutMs: 60_000 });
        const server = makeServer();
        const attempt = connector.connect(server);
        const result = expect(attempt).rejects.toThrow(/Permission denied \(publickey\)/);
        children[0].stderr.emit('data', 'user@ubuntu-arm: Permission denied (publickey).\n');
        children[0].emit('exit', 255, null);
        await result;

        await vi.advanceTimersByTimeAsync(120_000);
        expect(processStarter).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(0);
        expect(connector.getState('srv-1')).toMatchObject({ status: 'failed', lastError: expect.stringMatching(/Permission denied/) });

        healthy = true;
        const reconnect = connector.reconnect(server);
        await vi.advanceTimersByTimeAsync(0);
        await expect(reconnect).resolves.toMatchObject({ status: 'online' });
        expect(processStarter).toHaveBeenCalledTimes(2);
        connector.dispose();
    });

    it('does not retry when the ssh binary is missing', async () => {
        const { connector, processStarter, children } = setup({ healthy: () => false, readinessTimeoutMs: 60_000 });
        const attempt = connector.connect(makeServer());
        const result = expect(attempt).rejects.toThrow('ssh binary not found on PATH');
        children[0].emit('error', Object.assign(new Error('spawn ssh ENOENT'), { code: 'ENOENT' }));
        await result;
        await vi.advanceTimersByTimeAsync(120_000);
        expect(processStarter).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(0);
        connector.dispose();
    });

    it('deduplicates connects and timers while a retry is pending', async () => {
        let healthy = false;
        const { connector, processStarter } = setup({ healthy: () => healthy });
        const server = makeServer();
        const failed = Promise.allSettled([connector.connect(server), connector.connect(server)]);
        await vi.advanceTimersByTimeAsync(100);
        expect((await failed).every(r => r.status === 'rejected')).toBe(true);
        expect(processStarter).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(1);

        // An explicit connect during the backoff runs now and replaces the timer.
        const again = Promise.allSettled([connector.connect(server), connector.connect(server), connector.connectConfigured([server])]);
        expect(processStarter).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(100);
        await again;
        expect(vi.getTimerCount()).toBe(1);

        healthy = true;
        await vi.advanceTimersByTimeAsync(10_000);
        expect(processStarter).toHaveBeenCalledTimes(3);
        expect(connector.getState('srv-1')?.status).toBe('online');
        expect(vi.getTimerCount()).toBe(0);
        connector.dispose();
    });

    it('manual reconnect during backoff connects now and leaves one retry loop', async () => {
        const { connector, processStarter } = setup({ healthy: () => false });
        const server = makeServer();
        const first = expect(connector.connect(server)).rejects.toThrow();
        await vi.advanceTimersByTimeAsync(100);
        await first;
        await vi.advanceTimersByTimeAsync(1_000 + 100);
        expect(processStarter).toHaveBeenCalledTimes(2);

        const manual = expect(connector.reconnect(server)).rejects.toThrow();
        expect(processStarter).toHaveBeenCalledTimes(3);
        expect(vi.getTimerCount()).toBe(1); // only the health poll of the manual attempt
        await vi.advanceTimersByTimeAsync(100);
        await manual;

        // Backoff restarted from the initial delay, with a single timer.
        expect(vi.getTimerCount()).toBe(1);
        await vi.advanceTimersByTimeAsync(999);
        expect(processStarter).toHaveBeenCalledTimes(3);
        await vi.advanceTimersByTimeAsync(1);
        expect(processStarter).toHaveBeenCalledTimes(4);
        connector.dispose();
    });

    it('disconnect cancels the pending retry and an in-flight attempt', async () => {
        const { connector, processStarter, children } = setup({ healthy: () => false });
        const server = makeServer();
        const first = expect(connector.connect(server)).rejects.toThrow();
        await vi.advanceTimersByTimeAsync(100);
        await first;
        expect(vi.getTimerCount()).toBe(1);

        connector.disconnect('srv-1');
        expect(vi.getTimerCount()).toBe(0);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(processStarter).toHaveBeenCalledTimes(1);
        expect(connector.getState('srv-1')).toMatchObject({ status: 'idle' });
        expect(connector.getState('srv-1')?.lastError).toBeUndefined();

        // Disconnect while an attempt is in flight: it stands down without retrying.
        const second = connector.connect(server).catch(() => undefined);
        expect(processStarter).toHaveBeenCalledTimes(2);
        connector.disconnect('srv-1');
        expect(children[1].killed).toBe(true);
        await vi.advanceTimersByTimeAsync(60_000);
        await second;
        expect(processStarter).toHaveBeenCalledTimes(2);
        expect(connector.getState('srv-1')?.status).toBe('idle');
        expect(vi.getTimerCount()).toBe(0);
        connector.dispose();
    });

    it('a stale exit after the tunnel dropped and was disconnected does not reschedule', async () => {
        const { connector, processStarter, children } = setup({ healthy: () => true });
        const server = makeServer();
        const online = connector.connect(server);
        await vi.advanceTimersByTimeAsync(0);
        await expect(online).resolves.toMatchObject({ status: 'online' });

        connector.disconnect('srv-1');
        children[0].emit('exit', null, 'SIGTERM');
        await vi.advanceTimersByTimeAsync(60_000);
        expect(processStarter).toHaveBeenCalledTimes(1);
        expect(connector.getState('srv-1')?.status).toBe('idle');
        expect(vi.getTimerCount()).toBe(0);
    });

    it('dispose clears retry timers and rejects later connects', async () => {
        const { connector, processStarter } = setup({ healthy: () => false });
        const server = makeServer();
        const first = expect(connector.connect(server)).rejects.toThrow();
        await vi.advanceTimersByTimeAsync(100);
        await first;
        expect(vi.getTimerCount()).toBe(1);

        connector.dispose();
        expect(vi.getTimerCount()).toBe(0);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(processStarter).toHaveBeenCalledTimes(1);
        await expect(connector.connect(server)).rejects.toThrow('SSH connector is disposed');
    });

    /** Fail the first connect and return once its rejection has settled. */
    async function failFirstConnect(connector: SshConnector, server = makeServer()): Promise<void> {
        const first = expect(connector.connect(server)).rejects.toThrow();
        await vi.advanceTimersByTimeAsync(100);
        await first;
    }

    it('defaults: backs off from 2s doubling up to a 30 minute cap', async () => {
        vi.useFakeTimers();
        const spawnTimes: number[] = [];
        const connector = new SshConnector({
            processStarter: () => { spawnTimes.push(Date.now()); return new FakeChild(); },
            healthChecker: async () => { throw new Error('fetch failed'); },
            readinessTimeoutMs: 100,
            readinessPollMs: 50,
            reconnectJitterRatio: 0,
        });
        await failFirstConnect(connector);
        // 2s, 4s, ... 1024s, then capped at 1800s.
        await vi.advanceTimersByTimeAsync(4 * 60 * 60_000);
        const gaps = spawnTimes.slice(1).map((t, i) => t - spawnTimes[i] - 100);
        expect(gaps.slice(0, 12)).toEqual([2, 4, 8, 16, 32, 64, 128, 256, 512, 1024, 1800, 1800].map(s => s * 1000));
        expect(new Set(gaps.slice(10))).toEqual(new Set([1_800_000]));
        // About 15 attempts in 4 hours instead of one every 45 seconds.
        expect(spawnTimes.length).toBeLessThan(20);
        connector.dispose();
    });

    it('spreads each retry delay by the jitter ratio, without exceeding the cap', async () => {
        let r = 0;
        const { connector, spawnTimes } = setup({ healthy: () => false, jitterRatio: 0.2, random: () => r });
        await failFirstConnect(connector); // scheduled with random 0: 0.8 × 1s
        r = 0.999999; // later delays: ~1.2 × 2s, then 1.2 × 4s clamped to the 4s cap
        await vi.advanceTimersByTimeAsync(800 + 100 + 2_400 + 100 + 4_000 + 100);
        const gaps = spawnTimes.slice(1).map((t, i) => t - spawnTimes[i] - 100);
        expect(gaps).toEqual([800, 2_400, 4_000]);
        connector.dispose();
    });

    it('marks the remote unreachable: background retries keep the failed status and last error', async () => {
        const { connector, processStarter } = setup({ healthy: () => false });
        const server = makeServer();
        await failFirstConnect(connector, server);
        expect(connector.getState('srv-1')).toMatchObject({ status: 'failed', consecutiveFailures: 1, nextRetryAt: Date.now() + 1_000 });

        // Retries before the threshold still show "connecting".
        await vi.advanceTimersByTimeAsync(1_000);
        expect(connector.getState('srv-1')?.status).toBe('connecting');
        await vi.advanceTimersByTimeAsync(100 + 2_000 + 100);
        expect(connector.getState('srv-1')).toMatchObject({ status: 'failed', consecutiveFailures: 3 });

        // Unreachable now: a background attempt in flight does not flip the status.
        await vi.advanceTimersByTimeAsync(4_000);
        expect(processStarter).toHaveBeenCalledTimes(4);
        expect(connector.getState('srv-1')).toMatchObject({
            status: 'failed',
            lastError: expect.stringContaining('fetch failed'),
            consecutiveFailures: 3,
        });
        expect(connector.getState('srv-1')?.nextRetryAt).toBeUndefined();
        await vi.advanceTimersByTimeAsync(100);
        expect(connector.getState('srv-1')).toMatchObject({ status: 'failed', consecutiveFailures: 4 });

        // A manual connect shows "connecting" again and starts a fresh count.
        const manual = expect(connector.connect(server)).rejects.toThrow();
        expect(connector.getState('srv-1')?.status).toBe('connecting');
        await vi.advanceTimersByTimeAsync(100);
        await manual;
        expect(connector.getState('srv-1')).toMatchObject({ status: 'failed', consecutiveFailures: 1, nextRetryAt: Date.now() + 1_000 });
        connector.dispose();
    });

    it('bounds log volume while a remote stays down, and never logs at error level', async () => {
        const logger = loggerModule.getLogger();
        const warn = vi.spyOn(logger, 'warn');
        const error = vi.spyOn(logger, 'error');
        const info = vi.spyOn(logger, 'info');
        try {
            let healthy = false;
            const { connector, processStarter } = setup({ healthy: () => healthy });
            await failFirstConnect(connector);
            // Capped at 4s + 100ms per attempt: 39 more failures.
            await vi.advanceTimersByTimeAsync(1_100 + 2_100 + 37 * 4_100);
            expect(processStarter).toHaveBeenCalledTimes(40);
            expect(connector.getState('srv-1')?.consecutiveFailures).toBe(40);

            const sshWarnings = warn.mock.calls.map(c => c[1]).filter(m => m.includes('SSH tunnel to srv-1'));
            // Failure 1, failure 3 (unreachable), then every 10th: 10, 20, 30, 40.
            expect(sshWarnings).toHaveLength(6);
            expect(sshWarnings[0]).toMatch(/failed: .*fetch failed; next retry in 1s/);
            expect(sshWarnings[1]).toMatch(/unreachable after 3 attempts.*press Reconnect/);
            expect(sshWarnings[5]).toMatch(/still unreachable after 40 attempts/);
            expect(error).not.toHaveBeenCalled();

            healthy = true;
            await vi.advanceTimersByTimeAsync(4_000);
            expect(connector.getState('srv-1')).toMatchObject({ status: 'online' });
            expect(connector.getState('srv-1')?.consecutiveFailures).toBeUndefined();
            expect(info).toHaveBeenCalledWith(loggerModule.LogCategory.GENERAL, expect.stringContaining('back online after 40 failed attempts'));
            connector.dispose();
        } finally {
            warn.mockRestore();
            error.mockRestore();
            info.mockRestore();
        }
    });

    it('manual reconnect at the cap retries after the initial delay again', async () => {
        const { connector, spawnTimes } = setup({ healthy: () => false });
        const server = makeServer();
        await failFirstConnect(connector, server);
        await vi.advanceTimersByTimeAsync(1_100 + 2_100 + 4_100 + 4_100);
        expect(connector.getState('srv-1')?.consecutiveFailures).toBe(5);

        const manual = expect(connector.reconnect(server)).rejects.toThrow();
        await vi.advanceTimersByTimeAsync(100);
        await manual;
        expect(connector.getState('srv-1')?.consecutiveFailures).toBe(1);
        const before = spawnTimes.length;
        await vi.advanceTimersByTimeAsync(1_000);
        expect(spawnTimes.length).toBe(before + 1);
        connector.dispose();
    });
});

describe('SshConnector before first use', () => {
    it('stays disposed when dispose runs before the native core was needed', async () => {
        const connector = new SshConnector({ processStarter: vi.fn(), healthChecker: async () => true });
        expect(connector.getStates()).toEqual([]);
        expect(connector.getState('srv-1')).toBeUndefined();
        connector.dispose();
        await expect(connector.connect(makeServer())).rejects.toThrow('SSH connector is disposed');
        expect(connector.disconnect('srv-1')).toEqual({ serverId: 'srv-1', host: '', localPort: 0, status: 'idle' });
    });
});
