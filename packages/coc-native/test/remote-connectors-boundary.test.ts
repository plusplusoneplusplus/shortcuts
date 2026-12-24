import { describe, expect, it } from 'vitest';
/**
 * The Rust SSH/Dev Tunnel connector cores through the TypeScript wrapper. The
 * full state/event parity with the TypeScript they replaced is the trace
 * golden replayed by packages/coc/test/server/remote-connectors-golden.test.ts.
 */
import {
    createConnectorHealthWait, createDevTunnelConnectorCore, createSshConnectorCore, createSshOutput,
    isSshForwardBindError, sshCocNotAnswering, sshPortConflict,
} from '../src/remote-connectors';

const server = { id: 'srv', host: 'box', localPort: 4000 };

describe('SSH connector core', () => {
    it('spawns ssh -N and asks for a random draw before scheduling a retry', () => {
        const core = createSshConnectorCore({});
        const step = core.connect(server, false, 0);
        expect(step).toMatchObject({ action: 'start', generation: 0, effects: [] });
        const attempt = core.beginAttempt('srv', false, 0);
        expect(attempt).toEqual({ effectiveUrl: 'http://127.0.0.1:4000', child: 1, command: 'ssh',
            args: ['-N', '-o', 'ExitOnForwardFailure=yes', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3', '--', 'box'] });
        const failed = core.attemptFailed('srv', 0, 'down', false, 10);
        expect(failed.effects.map(e => e.kind)).toEqual(['kill', 'retry']);
        const scheduled = core.scheduleRetry('srv', 0.5, 10);
        expect(scheduled[0]).toMatchObject({ kind: 'setTimer', delayMs: 2000, generation: 0, id: 'srv' });
        expect(scheduled[1]).toMatchObject({ kind: 'log', level: 'warn', message: 'SSH tunnel to srv (box) failed: down; next retry in 2s' });
        expect(core.state('srv')).toMatchObject({ status: 'failed', consecutiveFailures: 1, nextRetryAt: 2010 });
    });

    it('treats auth failures as permanent and stale attempts as cancelled', () => {
        const core = createSshConnectorCore({});
        core.connect(server, false, 0);
        const { child } = core.beginAttempt('srv', false, 0);
        core.childStderr('srv', child!, 'user@box: Permission denied (publickey).\n');
        expect(core.childExit('srv', child!, 255, null, 5)).toEqual([
            { kind: 'abort', id: 'srv', message: 'ssh process exited unexpectedly with code 255: user@box: Permission denied (publickey).', permanent: true },
        ]);
        expect(core.reconnect(server, 6).generation).toBe(1);
        expect(core.attemptSucceeded('srv', 0, 7).current).toBe(false);
        expect(() => { core.dispose(8); core.connect(server, false, 9); }).toThrow('SSH connector is disposed');
    });

    it('retains a verified forward and retries health without increasing SSH backoff', () => {
        const core = createSshConnectorCore({});
        const { generation } = core.connect(server, false, 0);
        const { child } = core.beginAttempt('srv', false, 0);
        const failure = core.forwardUnhealthy('srv', generation, 'CoC is down', 100);
        expect(failure.effects.map(effect => effect.kind)).toEqual(['retry']);
        const scheduled = core.scheduleRetry('srv', 0.99, 100);
        expect(scheduled[0]).toMatchObject({ kind: 'setTimer', delayMs: 5000 });
        expect(core.retryDue('srv', scheduled[0].token!, generation, false)).toBe(true);
        expect(core.beginAttempt('srv', true, 5100).child).toBeUndefined();
        core.forwardUnhealthy('srv', generation, 'CoC is down', 5200);
        expect(core.scheduleRetry('srv', 0, 5200)[0].delayMs).toBe(5000);
        expect(core.disconnect('srv', 5300).effects).toContainEqual({ kind: 'kill', token: child });
        expect(core.forwardUnhealthy('srv', generation, 'late probe', 5400).current).toBe(false);
    });

    it('does not spawn or schedule SSH retries for an adopted forward that is temporarily unhealthy', () => {
        const core = createSshConnectorCore({});
        const { generation } = core.connect(server, false, 0);
        const { child } = core.beginAttempt('srv', false, 0);
        core.childExit('srv', child!, 255, null, 1);
        core.attemptSucceeded('srv', generation, 2);
        const failed = core.forwardUnhealthy('srv', generation, 'CoC is down', 3);
        expect(failed.state?.status).toBe('failed');
        expect(failed.effects.map(effect => effect.kind)).toEqual(['log']);
        expect(core.attemptSucceeded('srv', generation, 4).state?.status).toBe('online');
    });
});

describe('Dev Tunnel connector core', () => {
    it('classifies command errors, arms the six-hour renewal and retries a tunnel that went away', () => {
        const core = createDevTunnelConnectorCore();
        const { generation } = core.connect('t1', false);
        core.beginAttempt('t1', 0);
        const failed = core.attemptFailed('t1', generation, { code: 'ENOENT', message: 'spawn devtunnel ENOENT', stdout: '', stderr: '' }, 1);
        expect(failed.state).toMatchObject({ status: 'failed', lastError: 'devtunnel CLI is not installed or not on PATH' });
        const next = core.connect('t1', false);
        const list = core.portList('t1', next.generation, '4000 http https://t1-4000.x.devtunnels.ms/', '');
        expect(list).toMatchObject({ current: true, port: 4000, command: 'devtunnel', args: ['connect', 't1'] });
        const ok = core.attemptSucceeded('t1', next.generation, 4000, list.publicUrl ?? undefined, 2);
        expect(ok.effects).toEqual([{ kind: 'setTimer', id: 't1', token: 2, generation: 0, delayMs: 6 * 60 * 60 * 1000 }]);
        expect(core.timerDue('t1', 2, 0, false)).toBe('renew');
        // The remote went away: retried in 2 s, the backoff doubling from there.
        expect(core.childExit('t1', list.child!, null, 'SIGTERM', 3)).toEqual([
            { kind: 'setTimer', id: 't1', token: 3, generation: 1, delayMs: 2000 },
            { kind: 'log', level: 'info', message: 'Dev Tunnel t1 failed: devtunnel connect exited unexpectedly signal SIGTERM; next retry in 2s' },
        ]);
        expect(core.state('t1')).toMatchObject({ status: 'failed', lastError: 'devtunnel connect exited unexpectedly signal SIGTERM' });
        expect(core.timerDue('t1', 3, 1, false)).toBe('retry');
    });
});

describe('connector health wait', () => {
    it('bounds each request by the time left and names the last error', () => {
        const wait = createConnectorHealthWait('SSH tunnel', 1000, 5000, 0);
        expect(wait.nextAttempt(0)).toBe(1000);
        expect(wait.nextAttempt(999.5)).toBe(1);
        expect(wait.nextAttempt(1001)).toBeNull();
        expect(wait.shouldPollAgain(1000)).toBe(false);
        expect(wait.timeoutMessage()).toBe('SSH tunnel did not become healthy within 1000ms');
        wait.recordError('connect ECONNREFUSED');
        expect(wait.timeoutMessage()).toBe('SSH tunnel did not become healthy within 1000ms: connect ECONNREFUSED');
    });
});

describe('ssh output', () => {
    it('confirms the forward, keeps error lines and explains a timeout', () => {
        const output = createSshOutput(4000);
        expect(output.timeoutMessage('Box')).toBeNull();
        expect(output.push('debug1: Connection established.\nWarning: ad')).toBe('');
        expect(output.timeoutMessage('Box')).toBe("Connected to Box, but SSH sign-in didn't finish.");
        expect(output.push('ded key\ndebug1: Local forwarding listening on ::1 port 4000.\n')).toBe('Warning: added key\n');
        expect(output.push('debug1: Local forwarding listening on 127.0.0.1 port 4000.\ndebug1: Entering interactive session.\n')).toBe('');
        expect([output.confirmed(), output.failed()]).toEqual([true, false]);
        expect(output.timeoutMessage('Box')).toBe(sshCocNotAnswering('Box'));
        output.push('bind: Address already in use');
        expect(output.failed()).toBe(false);
        expect(output.end()).toBe('bind: Address already in use\n');
        expect(output.failed()).toBe(true);
    });

    it('tells a taken port from other errors', () => {
        expect(isSshForwardBindError('Could not request local forwarding.')).toBe(true);
        expect(isSshForwardBindError('Permission denied (publickey).')).toBe(false);
        expect(sshPortConflict(4000, true, true)).toBe(
            'Local port 4000 is in use and the server identity does not match. Free the port or choose another local port.');
    });
});
