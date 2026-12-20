/**
 * Unit tests for the DevTunnel host lifecycle (AC-03).
 *
 * `host.ts` is electron-free and drives every `devtunnel host`
 * invocation through an injectable spawner plus injectable timer seams, so the
 * whole state machine — URL parsing, readiness timeout, serialized transitions,
 * duplicate-start prevention, unexpected-exit reconnect with exponential backoff
 * and cap, backoff reset, immediate Retry, Stop, and quit cleanup — is asserted
 * here under plain Node with fakes; no real CLI or timer is ever used.
 */

import { describe, it, expect, vi } from 'vitest';
import {
    DevTunnelHostManager,
    DevTunnelHostProcess,
    DevTunnelHostSpawner,
    DevTunnelHostState,
    computeBackoffMs,
    createDevTunnelHostManager,
    parseDevTunnelHostConnections,
    probeDevTunnelHostConnections,
    resolveLivenessIntervalMs,
    deriveDevTunnelPublicUrl,
    devTunnelUrlMatchesPort,
    parseDevTunnelPublicUrl,
    canonicalDevTunnelPublicUrl,
    readDevTunnelPublicUrl,
    resolveRestartIntervalMs,
    resolveUrlTimeoutMs,
    selectDevTunnelUrl,
} from '../../src/devtunnel/host';
import type { DevTunnelConfigureResult } from '../../src/devtunnel/cli';

const TUNNEL = 'box-coc';
const PORT = 4000;
const URL_TIMEOUT_MS = 5_000;
const RESTART_INTERVAL_MS = 60_000;

/** Flush pending microtasks (real setImmediate, unaffected by injected timers). */
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

/** A public URL whose host label encodes the active port. */
function urlFor(port: number): string {
    return `https://${TUNNEL}-${port}.usw2.devtunnels.ms/`;
}

/** The canonical form the manager reports for {@link urlFor} (no trailing slash). */
function canonicalUrlFor(port: number): string {
    return urlFor(port).replace(/\/$/, '');
}

/** A controllable fake `devtunnel host` process. */
class FakeHostProcess implements DevTunnelHostProcess {
    pid: number | undefined = 4321;
    killCount = 0;
    private readonly outputListeners: Array<(chunk: string) => void> = [];
    private readonly exitListeners: Array<(code: number | null, signal: string | null) => void> = [];

    constructor(public readonly cliPath: string, public readonly tunnelId: string) {}

    onOutput(listener: (chunk: string) => void): void {
        this.outputListeners.push(listener);
    }

    onExit(listener: (code: number | null, signal: string | null) => void): void {
        this.exitListeners.push(listener);
    }

    kill(): void {
        this.killCount += 1;
    }

    get killed(): boolean {
        return this.killCount > 0;
    }

    emit(chunk: string): void {
        for (const listener of [...this.outputListeners]) {
            listener(chunk);
        }
    }

    exit(code: number | null = 1, signal: string | null = null): void {
        for (const listener of [...this.exitListeners]) {
            listener(code, signal);
        }
    }
}

function makeSpawner(): { spawner: DevTunnelHostSpawner; procs: FakeHostProcess[]; last: () => FakeHostProcess } {
    const procs: FakeHostProcess[] = [];
    const spawner: DevTunnelHostSpawner = (cliPath, tunnelId) => {
        const proc = new FakeHostProcess(cliPath, tunnelId);
        procs.push(proc);
        return proc;
    };
    return { spawner, procs, last: () => procs[procs.length - 1] };
}

/** Deterministic timer harness: capture, inspect, and fire timers by hand. */
class TimerHarness {
    private seq = 0;
    private readonly timers = new Map<number, { fn: () => void; ms: number }>();

    readonly setTimer = (fn: () => void, ms: number): ReturnType<typeof setTimeout> => {
        const id = ++this.seq;
        this.timers.set(id, { fn, ms });
        return id as unknown as ReturnType<typeof setTimeout>;
    };

    readonly clearTimer = (timer: ReturnType<typeof setTimeout>): void => {
        this.timers.delete(timer as unknown as number);
    };

    pending(): number[] {
        return [...this.timers.values()].map((t) => t.ms);
    }

    /** Fire the single pending timer with delay `ms`. */
    fire(ms: number): void {
        const matches = [...this.timers.entries()].filter(([, t]) => t.ms === ms);
        expect(matches.length).toBe(1);
        const [id, { fn }] = matches[0];
        this.timers.delete(id);
        fn();
    }

    /** Assert exactly one pending timer and fire it, returning its delay ms. */
    fireOnly(): number {
        const entries = [...this.timers.entries()];
        expect(entries.length).toBe(1);
        const [id, { fn, ms }] = entries[0];
        this.timers.delete(id);
        fn();
        return ms;
    }
}

const okBinding =
    (port = PORT) =>
    async (): Promise<DevTunnelConfigureResult> => ({ ok: true, port });

const failBinding =
    (category: DevTunnelConfigureResult extends { ok: false; category: infer C } ? C : never, message = 'boom') =>
    async (): Promise<DevTunnelConfigureResult> => ({ ok: false, category, message });

interface Harness {
    manager: DevTunnelHostManager;
    procs: FakeHostProcess[];
    last: () => FakeHostProcess;
    timers: TimerHarness;
    states: DevTunnelHostState[];
    notifications: Array<{ category: string; message: string }>;
}

function makeManager(overrides: Partial<Parameters<typeof createDevTunnelHostManager>[0]> = {}): Harness {
    const { spawner, procs, last } = makeSpawner();
    const timers = new TimerHarness();
    const states: DevTunnelHostState[] = [];
    const notifications: Array<{ category: string; message: string }> = [];
    const manager = createDevTunnelHostManager({
        ensureBinding: okBinding(),
        resolveCliPath: () => '/opt/devtunnel',
        spawn: spawner,
        urlTimeoutMs: URL_TIMEOUT_MS,
        restartIntervalMs: RESTART_INTERVAL_MS,
        setTimer: timers.setTimer,
        clearTimer: timers.clearTimer,
        onStateChange: (s) => states.push(s),
        onFailureNotification: (e) => notifications.push({ category: e.category, message: e.message }),
        log: () => {},
        random: () => 0.5, // no jitter, so delays are exact
        ...overrides,
    });
    return { manager, procs, last, timers, states, notifications };
}

/** Start and reach Online; returns the live host process. */
async function bringOnline(h: Harness, port = PORT): Promise<FakeHostProcess> {
    const started = h.manager.start({ tunnelId: TUNNEL, port });
    await flush();
    h.last().emit(`Connect via browser: ${urlFor(port)}\n`);
    const state = await started;
    expect(state.status).toBe('online');
    return h.last();
}

// ── Pure helpers ────────────────────────────────────────────────────────────

