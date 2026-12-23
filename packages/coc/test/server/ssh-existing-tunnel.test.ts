import { EventEmitter } from 'events';
import { createServer, type Server } from 'net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SshConnector } from '../../src/server/servers/ssh-connector';
import type { ManagedChildProcess, SshRemoteServer } from '../../src/server/servers/remote-server-types';

class FakeChild extends EventEmitter implements ManagedChildProcess {
    stderr = new EventEmitter();
    killed = false;
    kill(): boolean {
        this.killed = true;
        queueMicrotask(() => this.emit('exit', null, 'SIGTERM'));
        return true;
    }
}

const listeners: Server[] = [];
const connectors: SshConnector[] = [];
afterEach(async () => {
    for (const connector of connectors.splice(0)) connector.dispose();
    await Promise.all(listeners.splice(0).map(server => new Promise<void>(resolve => {
        if (server.listening) server.close(() => resolve());
        else resolve();
    })));
});

async function heldPort(): Promise<number> {
    const listener = createServer(socket => socket.end());
    listeners.push(listener);
    await new Promise<void>((resolve, reject) => {
        listener.once('error', reject);
        listener.listen(0, '127.0.0.1', resolve);
    });
    const address = listener.address();
    if (!address || typeof address === 'string') throw new Error('No temporary port');
    return address.port;
}

function fakeServer(localPort: number, expectedIdentity?: string): SshRemoteServer {
    return { id: 'remote', kind: 'ssh', label: 'Remote', host: 'fake-host', localPort, addedAt: 0, updatedAt: 0, expectedIdentity };
}

function failForward(child: FakeChild): void {
    child.stderr.emit('data', 'bind: Address already in use\nCould not request local forwarding.\n');
    child.emit('exit', 255, null);
}

