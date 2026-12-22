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
    const listener = createServer();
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
        expect(healthChecker).not.toHaveBeenCalled();
        failForward(child);
        await expect(pending).rejects.toThrow('did not answer as a CoC server');
        expect(onIdentityObserved).not.toHaveBeenCalled();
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