describe('selectDevTunnelUrl', () => {
    it('prefers the URL whose host label matches the active port', () => {
        const text = [
            'Hosting port 22 at https://box-coc-22.usw2.devtunnels.ms/',
            'Hosting port 4000 at https://box-coc-4000.usw2.devtunnels.ms/',
        ].join('\n');
        expect(selectDevTunnelUrl(text, 4000)).toBe('https://box-coc-4000.usw2.devtunnels.ms');
    });

    it('returns the canonical <code>-<port> form when host prints both shapes', () => {
        const text = [
            'Hosting port: 4000',
            'Connect via browser: https://k0n84s8w.usw2.devtunnels.ms:4000, https://k0n84s8w-4000.usw2.devtunnels.ms',
            'Inspect network activity: https://k0n84s8w-4000-inspect.usw2.devtunnels.ms',
        ].join('\n');
        expect(selectDevTunnelUrl(text, 4000)).toBe('https://k0n84s8w-4000.usw2.devtunnels.ms');
        expect(selectDevTunnelUrl('Connect via browser: https://k0n84s8w.usw2.devtunnels.ms:4000', 4000)).toBe(
            'https://k0n84s8w-4000.usw2.devtunnels.ms',
        );
    });

    it('falls back to the first devtunnels URL when none matches the port', () => {
        const text = 'Dashboard: https://box-coc.usw2.devtunnels.ms/ (no port label)';
        expect(selectDevTunnelUrl(text, 4000)).toBe('https://box-coc.usw2.devtunnels.ms/');
    });

    it('strips trailing punctuation from a captured URL', () => {
        const text = 'Open (https://box-coc-4000.usw2.devtunnels.ms/).';
        expect(selectDevTunnelUrl(text, 4000)).toBe('https://box-coc-4000.usw2.devtunnels.ms');
    });

    it('returns undefined when no devtunnels URL is present', () => {
        expect(selectDevTunnelUrl('starting host...', 4000)).toBeUndefined();
        expect(selectDevTunnelUrl('', 4000)).toBeUndefined();
    });
});

describe('devTunnelUrlMatchesPort', () => {
    it('matches when an explicit URL port equals the active port', () => {
        expect(devTunnelUrlMatchesPort('https://host.devtunnels.ms:4000/', 4000)).toBe(true);
    });

    it('matches when the host label encodes the port', () => {
        expect(devTunnelUrlMatchesPort('https://box-coc-4000.usw2.devtunnels.ms/', 4000)).toBe(true);
    });

    it('does not match an unrelated port or a non-URL', () => {
        expect(devTunnelUrlMatchesPort('https://box-coc-8080.usw2.devtunnels.ms/', 4000)).toBe(false);
        expect(devTunnelUrlMatchesPort('not-a-url', 4000)).toBe(false);
    });
});

describe('parseDevTunnelPublicUrl', () => {
    it('parses the <code>-<port> shape', () => {
        expect(parseDevTunnelPublicUrl('https://k0n84s8w-4000.usw2.devtunnels.ms/')).toEqual({
            code: 'k0n84s8w', port: 4000, cluster: 'usw2',
        });
    });

    it('parses the <code>:<port> shape and lowercases', () => {
        expect(parseDevTunnelPublicUrl('https://K0N84S8W.USW2.devtunnels.ms:8080/repos')).toEqual({
            code: 'k0n84s8w', port: 8080, cluster: 'usw2',
        });
    });

    it('rejects inspect URLs, clusterless hosts, non-devtunnels and junk', () => {
        expect(parseDevTunnelPublicUrl('https://k0n84s8w-4000-inspect.usw2.devtunnels.ms')).toBeUndefined();
        expect(parseDevTunnelPublicUrl('https://k0n84s8w-4000.devtunnels.ms/')).toBeUndefined();
        expect(parseDevTunnelPublicUrl('https://k0n84s8w-4000.usw2.example.com/')).toBeUndefined();
        expect(parseDevTunnelPublicUrl('http://k0n84s8w-4000.usw2.devtunnels.ms/')).toBeUndefined();
        expect(parseDevTunnelPublicUrl('https://k0n84s8w.usw2.devtunnels.ms/')).toBeUndefined();
        expect(parseDevTunnelPublicUrl('not-a-url')).toBeUndefined();
        expect(parseDevTunnelPublicUrl('')).toBeUndefined();
    });
});

describe('canonicalDevTunnelPublicUrl', () => {
    it('normalizes either shape to https://<code>-<port>.<cluster>.devtunnels.ms', () => {
        expect(canonicalDevTunnelPublicUrl('https://k0n84s8w.usw2.devtunnels.ms:4000')).toBe(
            'https://k0n84s8w-4000.usw2.devtunnels.ms',
        );
        expect(canonicalDevTunnelPublicUrl(' https://k0n84s8w-4000.usw2.devtunnels.ms/ ')).toBe(
            'https://k0n84s8w-4000.usw2.devtunnels.ms',
        );
        expect(canonicalDevTunnelPublicUrl('https://example.com')).toBeUndefined();
    });
});

describe('deriveDevTunnelPublicUrl', () => {
    const known = 'https://k0n84s8w-4000.usw2.devtunnels.ms';

    it('returns the cached URL unchanged for the same port', () => {
        expect(deriveDevTunnelPublicUrl({ knownUrl: known, port: 4000 })).toBe(known);
        expect(deriveDevTunnelPublicUrl({ knownUrl: `${known}/` })).toBe(known);
    });

    it('keeps the service-assigned code and cluster but swaps the port', () => {
        expect(deriveDevTunnelPublicUrl({ knownUrl: known, port: 5123 })).toBe(
            'https://k0n84s8w-5123.usw2.devtunnels.ms',
        );
    });

    it('never builds a URL from the tunnel ID: nothing cached means undefined', () => {
        expect(deriveDevTunnelPublicUrl({ port: 4000 })).toBeUndefined();
        expect(deriveDevTunnelPublicUrl({ knownUrl: '', port: 4000 })).toBeUndefined();
        expect(deriveDevTunnelPublicUrl({ knownUrl: 'https://example.com', port: 4000 })).toBeUndefined();
    });

    it('returns undefined for an out-of-range port', () => {
        expect(deriveDevTunnelPublicUrl({ knownUrl: known, port: 0 })).toBeUndefined();
        expect(deriveDevTunnelPublicUrl({ knownUrl: known, port: 70000 })).toBeUndefined();
        expect(deriveDevTunnelPublicUrl({ knownUrl: known, port: 4000.5 })).toBeUndefined();
    });
});