describe('existing SSH forwards', () => {
    it('adopts a matching identity, checks it, then starts its own forward when it goes away', async () => {
        const port = await heldPort();
        const children: FakeChild[] = [];
        let listening = true;
        const probe = vi.fn(async () => listening ? 'expected' : undefined);
        const starter = vi.fn(() => {
            const child = new FakeChild();
            children.push(child);
            queueMicrotask(() => {
                if (children.length === 1) failForward(child);
                else child.stderr.emit('data', `debug1: Local forwarding listening on 127.0.0.1 port ${port}.\ndebug1: Entering interactive session.\n`);
            });
            return child;
        });
        const connector = new SshConnector({
            processStarter: starter, identityProbe: probe, healthChecker: async () => true,
            readinessPollMs: 1, adoptedHealthIntervalMs: 10, initialReconnectBackoffMs: 100_000,
        });
        connectors.push(connector);
        const state = await connector.connect(fakeServer(port, 'expected'));
        expect(state).toMatchObject({ status: 'online', effectiveUrl: `http://127.0.0.1:${port}`, lastError: 'Using an existing SSH tunnel.' });
        expect(children[0].killed).toBe(false);
        expect(listeners[0].listening).toBe(true);

        await new Promise<void>(resolve => listeners[0].close(() => resolve()));
        listening = false;
        await vi.waitFor(() => {
            expect(starter).toHaveBeenCalledTimes(2);
            expect(connector.getState('remote')).toMatchObject({ status: 'online', effectiveUrl: `http://127.0.0.1:${port}` });
            expect(connector.getState('remote')?.lastError).toBeUndefined();
        }, { timeout: 1000, interval: 10 });
        expect(probe).toHaveBeenCalledWith(`http://127.0.0.1:${port}`);
        expect(children[1].killed).toBe(false);
    });

    it.each([
        { expected: 'expected', observed: 'different', detail: 'identity does not match' },
        { expected: 'expected', observed: undefined, detail: 'did not answer as a CoC server' },
        { expected: undefined, observed: 'expected', detail: 'no server identity is saved' },
    ])('refuses an unverified port: $detail', async ({ expected, observed, detail }) => {
        const port = await heldPort();
        const child = new FakeChild();
        const connector = new SshConnector({
            processStarter: () => { queueMicrotask(() => failForward(child)); return child; },
            identityProbe: async () => observed, healthChecker: async () => true,
            readinessPollMs: 1, initialReconnectBackoffMs: 100_000,
        });
        connectors.push(connector);
        await expect(connector.connect(fakeServer(port, expected))).rejects.toThrow(detail);
        expect(connector.getState('remote')).toMatchObject({
            status: 'failed', lastError: expect.stringContaining(`Local port ${port}`),
        });
        expect(connector.getState('remote')?.lastError).toContain('Free the port or choose another local port');
        expect(listeners[0].listening).toBe(true);
        expect(child.killed).toBe(false);
    });

    it('keeps an adopted tunnel during a five-minute server outage and recovers on its first good probe', async () => {
        const port = await heldPort();
        vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
        let observed: string | undefined = 'expected';
        const child = new FakeChild();
        const starter = vi.fn(() => {
            queueMicrotask(() => failForward(child));
            return child;
        });
        const connector = new SshConnector({
            processStarter: starter, identityProbe: async () => observed,
            healthChecker: async () => true,
        });
        connectors.push(connector);
        try {
            await connector.connect(fakeServer(port, 'expected'));
            observed = undefined;
            expect(connector.observeAdoptedHealth('remote', undefined)).toBe(true);
            expect(connector.getState('remote')).toMatchObject({
                status: 'failed', lastError: "Connected to Remote, but CoC isn't answering there.",
            });
            for (let elapsed = 0; elapsed < 300_000; elapsed += 5_000) {
                await vi.advanceTimersByTimeAsync(5_000);
                // Let the loopback TCP check finish without advancing its timeout.
                await new Promise<void>(resolve => setImmediate(resolve));
            }
            expect(starter).toHaveBeenCalledTimes(1);
            expect(connector.getState('remote')?.status).toBe('failed');
            observed = 'expected';
            await vi.advanceTimersByTimeAsync(10_000);
            expect(connector.getState('remote')?.status).toBe('online');
            expect(connector.getState('remote')?.lastError).toBe('Using an existing SSH tunnel.');
            expect(starter).toHaveBeenCalledTimes(1);
            expect(listeners[0].listening).toBe(true);
        } finally {
            connector.dispose();
            vi.useRealTimers();
        }
    });

    it('still identifies a real port conflict with fake timers', async () => {
        const port = await heldPort();
        vi.useFakeTimers();
        const starter = vi.fn(() => {
            const child = new FakeChild();
            queueMicrotask(() => failForward(child));
            return child;
        });
        const connector = new SshConnector({
            processStarter: starter, identityProbe: async () => undefined,
            healthChecker: async () => false, reconnectJitterRatio: 0,
        });
        connectors.push(connector);
        try {
            await expect(connector.connect(fakeServer(port, 'expected'))).rejects.toThrow(
                `Local port ${port} is in use and it did not answer as a CoC server. Free the port or choose another local port.`,
            );
            await vi.advanceTimersByTimeAsync(300_000);
            expect(starter.mock.calls.length).toBeLessThan(10);
            expect(connector.getState('remote')?.lastError).toContain('Free the port or choose another local port.');
        } finally {
            connector.dispose();
            vi.useRealTimers();
        }
    });

    it('does not trust an unrelated healthy endpoint before ssh confirms its forward', async () => {
        const port = await heldPort();
        const child = new FakeChild();
        const healthChecker = vi.fn(async () => true);
        const onIdentityObserved = vi.fn();
        const connector = new SshConnector({
            processStarter: () => child, identityProbe: async () => undefined, healthChecker,
            onIdentityObserved, readinessPollMs: 1, initialReconnectBackoffMs: 100_000,
        });
        connectors.push(connector);
        const pending = connector.connect(fakeServer(port, 'expected'));
        await new Promise(resolve => setTimeout(resolve, 10));
        expect(healthChecker).toHaveBeenCalled();
        expect(connector.getState('remote')?.status).toBe('connecting');
        failForward(child);
        await expect(pending).rejects.toThrow('did not answer as a CoC server');
        expect(onIdentityObserved).not.toHaveBeenCalled();
    });

    it('accepts a healthy live child without debug lines but does not save its identity', async () => {
        const port = await heldPort();
        vi.useFakeTimers();
        const child = new FakeChild();
        const onIdentityObserved = vi.fn();
        const identityProbe = vi.fn(async () => 'expected');
        const connector = new SshConnector({
            processStarter: () => child, identityProbe, healthChecker: async () => true,
            onIdentityObserved, readinessPollMs: 100,
        });
        connectors.push(connector);
        try {
            const pending = connector.connect(fakeServer(port));
            await vi.advanceTimersByTimeAsync(2999);
            expect(connector.getState('remote')?.status).toBe('connecting');
            await vi.advanceTimersByTimeAsync(1);
            expect(await pending).toMatchObject({ status: 'online' });
            expect(onIdentityObserved).not.toHaveBeenCalled();
            expect(identityProbe).not.toHaveBeenCalled();
            expect(child.killed).toBe(false);
        } finally {
            vi.useRealTimers();
        }
    });

    it('saves identity on the quick path when ssh confirms the forward', async () => {
        const port = await heldPort();
        const child = new FakeChild();
        const onIdentityObserved = vi.fn();
        const connector = new SshConnector({
            processStarter: () => child, identityProbe: async () => 'expected', healthChecker: async () => true,
            onIdentityObserved, readinessPollMs: 1,
        });
        connectors.push(connector);
        const server = fakeServer(port);
        const pending = connector.connect(server);
        child.stderr.emit('data', `debug1: Local forwarding listening on 127.0.0.1 port ${port}.\ndebug1: Entering interactive session.\n`);
        expect(await pending).toMatchObject({ status: 'online' });
        expect(onIdentityObserved).toHaveBeenCalledWith(server, 'expected');
    });

    it('handles a forward failure during the unconfirmed grace period without reporting online', async () => {
        const port = await heldPort();
        vi.useFakeTimers();
        const child = new FakeChild();
        const onStateChanged = vi.fn();
        const connector = new SshConnector({
            processStarter: () => child, identityProbe: async () => 'different', healthChecker: async () => true,
            onStateChanged, readinessPollMs: 100, initialReconnectBackoffMs: 100_000,
        });
        connectors.push(connector);
        try {
            const pending = connector.connect(fakeServer(port, 'expected'));
            const result = expect(pending).rejects.toThrow('identity does not match');
            await vi.advanceTimersByTimeAsync(2999);
            expect(connector.getState('remote')?.status).toBe('connecting');
            expect(onStateChanged).not.toHaveBeenCalled();
            failForward(child);
            await result;
            expect(connector.getState('remote')?.status).toBe('failed');
            expect(onStateChanged).toHaveBeenCalledTimes(1);
        } finally {
            vi.useRealTimers();
        }
    });

    it('revokes an adopted endpoint immediately when another health check sees a different identity', async () => {
        const port = await heldPort();
        let observed = 'expected';
        const connector = new SshConnector({
            processStarter: () => {
                const child = new FakeChild();
                queueMicrotask(() => failForward(child));
                return child;
            },
            identityProbe: async () => observed, healthChecker: async () => true,
            readinessPollMs: 1, adoptedHealthIntervalMs: 100_000, initialReconnectBackoffMs: 100_000,
        });
        connectors.push(connector);
        await connector.connect(fakeServer(port, 'expected'));
        observed = 'different';
        expect(connector.observeAdoptedHealth('remote', observed)).toBe(false);
        expect(connector.getState('remote')?.status).not.toBe('online');
        await vi.waitFor(() => expect(connector.getState('remote')).toMatchObject({
            status: 'failed', lastError: expect.stringContaining('identity does not match'),
        }));
    });
});
