/**
 * The Dev Tunnels capability through the real compiled addon: marshalling of
 * CLI results, the reconcile step machine, config text, and the host child's
 * events. The parsing itself is pinned in Rust (`core/tests/devtunnel.rs`) and
 * through the Node bridge (`test/devtunnel/native-parity.test.ts`).
 */

import { describe, expect, it } from 'vitest';

import { resetNativeAddonCache } from '../src/loader';
import { loadNativeDevTunnel, nativeDevTunnelStatus } from '../src/devtunnel';
import type { NativeDevTunnelHostEvent } from '../src/devtunnel';

resetNativeAddonCache();
// Deliberately unguarded: a missing or stale binary fails the suite.
const native = loadNativeDevTunnel();

describe('Dev Tunnels capability', () => {
    it('reports itself loaded', () => {
        expect(nativeDevTunnelStatus().loaded).toBe(true);
    });

    it('runs a command and returns a missing binary as data', async () => {
        const missing = await native.runDevTunnelCli('___no_such_devtunnel_binary___', ['create', 'x'], 5_000);
        expect(missing.exitCode).toBe(-1);
        expect(missing.spawnError?.code).toBe('ENOENT');

        const ran = await native.runDevTunnelCli(process.execPath, ['-e', 'process.stdout.write("4000 http"); process.exit(2)'], 10_000);
        expect(ran).toEqual({ exitCode: 2, stdout: '4000 http', stderr: '' });
    });

    it('steps through the reconciliation with caller-run results', () => {
        const ok = { exitCode: 0, stdout: '', stderr: '' };
        expect(native.devTunnelReconcileStep('box', 4000, [])).toEqual({ args: ['create', 'box'] });
        expect(native.devTunnelReconcileStep('box', 4000, [ok])).toEqual({ args: ['port', 'list', 'box'] });
        expect(native.devTunnelReconcileStep('box', 4000, [ok, { ...ok, stdout: '4000 http' }])).toEqual({
            result: { ok: true, port: 4000 },
        });
        expect(native.devTunnelReconcileStep('box', 4000, [{ exitCode: -1, stdout: '', stderr: '', spawnError: { code: 'ENOENT', message: 'x' } }]))
            .toEqual({ result: { ok: false, category: 'cli-missing', message: native.devTunnelErrorMessage('cli-missing'), detail: '' } });
    });

    it('validates and formats config text', () => {
        expect(native.parseDevTunnelConfigText('{')).toEqual({ error: 'desktop-devtunnel.json contains invalid JSON' });
        expect(native.parseDevTunnelConfigValue(undefined)).toEqual({ error: 'desktop-devtunnel.json is not a JSON object' });
        expect(native.formatDevTunnelConfig(JSON.stringify({ tunnelId: ' a ', enabled: true, version: 1 }))).toEqual({
            text: '{\n  "tunnelId": "a",\n  "enabled": true,\n  "version": 1\n}\n',
        });
    });

    it('keeps recovery state per host across native calls', () => {
        const first = new native.NativeDevTunnelHostRecovery();
        const second = new native.NativeDevTunnelHostRecovery();
        expect(first.attemptFailed(true)).toBe(true);
        expect(first.nextDelay(0.5)).toEqual({ delayMs: 2000, attempt: 1 });
        expect(first.attemptFailed(true)).toBe(false);
        expect(first.nextDelay(0.5)).toEqual({ delayMs: 4000, attempt: 2 });
        expect(second.attemptFailed(false)).toBe(false);
        expect(second.nextDelay(0.5)).toEqual({ delayMs: 2000, attempt: 1 });
        expect(first.probeResult(0)).toBe(false);
        expect(first.probeResult(undefined)).toBe(false);
        expect(first.probeResult(0)).toBe(true);
    });

    it('streams host output, then one exit', async () => {
        const events: NativeDevTunnelHostEvent[] = [];
        const exited = new Promise<void>((resolve) => {
            const host = new native.NativeDevTunnelHost(
                process.execPath,
                ['-e', 'console.log("Connect via browser: https://abc-4000.usw2.devtunnels.ms"); process.exit(3)'],
                (event) => {
                    events.push(event);
                    if (event.kind === 'exit') resolve();
                },
            );
            expect(host.pid).toBeGreaterThan(0);
        });
        await exited;
        const output = events.filter((e) => e.kind === 'output').map((e) => e.data).join('');
        expect(native.selectDevTunnelUrl(output, 4000)).toBe('https://abc-4000.usw2.devtunnels.ms');
        expect(events.at(-1)).toEqual({ kind: 'exit', code: 3 });
    });

    it('kills a running host', async () => {
        let resolveExit: (event: NativeDevTunnelHostEvent) => void = () => {};
        const exit = new Promise<NativeDevTunnelHostEvent>((resolve) => { resolveExit = resolve; });
        const host = new native.NativeDevTunnelHost(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], (event) => {
            if (event.kind === 'exit') resolveExit(event);
        });
        host.kill();
        const event = await exit;
        if (process.platform === 'win32') {
            expect(event.code).toBeTypeOf('number');
        } else {
            expect(event).toEqual({ kind: 'exit', signal: 'SIGKILL' });
        }
        host.kill();
    });

    it('throws when the host binary cannot be started', () => {
        expect(() => new native.NativeDevTunnelHost('___no_such_devtunnel_binary___', ['host', 'x'], () => {})).toThrow(/spawn/);
    });
});