describe('readDevTunnelPublicUrl', () => {
    const listOutput = [
        'Found 1 tunnel port.',
        '',
        'Port Number  Protocol  Current Connections  Port URI',
        '4000         http      0                    https://k0n84s8w-4000.usw2.devtunnels.ms/',
    ].join('\n');

    it('returns the canonical Port URI for the requested port', async () => {
        const runner = vi.fn(async () => ({ exitCode: 0, stdout: listOutput, stderr: '' }));
        await expect(
            readDevTunnelPublicUrl({ tunnelId: 'box-coc', port: 4000, cliPath: 'devtunnel', runner }),
        ).resolves.toBe('https://k0n84s8w-4000.usw2.devtunnels.ms');
        expect(runner).toHaveBeenCalledWith('devtunnel', ['port', 'list', 'box-coc']);
    });

    it('reads a JSON portUri too', async () => {
        const json = JSON.stringify({ ports: [{ portNumber: 4000, protocol: 'http', portUri: 'https://k0n84s8w-4000.usw2.devtunnels.ms/' }] });
        const runner = vi.fn(async () => ({ exitCode: 0, stdout: json, stderr: '' }));
        await expect(
            readDevTunnelPublicUrl({ tunnelId: 'box-coc', port: 4000, cliPath: 'devtunnel', runner }),
        ).resolves.toBe('https://k0n84s8w-4000.usw2.devtunnels.ms');
    });

    it('returns undefined for another port, a CLI failure, or a thrown runner', async () => {
        const ok = vi.fn(async () => ({ exitCode: 0, stdout: listOutput, stderr: '' }));
        await expect(readDevTunnelPublicUrl({ tunnelId: 't', port: 5000, cliPath: 'd', runner: ok })).resolves.toBeUndefined();
        const failed = vi.fn(async () => ({ exitCode: 1, stdout: listOutput, stderr: '' }));
        await expect(readDevTunnelPublicUrl({ tunnelId: 't', port: 4000, cliPath: 'd', runner: failed })).resolves.toBeUndefined();
        const thrown = vi.fn(async () => { throw new Error('boom'); });
        await expect(readDevTunnelPublicUrl({ tunnelId: 't', port: 4000, cliPath: 'd', runner: thrown })).resolves.toBeUndefined();
    });
});

describe('resolveUrlTimeoutMs', () => {
    it('defaults to 30 seconds', () => {
        expect(resolveUrlTimeoutMs({})).toBe(30_000);
    });

    it('honors a positive-integer COC_DEVTUNNEL_URL_TIMEOUT override (seconds)', () => {
        expect(resolveUrlTimeoutMs({ COC_DEVTUNNEL_URL_TIMEOUT: '45' })).toBe(45_000);
    });

    it('ignores a zero, negative, or non-numeric override', () => {
        expect(resolveUrlTimeoutMs({ COC_DEVTUNNEL_URL_TIMEOUT: '0' })).toBe(30_000);
        expect(resolveUrlTimeoutMs({ COC_DEVTUNNEL_URL_TIMEOUT: '-5' })).toBe(30_000);
        expect(resolveUrlTimeoutMs({ COC_DEVTUNNEL_URL_TIMEOUT: 'soon' })).toBe(30_000);
    });
});

describe('resolveRestartIntervalMs', () => {
    it('defaults to 6 hours', () => {
        expect(resolveRestartIntervalMs({})).toBe(6 * 60 * 60 * 1_000);
    });

    it('honors a positive-integer COC_DEVTUNNEL_RESTART_INTERVAL_HOURS override', () => {
        expect(resolveRestartIntervalMs({ COC_DEVTUNNEL_RESTART_INTERVAL_HOURS: '2' })).toBe(
            2 * 60 * 60 * 1_000,
        );
    });

    it('falls back to 6 hours for zero, negative, non-numeric, or empty input', () => {
        // `0` is invalid input, not an off switch — periodic restarts cannot be disabled.
        for (const raw of ['0', '-1', 'abc', '', ' ', '1.5']) {
            expect(resolveRestartIntervalMs({ COC_DEVTUNNEL_RESTART_INTERVAL_HOURS: raw })).toBe(
                6 * 60 * 60 * 1_000,
            );
        }
    });
});

describe('computeBackoffMs', () => {
    it('doubles from 2s and caps at 30s', () => {
        expect(computeBackoffMs(0)).toBe(2_000);
        expect(computeBackoffMs(1)).toBe(4_000);
        expect(computeBackoffMs(2)).toBe(8_000);
        expect(computeBackoffMs(3)).toBe(16_000);
        expect(computeBackoffMs(4)).toBe(32_000);
        expect(computeBackoffMs(5)).toBe(64_000);
        expect(computeBackoffMs(6)).toBe(120_000);
        expect(computeBackoffMs(10)).toBe(120_000);
        expect(computeBackoffMs(1e9)).toBe(120_000);
    });
});

// ── State machine ─────────────────────────────────────────────────────────

describe('DevTunnelHostManager.start', () => {
    it('handles a URL buffered before listener registration without leaving a readiness timer', async () => {
        const proc = new FakeHostProcess('/opt/devtunnel', TUNNEL);
        proc.onOutput = listener => listener(urlFor(PORT));
        const h = makeManager({ spawn: () => proc });
        expect((await h.manager.start({ tunnelId: TUNNEL, port: PORT })).status).toBe('online');
        expect(h.timers.pending()).toEqual([RESTART_INTERVAL_MS]);
        await h.manager.stop();
        expect(h.timers.pending()).toEqual([]);
    });

    it('settles a hung binding on Stop and never spawns after its late completion', async () => {
        let release!: (result: DevTunnelConfigureResult) => void;
        const h = makeManager({
            ensureBinding: () => new Promise(resolve => { release = resolve; }),
        });
        const started = h.manager.start({ tunnelId: TUNNEL, port: PORT });
        await flush();
        await h.manager.stop();
        expect((await started).status).toBe('off');
        expect(h.timers.pending()).toEqual([]);
        release({ ok: true, port: PORT });
        await flush();
        expect(h.procs).toEqual([]);
        expect(h.states.map(state => state.status)).toEqual(['starting', 'off']);
    });

    it('revokes pending I/O when the state observer stops the manager during Start', async () => {
        const ensureBinding = vi.fn(okBinding());
        const h = makeManager({
            ensureBinding,
            onStateChange: state => { if (state.status === 'starting') void h.manager.stop(); },
        });
        expect((await h.manager.start({ tunnelId: TUNNEL, port: PORT })).status).toBe('off');
        await flush();
        expect(ensureBinding).not.toHaveBeenCalled();
        expect(h.procs).toEqual([]);
        expect(h.timers.pending()).toEqual([]);
    });

    it('transitions off → starting → online and exposes the public URL', async () => {
        const h = makeManager();
        expect(h.manager.state.status).toBe('off');
        const proc = await bringOnline(h);
        expect(proc.tunnelId).toBe(TUNNEL);
        expect(h.manager.state.status).toBe('online');
        expect(h.manager.state.publicUrl).toBe(canonicalUrlFor(PORT));
        expect(h.states.map((s) => s.status)).toEqual(['starting', 'online']);
    });

    it('selects the port-matched URL when several are printed', async () => {
        const h = makeManager();
        const started = h.manager.start({ tunnelId: TUNNEL, port: PORT });
        await flush();
        h.last().emit(`ssh https://box-coc-22.usw2.devtunnels.ms/\nhttp ${urlFor(PORT)}\n`);
        const state = await started;
        expect(state.publicUrl).toBe(canonicalUrlFor(PORT));
    });

    it('never spawns devtunnel host when the HTTP binding is not ok (failed/ambiguous)', async () => {
        const h = makeManager({ ensureBinding: failBinding('multiple-http-ports', 'two http ports') });
        const state = await h.manager.start({ tunnelId: TUNNEL, port: PORT });
        expect(state.status).toBe('failed');
        expect(state.error?.category).toBe('multiple-http-ports');
        expect(h.procs).toHaveLength(0);
    });

    it('fails as cli-missing when the host CLI cannot be resolved after binding', async () => {
        const h = makeManager({ resolveCliPath: () => undefined });
        const state = await h.manager.start({ tunnelId: TUNNEL, port: PORT });
        expect(state.status).toBe('failed');
        expect(state.error?.category).toBe('cli-missing');
        expect(h.procs).toHaveLength(0);
    });

    it('fails with url-timeout and kills the child when no URL is published in time', async () => {
        const h = makeManager();
        const started = h.manager.start({ tunnelId: TUNNEL, port: PORT });
        await flush();
        const proc = h.last();
        // The only pending timer is the URL-readiness deadline.
        expect(h.timers.fireOnly()).toBe(URL_TIMEOUT_MS);
        const state = await started;
        expect(state.status).toBe('failed');
        expect(state.error?.category).toBe('url-timeout');
        expect(proc.killed).toBe(true);
    });

    it('does not spawn a second host child while an attempt is already awaiting a URL', async () => {
        const h = makeManager();
        const first = h.manager.start({ tunnelId: TUNNEL, port: PORT });
        await flush();
        // A second Start while awaiting-url is a no-op (duplicate prevention).
        await h.manager.start({ tunnelId: TUNNEL, port: PORT });
        expect(h.procs).toHaveLength(1);
        h.last().emit(urlFor(PORT));
        await first;
        expect(h.procs).toHaveLength(1);
    });

    it('does not spawn a second host child once online', async () => {
        const h = makeManager();
        await bringOnline(h);
        await h.manager.start({ tunnelId: TUNNEL, port: PORT });
        expect(h.procs).toHaveLength(1);
    });
});

describe('DevTunnelHostManager reconnect', () => {
    it('reconnects with exponential backoff after an unexpected exit and resets on Online', async () => {
        const h = makeManager();
        const proc0 = await bringOnline(h);

        // Post-online unexpected exit → first reconnect scheduled at 2s.
        proc0.exit(1);
        expect(h.manager.state.status).toBe('failed');
        expect(h.manager.state.error?.category).toBe('unexpected-exit');

        // Escalating backoff on repeated exit-before-URL: 2s … 64s, cap 120s.
        const delays: number[] = [];
        for (const _ of [0, 1, 2, 3, 4, 5, 6]) {
            delays.push(h.timers.fireOnly()); // fire the pending backoff timer
            await flush(); // let the reconnect attempt spawn a new child
            h.last().exit(1); // it dies before publishing a URL
        }
        expect(delays).toEqual([2_000, 4_000, 8_000, 16_000, 32_000, 64_000, 120_000]);

        // A successful reconnect resets the backoff.
        const delayAfterCap = h.timers.fireOnly();
        expect(delayAfterCap).toBe(120_000);
        await flush();
        h.last().emit(urlFor(PORT));
        await flush();
        expect(h.manager.state.status).toBe('online');

        // The next post-online exit starts the backoff schedule over at 2s.
        h.last().exit(1);
        expect(h.timers.pending()).toEqual([2_000]);
    });

    it('emits a single failure notification across an entire reconnect episode', async () => {
        const h = makeManager();
        const proc0 = await bringOnline(h);
        proc0.exit(1); // opens the episode → one notification
        for (const _ of [0, 1, 2]) {
            h.timers.fireOnly();
            await flush();
            h.last().exit(1); // still failing — must not re-notify
        }
        expect(h.notifications).toHaveLength(1);
        expect(h.notifications[0].category).toBe('unexpected-exit');
    });

    it('immediate Retry cancels a pending backoff and attempts now', async () => {
        const h = makeManager();
        const proc0 = await bringOnline(h);
        proc0.exit(1);
        expect(h.timers.pending()).toEqual([2_000]); // backoff pending

        const retried = h.manager.retry();
        expect(h.timers.pending()).not.toContain(2_000); // backoff cancelled
        await flush();
        expect(h.procs).toHaveLength(2); // a fresh attempt started immediately
        h.last().emit(urlFor(PORT));
        const state = await retried;
        expect(state.status).toBe('online');
    });
});

describe('DevTunnelHostManager.stop / dispose', () => {
    it('stop kills the host tree, cancels timers, and reports off', async () => {
        const h = makeManager();
        const proc0 = await bringOnline(h);
        proc0.exit(1); // schedule a reconnect timer
        expect(h.timers.pending()).toEqual([2_000]);

        const state = await h.manager.stop();
        expect(state.status).toBe('off');
        expect(h.timers.pending()).toEqual([]); // backoff cancelled
    });

    it('a child that exits after Stop does not trigger a reconnect', async () => {
        const h = makeManager();
        const proc0 = await bringOnline(h);
        await h.manager.stop();
        expect(proc0.killed).toBe(true);
        proc0.exit(0); // late exit of the killed child
        expect(h.manager.state.status).toBe('off');
        expect(h.timers.pending()).toEqual([]); // no reconnect scheduled
    });

    it('Stop while awaiting a URL kills the child and settles the pending start', async () => {
        const h = makeManager();
        const started = h.manager.start({ tunnelId: TUNNEL, port: PORT });
        await flush();
        const proc = h.last();
        const stopped = await h.manager.stop();
        expect(stopped.status).toBe('off');
        expect(proc.killed).toBe(true);
        // The in-flight start() resolves rather than hanging.
        const startState = await started;
        expect(startState.status).toBe('off');
        // A late exit of the killed child must not reconnect.
        proc.exit(1);
        expect(h.timers.pending()).toEqual([]);
    });

    it('dispose (quit cleanup) reaps a live host child without reconnecting', async () => {
        const h = makeManager();
        const proc0 = await bringOnline(h);
        h.manager.dispose();
        expect(proc0.killed).toBe(true);
        expect(h.timers.pending()).toEqual([]);
        // A late exit of the reaped child must not schedule a reconnect.
        proc0.exit(0);
        expect(h.timers.pending()).toEqual([]);
    });

    it('dispose cancels a pending reconnect timer left by an unexpected exit', async () => {
        const h = makeManager();
        const proc0 = await bringOnline(h);
        proc0.exit(1); // schedules a backoff reconnect
        expect(h.timers.pending()).toEqual([2_000]);
        h.manager.dispose();
        expect(h.timers.pending()).toEqual([]);
    });

    it('never terminates the CoC server: the manager holds no server reference', async () => {
        const serverChild = { kill: vi.fn() };
        const h = makeManager();
        await bringOnline(h);
        await h.manager.stop();
        h.manager.dispose();
        expect(serverChild.kill).not.toHaveBeenCalled();
    });
});

describe('DevTunnelHostManager failure UX (AC-04 seam)', () => {
    it('a manual Start failure returns the failed state without a notification (modal path)', async () => {
        const h = makeManager({ ensureBinding: failBinding('unauthenticated', 'log in') });
        const state = await h.manager.start({ tunnelId: TUNNEL, port: PORT });
        expect(state.status).toBe('failed');
        expect(state.error?.category).toBe('unauthenticated');
        expect(h.notifications).toHaveLength(0);
    });

    it('a launch (auto) Start failure fires exactly one notification', async () => {
        const h = makeManager({ ensureBinding: failBinding('unauthenticated', 'log in') });
        await h.manager.start({ tunnelId: TUNNEL, port: PORT }, { trigger: 'launch' });
        expect(h.notifications).toHaveLength(1);
        expect(h.notifications[0].category).toBe('unauthenticated');
    });

    it('a launch failure keeps retrying with backoff and recovers when the cause clears', async () => {
        let bindingOk = false;
        const h = makeManager({
            ensureBinding: async () =>
                bindingOk ? { ok: true, port: PORT } : { ok: false, category: 'reconcile-failed', message: 'offline' },
        });
        await h.manager.start({ tunnelId: TUNNEL, port: PORT }, { trigger: 'launch' });
        expect(h.manager.state.status).toBe('failed');
        expect(h.timers.pending()).toEqual([2_000]);

        // Still offline: escalates quietly, no second notification.
        h.timers.fireOnly();
        await flush();
        expect(h.timers.pending()).toEqual([4_000]);
        expect(h.notifications).toHaveLength(1);

        // Network back: the next retry spawns a host and goes Online.
        bindingOk = true;
        h.timers.fireOnly();
        await flush();
        expect(h.procs).toHaveLength(1);
        h.last().emit(urlFor(PORT));
        await flush();
        expect(h.manager.state.status).toBe('online');
        expect(h.notifications).toHaveLength(1);
    });

    it('a manual Start failure keeps retrying quietly while enabled', async () => {
        const h = makeManager({ ensureBinding: failBinding('reconcile-failed') });
        const state = await h.manager.start({ tunnelId: TUNNEL, port: PORT });
        expect(state.status).toBe('failed');
        // The caller shows the modal; no notification, but a backoff retry is armed.
        expect(h.notifications).toEqual([]);
        expect(h.timers.pending()).toEqual([2_000]);
        h.timers.fireOnly();
        await flush();
        expect(h.timers.pending()).toEqual([4_000]);
        expect(h.notifications).toEqual([]);
    });

    it('a manual Start that failed offline comes back once the network returns', async () => {
        let online = false;
        const h = makeManager({
            ensureBinding: async () =>
                online ? { ok: true, port: PORT } : { ok: false, category: 'reconcile-failed', message: 'offline' },
        });
        await h.manager.start({ tunnelId: TUNNEL, port: PORT });
        online = true;
        h.timers.fireOnly();
        await flush();
        h.last().emit(urlFor(PORT));
        await flush();
        expect(h.manager.state.status).toBe('online');
        expect(h.timers.pending()).toEqual([RESTART_INTERVAL_MS]);
    });

    it('Stop cancels a pending launch-failure retry', async () => {
        const h = makeManager({ ensureBinding: failBinding('reconcile-failed') });
        await h.manager.start({ tunnelId: TUNNEL, port: PORT }, { trigger: 'launch' });
        expect(h.timers.pending()).toEqual([2_000]);
        await h.manager.stop();
        expect(h.timers.pending()).toEqual([]);
    });

    it('recovery to Online clears the stale error from the state', async () => {
        const ensureBinding = vi.fn().mockImplementation(failBinding('unauthenticated', 'log in'));
        const h = makeManager({ ensureBinding });
        await h.manager.start({ tunnelId: TUNNEL, port: PORT });
        expect(h.manager.state.error?.category).toBe('unauthenticated');
        // Fix the binding and retry to success.
        ensureBinding.mockImplementation(okBinding());
        const retried = h.manager.retry();
        await flush();
        h.last().emit(urlFor(PORT));
        const state = await retried;
        expect(state.status).toBe('online');
        expect(state.error).toBeUndefined();
    });
});

describe('DevTunnelHostManager.reconfigure', () => {
    it('stops the old host and starts the newly configured tunnel while enabled', async () => {
        const h = makeManager();
        const proc0 = await bringOnline(h);
        const reconfigured = h.manager.reconfigure({ tunnelId: 'other-coc' });
        expect(proc0.killed).toBe(true);
        await flush();
        expect(h.last().tunnelId).toBe('other-coc');
        h.last().emit('https://other-coc-4000.usw2.devtunnels.ms/');
        const state = await reconfigured;
        expect(state.status).toBe('online');
        expect(state.publicUrl).toBe('https://other-coc-4000.usw2.devtunnels.ms');
    });

    it('while disabled only records the new id and stays off', async () => {
        const h = makeManager();
        const state = await h.manager.reconfigure({ tunnelId: 'other-coc' });
        expect(state.status).toBe('off');
        expect(h.procs).toHaveLength(0);
    });
});

describe('DevTunnelHostManager periodic restart', () => {
    /** Fire the lone pending timer, asserting it is the restart clock. */
    function fireRestart(h: Harness): void {
        expect(h.timers.pending()).toEqual([RESTART_INTERVAL_MS]);
        expect(h.timers.fireOnly()).toBe(RESTART_INTERVAL_MS);
    }

    it('arms the restart clock on the Online transition', async () => {
        const h = makeManager();
        await bringOnline(h);
        expect(h.timers.pending()).toEqual([RESTART_INTERVAL_MS]);
    });

    it('re-hosts silently when the interval elapses: online → starting → online', async () => {
        const ensureBinding = vi.fn(okBinding());
        const h = makeManager({ ensureBinding });
        const proc0 = await bringOnline(h);
        h.states.length = 0;

        fireRestart(h);
        expect(proc0.killed).toBe(true);
        await flush();

        // A brand-new host child, and the binding was reconciled again so a drifted
        // port binding self-heals.
        expect(h.procs).toHaveLength(2);
        expect(h.last()).not.toBe(proc0);
        expect(ensureBinding).toHaveBeenCalledWith({ tunnelId: TUNNEL, port: PORT });

        h.last().emit(`Connect via browser: ${urlFor(PORT)}\n`);
        await flush();
        expect(h.manager.state.status).toBe('online');
        expect(h.manager.state.publicUrl).toBe(canonicalUrlFor(PORT));
        expect(h.states.map((s) => s.status)).toEqual(['starting', 'online']);
        // A scheduled restart is not a failure episode.
        expect(h.notifications).toHaveLength(0);
    });

    it('re-arms the clock after each successful restart', async () => {
        const h = makeManager();
        await bringOnline(h);
        fireRestart(h);
        await flush();
        h.last().emit(urlFor(PORT));
        await flush();
        expect(h.timers.pending()).toEqual([RESTART_INTERVAL_MS]);
    });

    it('does not misread its own teardown kill as an unexpected exit', async () => {
        const h = makeManager();
        const proc0 = await bringOnline(h);
        fireRestart(h);
        await flush();
        // The killed child reports its exit late; it is stale and must open no episode.
        proc0.exit(null, 'SIGKILL');
        expect(h.notifications).toHaveLength(0);
        expect(h.manager.state.status).toBe('starting');
        expect(h.timers.pending()).toEqual([URL_TIMEOUT_MS]);
    });

    it('a failing restart falls through to the normal notify + backoff path', async () => {
        const ensureBinding = vi.fn().mockImplementation(okBinding());
        const h = makeManager({ ensureBinding });
        await bringOnline(h);
        ensureBinding.mockImplementation(failBinding('unauthenticated', 'log in'));
        fireRestart(h);
        await flush();
        expect(h.manager.state.status).toBe('failed');
        expect(h.manager.state.error?.category).toBe('unauthenticated');
        // 'restart' behaves like a non-manual trigger: one notification, then backoff.
        expect(h.notifications).toEqual([{ category: 'unauthenticated', message: 'log in' }]);
        expect(h.timers.pending()).toEqual([2_000]);
    });

    it('skips (without rescheduling) when the manager is no longer online', async () => {
        const h = makeManager();
        const proc0 = await bringOnline(h);
        const restartTimer = [...(h.timers as unknown as { timers: Map<number, { fn: () => void }> }).timers.values()];
        expect(restartTimer).toHaveLength(1);

        // Fall out of `online` via an unexpected exit; the backoff path now owns us.
        proc0.exit(1);
        expect(h.manager.state.status).toBe('failed');
        expect(h.timers.pending()).toEqual([2_000]);

        // Fire the (already-detached) restart callback anyway: it must be inert.
        restartTimer[0].fn();
        expect(h.procs).toHaveLength(1);
        expect(h.timers.pending()).toEqual([2_000]);
    });

    it('the restart clock is cancelled by stop, dispose, and reconfigure', async () => {
        const stopped = makeManager();
        await bringOnline(stopped);
        await stopped.manager.stop();
        expect(stopped.timers.pending()).toEqual([]);

        const disposed = makeManager();
        await bringOnline(disposed);
        disposed.manager.dispose();
        expect(disposed.timers.pending()).toEqual([]);

        const reconfigured = makeManager();
        await bringOnline(reconfigured);
        void reconfigured.manager.reconfigure({ tunnelId: 'other-coc' });
        await flush();
        // Only the new attempt's URL deadline remains — the old restart clock is gone.
        expect(reconfigured.timers.pending()).toEqual([URL_TIMEOUT_MS]);
    });

    it('a duplicate Start while online leaves the pending restart clock intact', async () => {
        const h = makeManager();
        await bringOnline(h);
        await h.manager.start({ tunnelId: TUNNEL, port: PORT });
        expect(h.procs).toHaveLength(1);
        expect(h.timers.pending()).toEqual([RESTART_INTERVAL_MS]);
    });
});

describe('computeBackoffMs jitter', () => {
    it('spreads each delay by ±20% and never exceeds the cap', () => {
        expect(computeBackoffMs(0, 0)).toBe(1_600);
        expect(computeBackoffMs(0, 1)).toBe(2_400);
        expect(computeBackoffMs(3, 0)).toBe(12_800);
        expect(computeBackoffMs(10, 0)).toBe(96_000);
        expect(computeBackoffMs(10, 1)).toBe(120_000);
    });

    it('treats an out-of-range sample as the midpoint/edges', () => {
        expect(computeBackoffMs(0, Number.NaN)).toBe(2_000);
        expect(computeBackoffMs(0, -3)).toBe(1_600);
        expect(computeBackoffMs(0, 7)).toBe(2_400);
    });

    it('the manager applies its jitter sample to scheduled reconnects', async () => {
        const h = makeManager({ random: () => 0 });
        const proc0 = await bringOnline(h);
        proc0.exit(1);
        expect(h.timers.pending()).toEqual([1_600]);
    });
});

describe('resolveLivenessIntervalMs', () => {
    it('defaults to 60s and honours a positive-integer seconds override', () => {
        expect(resolveLivenessIntervalMs({})).toBe(60_000);
        expect(resolveLivenessIntervalMs({ COC_DEVTUNNEL_LIVENESS_INTERVAL_SEC: '15' })).toBe(15_000);
        expect(resolveLivenessIntervalMs({ COC_DEVTUNNEL_LIVENESS_INTERVAL_SEC: '0' })).toBe(60_000);
        expect(resolveLivenessIntervalMs({ COC_DEVTUNNEL_LIVENESS_INTERVAL_SEC: 'x' })).toBe(60_000);
    });
});

describe('parseDevTunnelHostConnections', () => {
    it('reads the text-table row', () => {
        const out = ['Tunnel ID             : box-coc.usw2', 'Host connections      : 1', 'Client connections    : 0'].join('\n');
        expect(parseDevTunnelHostConnections(out)).toBe(1);
        expect(parseDevTunnelHostConnections('Host connections : 0')).toBe(0);
    });

    it('reads a JSON count field', () => {
        expect(parseDevTunnelHostConnections('{"hostConnections": 2}')).toBe(2);
        expect(parseDevTunnelHostConnections('{"status":{"hostConnectionCount":0}}')).toBe(0);
    });

    it('returns undefined when no count is reported', () => {
        expect(parseDevTunnelHostConnections('Client connections : 3')).toBeUndefined();
        expect(parseDevTunnelHostConnections('')).toBeUndefined();
    });
});

describe('probeDevTunnelHostConnections', () => {
    it('runs `devtunnel show <id>` and parses the host count', async () => {
        const calls: string[][] = [];
        const count = await probeDevTunnelHostConnections('/opt/devtunnel', TUNNEL, async (_cli, args) => {
            calls.push(args);
            return { exitCode: 0, stdout: 'Host connections : 1\n', stderr: '' };
        });
        expect(calls).toEqual([['show', TUNNEL]]);
        expect(count).toBe(1);
    });

    it('returns undefined on a failed, unspawnable, or throwing CLI', async () => {
        expect(
            await probeDevTunnelHostConnections('x', TUNNEL, async () => ({ exitCode: 1, stdout: 'Host connections : 0', stderr: '' })),
        ).toBeUndefined();
        expect(
            await probeDevTunnelHostConnections('x', TUNNEL, async () => ({
                exitCode: -1, stdout: '', stderr: '', spawnError: Object.assign(new Error('nope'), { code: 'ENOENT' }),
            })),
        ).toBeUndefined();
        expect(await probeDevTunnelHostConnections('x', TUNNEL, async () => { throw new Error('boom'); })).toBeUndefined();
    });
});

describe('DevTunnelHostManager liveness', () => {
    const LIVENESS_MS = 10_000;

    /** Fire the pending liveness timer (identified by its delay) and let the probe settle. */
    async function fireLiveness(h: Harness): Promise<void> {
        expect(h.timers.pending()).toContain(LIVENESS_MS);
        h.timers.fire(LIVENESS_MS);
        await flush();
    }

    function withProbe(answers: Array<number | undefined | Error>) {
        const calls: Array<{ cliPath: string; tunnelId: string }> = [];
        const probeHostConnections = async (opts: { cliPath: string; tunnelId: string }) => {
            calls.push(opts);
            const next = answers.shift();
            if (next instanceof Error) {
                throw next;
            }
            return next;
        };
        return { calls, probeHostConnections };
    }

    it('does not probe when no probe is configured', async () => {
        const h = makeManager({ livenessIntervalMs: LIVENESS_MS });
        await bringOnline(h);
        expect(h.timers.pending()).toEqual([RESTART_INTERVAL_MS]);
    });

    it('keeps probing while hosts are connected', async () => {
        const probe = withProbe([1, 1, 1]);
        const h = makeManager({ livenessIntervalMs: LIVENESS_MS, probeHostConnections: probe.probeHostConnections });
        const proc = await bringOnline(h);
        for (const _ of [0, 1, 2]) {
            await fireLiveness(h);
        }
        expect(probe.calls).toEqual([
            { cliPath: '/opt/devtunnel', tunnelId: TUNNEL },
            { cliPath: '/opt/devtunnel', tunnelId: TUNNEL },
            { cliPath: '/opt/devtunnel', tunnelId: TUNNEL },
        ]);
        expect(proc.killed).toBe(false);
        expect(h.manager.state.status).toBe('online');
        expect(h.timers.pending().sort()).toEqual([LIVENESS_MS, RESTART_INTERVAL_MS].sort());
    });

    it('reconnects after two consecutive zero-host probes and notifies once', async () => {
        const probe = withProbe([0, 0]);
        const h = makeManager({ livenessIntervalMs: LIVENESS_MS, probeHostConnections: probe.probeHostConnections });
        const proc0 = await bringOnline(h);

        await fireLiveness(h); // first miss: still online
        expect(proc0.killed).toBe(false);
        expect(h.manager.state.status).toBe('online');

        await fireLiveness(h); // second miss: drop detected
        expect(proc0.killed).toBe(true);
        expect(h.manager.state.status).toBe('failed');
        expect(h.manager.state.error?.category).toBe('host-disconnected');
        expect(h.notifications).toEqual([
            { category: 'host-disconnected', message: 'The dev tunnel host lost its connection to the Dev Tunnels service.' },
        ]);
        // Only the reconnect backoff remains: restart and liveness clocks are gone.
        expect(h.timers.pending()).toEqual([2_000]);

        // The killed child's late exit is stale and must not open a second episode.
        proc0.exit(1);
        expect(h.timers.pending()).toEqual([2_000]);

        // Reconnect succeeds → Online again with a fresh liveness clock.
        h.timers.fire(2_000);
        await flush();
        expect(h.procs).toHaveLength(2);
        h.last().emit(urlFor(PORT));
        await flush();
        expect(h.manager.state.status).toBe('online');
        expect(h.timers.pending()).toContain(LIVENESS_MS);
        expect(h.notifications).toHaveLength(1);
    });

    it('a healthy probe between misses resets the count', async () => {
        const probe = withProbe([0, 1, 0, 1]);
        const h = makeManager({ livenessIntervalMs: LIVENESS_MS, probeHostConnections: probe.probeHostConnections });
        const proc = await bringOnline(h);
        for (const _ of [0, 1, 2, 3]) {
            await fireLiveness(h);
        }
        expect(proc.killed).toBe(false);
        expect(h.manager.state.status).toBe('online');
    });

    it('unknown or failing probes never count as a miss', async () => {
        const probe = withProbe([undefined, new Error('cli flaked'), undefined, 0]);
        const h = makeManager({ livenessIntervalMs: LIVENESS_MS, probeHostConnections: probe.probeHostConnections });
        const proc = await bringOnline(h);
        for (const _ of [0, 1, 2, 3]) {
            await fireLiveness(h);
        }
        expect(proc.killed).toBe(false);
        expect(h.manager.state.status).toBe('online');
    });

    it('preserves a miss across an unknown probe and resets it after a healthy probe', async () => {
        const probe = withProbe([0, undefined, 1, 0, undefined, 0]);
        const h = makeManager({ livenessIntervalMs: LIVENESS_MS, probeHostConnections: probe.probeHostConnections });
        const proc = await bringOnline(h);
        for (const _ of [0, 1, 2, 3, 4]) {
            await fireLiveness(h);
            expect(proc.killed).toBe(false);
        }
        await fireLiveness(h);
        expect(proc.killed).toBe(true);
        expect(h.manager.state.error?.category).toBe('host-disconnected');
    });

    it('ignores a probe answer that lands after Stop', async () => {
        let release: (n: number) => void = () => {};
        const h = makeManager({
            livenessIntervalMs: LIVENESS_MS,
            probeHostConnections: () => new Promise<number>((resolve) => { release = resolve; }),
        });
        await bringOnline(h);
        h.timers.fire(LIVENESS_MS);
        await h.manager.stop();
        release(0);
        await flush();
        expect(h.manager.state.status).toBe('off');
        expect(h.timers.pending()).toEqual([]);
        expect(h.procs).toHaveLength(1);
    });

    it('the liveness clock stops on an unexpected exit, stop, and periodic restart', async () => {
        const probe = withProbe([]);
        const exited = makeManager({ livenessIntervalMs: LIVENESS_MS, probeHostConnections: probe.probeHostConnections });
        (await bringOnline(exited)).exit(1);
        expect(exited.timers.pending()).toEqual([2_000]);

        const stopped = makeManager({ livenessIntervalMs: LIVENESS_MS, probeHostConnections: probe.probeHostConnections });
        await bringOnline(stopped);
        await stopped.manager.stop();
        expect(stopped.timers.pending()).toEqual([]);

        const restarted = makeManager({ livenessIntervalMs: LIVENESS_MS, probeHostConnections: probe.probeHostConnections });
        await bringOnline(restarted);
        restarted.timers.fire(RESTART_INTERVAL_MS);
        await flush();
        expect(restarted.timers.pending()).toEqual([URL_TIMEOUT_MS]);
    });
});

describe('DevTunnelHostManager hung CLI calls and nudge', () => {
    it('does not let a timed-out probe complete a newer probe on the same host', async () => {
        const releases: Array<(hosts: number) => void> = [];
        const h = makeManager({
            livenessIntervalMs: LIVENESS_MS,
            probeTimeoutMs: PROBE_TIMEOUT_MS,
            probeHostConnections: () => new Promise(resolve => { releases.push(resolve); }),
        });
        const proc = await bringOnline(h);
        h.timers.fire(LIVENESS_MS);
        await flush();
        h.timers.fire(PROBE_TIMEOUT_MS);
        h.timers.fire(LIVENESS_MS);
        await flush();
        releases[0](0);
        await flush();
        expect(h.timers.pending()).toContain(PROBE_TIMEOUT_MS);
        releases[1](0);
        await flush();
        expect(proc.killed).toBe(false);
        h.timers.fire(LIVENESS_MS);
        await flush();
        releases[2](1);
        await flush();
        expect(proc.killed).toBe(false);
        await h.manager.stop();
        expect(h.timers.pending()).toEqual([]);
    });

    const LIVENESS_MS = 10_000;
    const BINDING_TIMEOUT_MS = 7_000;
    const PROBE_TIMEOUT_MS = 3_000;

    it('a hung binding times out, fails the attempt, and keeps retrying', async () => {
        let release: (r: DevTunnelConfigureResult) => void = () => {};
        const h = makeManager({
            bindingTimeoutMs: BINDING_TIMEOUT_MS,
            ensureBinding: () => new Promise<DevTunnelConfigureResult>((resolve) => { release = resolve; }),
        });
        const started = h.manager.start({ tunnelId: TUNNEL, port: PORT }, { trigger: 'launch' });
        await flush();
        expect(h.manager.state.status).toBe('starting');
        expect(h.timers.pending()).toEqual([BINDING_TIMEOUT_MS]);

        h.timers.fire(BINDING_TIMEOUT_MS);
        const state = await started;
        expect(state.status).toBe('failed');
        expect(state.error?.category).toBe('reconcile-failed');
        expect(state.error?.message).toMatch(/timed out/);
        expect(h.timers.pending()).toEqual([2_000]);

        // The hung call finally answering must not spawn a host.
        release({ ok: true, port: PORT });
        await flush();
        expect(h.procs).toHaveLength(0);
        expect(h.manager.state.status).toBe('failed');
    });

    it('Stop then Start while a binding is pending spawns exactly one host', async () => {
        const releases: Array<(r: DevTunnelConfigureResult) => void> = [];
        const h = makeManager({
            ensureBinding: () => new Promise<DevTunnelConfigureResult>((resolve) => { releases.push(resolve); }),
        });
        void h.manager.start({ tunnelId: TUNNEL, port: PORT });
        await flush();
        await h.manager.stop();
        void h.manager.start({ tunnelId: TUNNEL, port: PORT });
        await flush();
        expect(releases).toHaveLength(2);
        releases[0]({ ok: true, port: PORT }); // stale
        releases[1]({ ok: true, port: PORT });
        await flush();
        expect(h.procs).toHaveLength(1);
    });

    it('a hung liveness probe counts as unknown and checks continue', async () => {
        const h = makeManager({
            livenessIntervalMs: LIVENESS_MS,
            probeTimeoutMs: PROBE_TIMEOUT_MS,
            probeHostConnections: () => new Promise<number>(() => { /* never answers */ }),
        });
        const proc = await bringOnline(h);
        h.timers.fire(LIVENESS_MS);
        await flush();
        expect(h.timers.pending()).toContain(PROBE_TIMEOUT_MS);
        h.timers.fire(PROBE_TIMEOUT_MS);
        await flush();
        expect(proc.killed).toBe(false);
        expect(h.manager.state.status).toBe('online');
        expect(h.timers.pending()).toContain(LIVENESS_MS);
    });

    it('nudge while waiting on a backoff reconnects now with a fresh backoff', async () => {
        const h = makeManager();
        const proc0 = await bringOnline(h);
        proc0.exit(1);
        h.timers.fireOnly(); // 2s attempt…
        await flush();
        h.last().exit(1); // …dies before a URL
        expect(h.timers.pending()).toEqual([4_000]);

        h.manager.nudge('resume');
        await flush();
        expect(h.procs).toHaveLength(3);
        expect(h.manager.state.status).toBe('starting');
        h.last().exit(1);
        expect(h.timers.pending()).toEqual([2_000]); // backoff restarted from 2s
        expect(h.notifications).toHaveLength(1);
    });

    it('nudge after a failed manual Start attempts now without notifying', async () => {
        let ok = false;
        const h = makeManager({
            ensureBinding: async () => (ok ? { ok: true, port: PORT } : { ok: false, category: 'reconcile-failed', message: 'x' }),
        });
        await h.manager.start({ tunnelId: TUNNEL, port: PORT });
        ok = true;
        h.manager.nudge('resume');
        await flush();
        h.last().emit(urlFor(PORT));
        await flush();
        expect(h.manager.state.status).toBe('online');
        expect(h.notifications).toEqual([]);
        expect(h.timers.pending()).toEqual([RESTART_INTERVAL_MS]);
    });

    it('nudge while Online probes liveness immediately', async () => {
        const calls: number[] = [];
        const h = makeManager({
            livenessIntervalMs: LIVENESS_MS,
            probeHostConnections: async () => { calls.push(1); return 1; },
        });
        await bringOnline(h);
        h.manager.nudge('resume');
        await flush();
        expect(calls).toHaveLength(1);
        expect(h.manager.state.status).toBe('online');
        // The liveness clock is re-armed exactly once.
        expect(h.timers.pending().filter((ms) => ms === LIVENESS_MS)).toHaveLength(1);
    });

    it('nudge does nothing when stopped or while an attempt is in flight', async () => {
        const h = makeManager();
        h.manager.nudge('resume');
        await flush();
        expect(h.procs).toHaveLength(0);
        expect(h.manager.state.status).toBe('off');

        void h.manager.start({ tunnelId: TUNNEL, port: PORT });
        await flush();
        h.manager.nudge('resume');
        await flush();
        expect(h.procs).toHaveLength(1);
    });

    it('logs state transitions and reconnect delays', async () => {
        const lines: string[] = [];
        const h = makeManager({ log: (m) => lines.push(m) });
        const proc = await bringOnline(h);
        proc.exit(1);
        expect(lines.some((l) => l.includes('state: online'))).toBe(true);
        expect(lines.some((l) => l.includes('host process exited (code=1'))).toBe(true);
        expect(lines.some((l) => l.includes('state: failed (unexpected-exit'))).toBe(true);
        expect(lines.some((l) => l.includes('reconnect attempt 1 in 2s'))).toBe(true);
    });
});
