'use strict';
/**
 * State/event trace scenarios for the SSH and Dev Tunnel connectors, run on a
 * virtual clock. generate-golden.cjs ran them against the pre-port forge
 * TypeScript classes; test/server/remote-connectors-golden.test.ts replays them
 * against the Rust-backed classes and expects the same traces.
 *
 * impl = { SshConnector, DevTunnelConnector, setLogger }
 *
 * The Dev Tunnel scenarios were recorded again from the Rust core when it
 * started retrying failed tunnels (forge waited for the next connect).
 */
const { EventEmitter } = require('events');

const START = 1_700_000_000_000;
const TIMEOUT_MAX = 2 ** 31 - 1;

function installClock() {
    const real = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, now: Date.now, setImmediate: globalThis.setImmediate };
    let now = START;
    let seq = 0;
    const timers = new Map();
    class FakeTimer {
        constructor(fn, at, args) { this.id = ++seq; this.fn = fn; this.at = at; this.args = args; this.refed = true; }
        unref() { this.refed = false; return this; }
        ref() { this.refed = true; return this; }
        hasRef() { return this.refed; }
        refresh() { return this; }
        [Symbol.toPrimitive]() { return this.id; }
    }
    globalThis.setTimeout = (fn, ms, ...args) => {
        let delay = Number(ms);
        if (!(delay >= 1 && delay <= TIMEOUT_MAX)) delay = 1;
        const timer = new FakeTimer(fn, now + delay, args);
        timers.set(timer.id, timer);
        return timer;
    };
    globalThis.clearTimeout = (timer) => {
        if (timer && typeof timer === 'object') timers.delete(timer.id);
        else if (typeof timer === 'number') timers.delete(timer);
    };
    Date.now = () => now;
    const flush = async () => {
        for (let i = 0; i < 8; i++) await new Promise(resolve => real.setImmediate(resolve));
    };
    return {
        get now() { return now; },
        pending: () => timers.size,
        flush,
        async advance(ms) {
            const target = now + ms;
            await flush();
            for (;;) {
                let next;
                for (const timer of timers.values()) {
                    if (timer.at <= target && (!next || timer.at < next.at || (timer.at === next.at && timer.id < next.id))) next = timer;
                }
                if (!next) break;
                timers.delete(next.id);
                now = next.at;
                next.fn(...next.args);
                await flush();
            }
            now = target;
            await flush();
        },
        restore() {
            globalThis.setTimeout = real.setTimeout;
            globalThis.clearTimeout = real.clearTimeout;
            Date.now = real.now;
        },
    };
}

/** JSON round trip: drops undefined keys so traces compare by value. */
function plain(value) {
    return value === undefined ? null : JSON.parse(JSON.stringify(value));
}

function errorText(error) {
    return error instanceof Error ? `${error.constructor === Error ? 'Error' : 'Error*'}: ${error.message}` : `non-error: ${String(error)}`;
}

function makeContext(impl, clock) {
    const trace = [];
    const t = () => Date.now() - START;
    const log = (entry) => trace.push([t(), ...entry]);
    const children = [];
    impl.setLogger({
        debug: (category, message) => log(['log', 'debug', category, message]),
        info: (category, message) => log(['log', 'info', category, message]),
        warn: (category, message) => log(['log', 'warn', category, message]),
        error: (category, message) => log(['log', 'error', category, message]),
    });

    class FakeChild extends EventEmitter {
        constructor(index, opts) {
            super();
            this.index = index;
            this.pid = 1000 + index;
            this.killMode = opts.killMode ?? 'none';
            if (opts.stdout !== false) this.stdout = opts.stdout === 'null' ? null : new EventEmitter();
            if (opts.stderr !== false) this.stderr = new EventEmitter();
        }
        kill(signal) {
            log(['kill', this.index, signal ?? null]);
            if (this.killMode === 'sync') this.emit('exit', null, 'SIGTERM');
            if (this.killMode === 'async') setTimeout(() => this.emit('exit', null, 'SIGTERM'), 5);
            return true;
        }
    }

    const ctx = {
        trace,
        clock,
        children,
        log,
        childOpts: {},
        spawnPlan: [],
        processStarter: (command, args) => {
            const plan = ctx.spawnPlan.length ? ctx.spawnPlan.shift() : {};
            log(['spawn', command, args, children.length]);
            if (plan.throw) throw new Error(plan.throw);
            const child = new FakeChild(children.length, { ...ctx.childOpts, ...plan });
            children.push(child);
            if (plan.stdoutAfter !== undefined) {
                setTimeout(() => child.stdout && child.stdout.emit('data', plan.stdoutText), plan.stdoutAfter);
            }
            return child;
        },
        healthPlan: [],
        healthDefault: true,
        healthChecker: (url, signal) => {
            const plan = ctx.healthPlan.length ? ctx.healthPlan.shift() : ctx.healthDefault;
            log(['health', url, !!signal, signal ? signal.aborted : null]);
            if (signal) signal.addEventListener('abort', () => log(['health-abort', url, errorText(signal.reason)]), { once: true });
            if (plan === true || plan === false) return Promise.resolve(plan);
            if (typeof plan === 'object' && plan.throw) return Promise.reject(new Error(plan.throw));
            if (typeof plan === 'object' && plan.after !== undefined) {
                return new Promise((resolve, reject) => {
                    setTimeout(() => resolve(plan.value), plan.after);
                    if (plan.abortable && signal) signal.addEventListener('abort', () => reject(new Error('The operation was aborted.')), { once: true });
                });
            }
            if (typeof plan === 'object' && plan.manual) {
                return new Promise((resolve, reject) => { ctx.manual[plan.manual] = { resolve, reject }; });
            }
            throw new Error(`bad health plan ${JSON.stringify(plan)}`);
        },
        commandPlan: [],
        commandDefault: { stdout: '4000 http coc', stderr: '' },
        commandRunner: (command, args) => {
            const plan = ctx.commandPlan.length ? ctx.commandPlan.shift() : ctx.commandDefault;
            log(['run', command, args]);
            if (plan.reject) {
                const error = Object.assign(new Error(plan.reject.message), plan.reject.fields ?? {});
                return Promise.reject(error);
            }
            if (plan.manual) return new Promise((resolve, reject) => { ctx.manual[plan.manual] = { resolve, reject }; });
            if (plan.after !== undefined) return new Promise(resolve => setTimeout(() => resolve(plan.result), plan.after));
            return Promise.resolve(plan);
        },
        manual: {},
        randomValues: [0.5],
        randomIndex: 0,
        random: () => {
            const value = ctx.randomValues[ctx.randomIndex % ctx.randomValues.length];
            ctx.randomIndex++;
            log(['random', value]);
            return value;
        },
        /** Start a call; its settlement is traced when it happens. */
        call(label, fn) {
            let result;
            try {
                result = fn();
            } catch (error) {
                log(['throw', label, errorText(error)]);
                return undefined;
            }
            if (result && typeof result.then === 'function') {
                result.then(
                    value => log(['resolve', label, plain(value)]),
                    error => log(['reject', label, errorText(error)]),
                );
                return result;
            }
            log(['return', label, plain(result)]);
            return result;
        },
        snap(label, connector) {
            try {
                log(['states', label, plain(connector.getStates())]);
            } catch (error) {
                log(['states-throw', label, errorText(error)]);
            }
        },
        stderr(index, text) { log(['emit-stderr', index]); children[index].stderr.emit('data', Buffer.from(text)); },
        stdout(index, text) { log(['emit-stdout', index]); children[index].stdout.emit('data', text); },
        exit(index, code, signal) { log(['emit-exit', index, code, signal]); children[index].emit('exit', code, signal); },
        error(index, message, code) {
            log(['emit-error', index, message, code ?? null]);
            // An 'error' event with no listener would throw, as in Node.
            if (children[index].listenerCount('error') === 0) { log(['error-unhandled', index]); return; }
            children[index].emit('error', Object.assign(new Error(message), code ? { code } : {}));
        },
        advance: (ms) => clock.advance(ms),
        timers: () => log(['timers', clock.pending()]),
    };
    return ctx;
}

function sshServer(overrides) {
    return { id: 'srv-1', label: 'SSH', kind: 'ssh', host: 'ubuntu-arm', localPort: 4000, addedAt: 0, updatedAt: 0, ...overrides };
}

function ssh(impl, ctx, options = {}) {
    return new impl.SshConnector({
        processStarter: ctx.processStarter,
        healthChecker: ctx.healthChecker,
        readinessTimeoutMs: 1_000,
        readinessPollMs: 100,
        random: ctx.random,
        ...options,
    });
}

function devtunnel(impl, ctx, options = {}) {
    return new impl.DevTunnelConnector({
        processStarter: ctx.processStarter,
        healthChecker: ctx.healthChecker,
        commandRunner: ctx.commandRunner,
        readinessTimeoutMs: 1_000,
        readinessPollMs: 100,
        forwardReadyTimeoutMs: 500,
        ...options,
    });
}

const HOUR = 60 * 60_000;

const SSH_SCENARIOS = {
    async 'ssh connect success'(impl, ctx) {
        const c = ssh(impl, ctx);
        ctx.call('getState-missing', () => c.getState('srv-1'));
        ctx.call('connect', () => c.connect(sshServer()));
        ctx.snap('during', c);
        await ctx.advance(0);
        ctx.snap('after', c);
        ctx.call('connect-again', () => c.connect(sshServer()));
        await ctx.advance(0);
        ctx.call('getState', () => c.getState('srv-1'));
        c.dispose();
        ctx.snap('disposed', c);
        ctx.call('connect-disposed', () => c.connect(sshServer()));
        ctx.call('reconnect-disposed', () => c.reconnect(sshServer()));
        ctx.call('disconnect-disposed', () => c.disconnect('srv-1'));
        await ctx.advance(0);
    },
    async 'ssh concurrent connects join'(impl, ctx) {
        ctx.healthPlan = [{ after: 50, value: true }];
        const c = ssh(impl, ctx);
        ctx.call('a', () => c.connect(sshServer()));
        ctx.call('b', () => c.connect(sshServer({ host: 'other-host' })));
        await ctx.advance(100);
        ctx.snap('after', c);
        c.dispose();
    },
    async 'ssh health timeout backs off and goes quiet'(impl, ctx) {
        ctx.healthDefault = false;
        ctx.randomValues = [0, 0.99, 0.5, 0.25];
        const c = ssh(impl, ctx);
        ctx.call('connect', () => c.connect(sshServer()));
        for (let i = 0; i < 14; i++) {
            await ctx.advance(1_000);
            ctx.snap(`t${i}`, c);
        }
        ctx.healthDefault = true;
        await ctx.advance(40_000);
        ctx.snap('recovered', c);
        ctx.timers();
        c.dispose();
        ctx.timers();
    },
    async 'ssh health throws'(impl, ctx) {
        ctx.healthPlan = [{ throw: 'connect ECONNREFUSED 127.0.0.1:4000' }, { throw: 'still refused' }];
        ctx.healthDefault = false;
        const c = ssh(impl, ctx, { readinessTimeoutMs: 150 });
        ctx.call('connect', () => c.connect(sshServer()));
        await ctx.advance(300);
        ctx.snap('failed', c);
        c.disconnect('srv-1');
        ctx.snap('disconnected', c);
        await ctx.advance(10_000);
        ctx.snap('no retry', c);
        c.dispose();
    },
    async 'ssh permanent stderr exit'(impl, ctx) {
        ctx.healthDefault = false;
        const c = ssh(impl, ctx);
        ctx.call('connect', () => c.connect(sshServer()));
        await ctx.advance(150);
        ctx.stderr(0, 'Warning: something\n');
        ctx.stderr(0, 'user@ubuntu-arm: Permission denied (publickey).\r\n\n');
        ctx.exit(0, 255, null);
        await ctx.advance(0);
        ctx.snap('failed', c);
        await ctx.advance(60 * 60_000);
        ctx.snap('no retry', c);
        ctx.timers();
        ctx.healthDefault = true;
        ctx.call('reconnect', () => c.reconnect(sshServer()));
        await ctx.advance(0);
        ctx.snap('reconnected', c);
        c.dispose();
    },
    async 'ssh enoent and spawn errors'(impl, ctx) {
        ctx.healthDefault = false;
        const c = ssh(impl, ctx);
        ctx.call('connect', () => c.connect(sshServer()));
        await ctx.advance(50);
        ctx.error(0, 'spawn ssh ENOENT', 'ENOENT');
        ctx.error(0, 'second error ignored');
        ctx.exit(0, -2, null);
        await ctx.advance(0);
        ctx.snap('enoent', c);
        ctx.timers();
        ctx.call('connect-2', () => c.connect(sshServer()));
        await ctx.advance(50);
        ctx.error(1, 'spawn EACCES', 'EACCES');
        await ctx.advance(0);
        ctx.snap('eacces', c);
        ctx.spawnPlan = [{ throw: 'spawn threw synchronously' }];
        await ctx.advance(10_000);
        ctx.snap('spawn threw', c);
        c.dispose();
    },
    async 'ssh exit codes and signals with long stderr'(impl, ctx) {
        const c = ssh(impl, ctx);
        ctx.call('connect', () => c.connect(sshServer()));
        await ctx.advance(0);
        ctx.stderr(0, `${'x'.repeat(5000)}\nfirst line\n`);
        ctx.stderr(0, `ssh: connect to host ubuntu-arm port 22: Connection refused\n   \n`);
        ctx.exit(0, null, 'SIGKILL');
        await ctx.advance(0);
        ctx.snap('signal', c);
        await ctx.advance(10_000);
        ctx.snap('back', c);
        ctx.exit(1, 0, null);
        await ctx.advance(0);
        ctx.snap('exit 0', c);
        await ctx.advance(10_000);
        ctx.stderr(2, 'Host key verification failed.\n');
        ctx.exit(2, 255, null);
        await ctx.advance(0);
        ctx.snap('host key', c);
        ctx.timers();
        c.dispose();
    },
    async 'ssh online drop then reconnect logs back online'(impl, ctx) {
        ctx.childOpts = { killMode: 'sync' };
        const c = ssh(impl, ctx);
        ctx.call('connect', () => c.connect(sshServer()));
        await ctx.advance(0);
        ctx.healthDefault = false;
        ctx.exit(0, 255, null);
        await ctx.advance(0);
        ctx.snap('dropped', c);
        await ctx.advance(5_000);
        ctx.snap('retrying', c);
        ctx.healthDefault = true;
        await ctx.advance(30_000);
        ctx.snap('back', c);
        c.dispose();
        ctx.snap('disposed', c);
    },
    async 'ssh disconnect during attempt'(impl, ctx) {
        ctx.healthPlan = [{ after: 300, value: true }];
        ctx.childOpts = { killMode: 'async' };
        const c = ssh(impl, ctx);
        ctx.call('connect', () => c.connect(sshServer()));
        await ctx.advance(100);
        ctx.call('disconnect', () => c.disconnect('srv-1'));
        ctx.call('disconnect-unknown', () => c.disconnect('nope'));
        await ctx.advance(1_000);
        ctx.snap('idle', c);
        ctx.timers();
        ctx.call('connect-2', () => c.connect(sshServer({ localPort: 4100 })));
        await ctx.advance(0);
        ctx.snap('online', c);
        c.dispose();
    },
    async 'ssh reconnect while online and during attempt'(impl, ctx) {
        const c = ssh(impl, ctx);
        ctx.call('connect', () => c.connect(sshServer()));
        await ctx.advance(0);
        ctx.healthPlan = [{ after: 200, value: true }, { after: 50, value: true }];
        ctx.call('reconnect-1', () => c.reconnect(sshServer()));
        ctx.snap('reconnecting', c);
        await ctx.advance(100);
        ctx.call('reconnect-2', () => c.reconnect(sshServer({ host: 'new-host' })));
        await ctx.advance(500);
        ctx.snap('done', c);
        c.dispose();
    },
    async 'ssh explicit connect replaces pending retry'(impl, ctx) {
        ctx.healthDefault = false;
        ctx.randomValues = [0.5];
        const c = ssh(impl, ctx);
        ctx.call('connect', () => c.connect(sshServer()));
        await ctx.advance(1_000);
        ctx.snap('failed', c);
        ctx.call('connect-2', () => c.connect(sshServer()));
        ctx.snap('connecting', c);
        await ctx.advance(1_000);
        ctx.snap('failed-2', c);
        await ctx.advance(2_100);
        ctx.snap('retry', c);
        c.disconnect('srv-1');
        ctx.timers();
        c.dispose();
    },
    async 'ssh custom backoff cap and jitter'(impl, ctx) {
        ctx.healthDefault = false;
        ctx.randomValues = [0.999, 0, 0.3, 0.7];
        const c = ssh(impl, ctx, { initialReconnectBackoffMs: 300, maxReconnectBackoffMs: 1_000, reconnectJitterRatio: 5, readinessTimeoutMs: 100, readinessPollMs: 40 });
        ctx.call('connect', () => c.connect(sshServer()));
        for (let i = 0; i < 10; i++) {
            await ctx.advance(700);
            ctx.snap(`t${i}`, c);
        }
        c.dispose();
    },
    async 'ssh backoff max below initial and zero jitter'(impl, ctx) {
        ctx.healthDefault = false;
        const c = ssh(impl, ctx, { initialReconnectBackoffMs: 5_000, maxReconnectBackoffMs: 10, reconnectJitterRatio: -1, readinessTimeoutMs: 0, readinessPollMs: 10 });
        ctx.call('connect', () => c.connect(sshServer()));
        for (let i = 0; i < 4; i++) {
            await ctx.advance(5_000);
            ctx.snap(`t${i}`, c);
        }
        c.dispose();
    },
    async 'ssh forty failures then back online'(impl, ctx) {
        ctx.healthDefault = false;
        const c = ssh(impl, ctx, { readinessTimeoutMs: 10, readinessPollMs: 5, initialReconnectBackoffMs: 100, maxReconnectBackoffMs: 400 });
        ctx.call('connect', () => c.connect(sshServer()));
        for (let i = 0; i < 40; i++) await ctx.advance(450);
        ctx.snap('many', c);
        ctx.healthDefault = true;
        await ctx.advance(1_000);
        ctx.snap('online', c);
        c.dispose();
    },
    async 'ssh connectConfigured mixed'(impl, ctx) {
        ctx.healthPlan = [true, false, false];
        ctx.healthDefault = false;
        const c = ssh(impl, ctx, { readinessTimeoutMs: 100 });
        ctx.call('configured', () => c.connectConfigured([
            sshServer({ id: 'a', host: 'host-a', localPort: 4001 }),
            { id: 'u', label: 'URL', kind: 'url', url: 'http://x', addedAt: 0, updatedAt: 0 },
            { id: 'd', label: 'DT', kind: 'devtunnel', tunnelId: 't', addedAt: 0, updatedAt: 0 },
            sshServer({ id: 'b', host: 'host-b', localPort: 4002 }),
        ]));
        await ctx.advance(200);
        ctx.snap('after', c);
        c.dispose();
    },
    async 'ssh exit while health in flight aborts the attempt'(impl, ctx) {
        ctx.healthPlan = [{ after: 400, value: true, abortable: true }];
        ctx.healthDefault = false;
        const c = ssh(impl, ctx);
        ctx.call('connect', () => c.connect(sshServer()));
        await ctx.advance(100);
        ctx.stderr(0, 'Could not resolve hostname ubuntu-arm: nodename nor servname provided\n');
        ctx.exit(0, 255, null);
        ctx.exit(0, 255, null);
        await ctx.advance(0);
        ctx.snap('failed', c);
        ctx.timers();
        c.dispose();
        await ctx.advance(1_000);
    },
    async 'ssh dispose during retry wait and pending attempt'(impl, ctx) {
        ctx.healthDefault = false;
        const c = ssh(impl, ctx);
        ctx.call('connect', () => c.connect(sshServer()));
        ctx.call('connect-b', () => c.connect(sshServer({ id: 'b', localPort: 4002 })));
        await ctx.advance(1_000);
        ctx.healthPlan = [{ after: 500, value: true }];
        await ctx.advance(2_100);
        ctx.snap('mixed', c);
        c.dispose();
        ctx.snap('disposed', c);
        await ctx.advance(10_000);
        ctx.timers();
    },
};

const DEVTUNNEL_SCENARIOS = {
    async 'devtunnel connect success with forwarded port'(impl, ctx) {
        ctx.spawnPlan = [{ stdoutAfter: 150, stdoutText: 'Ready to accept connections for tunnel: t1\nForwarding from 127.0.0.1:51234 to host port 4000.\n' }];
        ctx.commandDefault = { stdout: 'Port 4000 http https://t1-4000.usw2.devtunnels.ms/\n', stderr: '' };
        const c = devtunnel(impl, ctx);
        ctx.call('getState', () => c.getState('t1'));
        ctx.call('connect', () => c.connect('t1'));
        ctx.snap('during', c);
        await ctx.advance(400);
        ctx.snap('online', c);
        ctx.call('connect-again', () => c.connect('t1'));
        await ctx.advance(0);
        c.dispose();
        ctx.call('getState-disposed', () => c.getState('t1'));
        ctx.call('connect-disposed', () => c.connect('t1'));
        ctx.call('disconnect-disposed', () => c.disconnect('t1'));
        ctx.snap('disposed', c);
        await ctx.advance(0);
    },
    async 'devtunnel forwarded port timeout falls back'(impl, ctx) {
        const c = devtunnel(impl, ctx);
        ctx.call('connect', () => c.connect('t1'));
        await ctx.advance(250);
        ctx.stdout(0, 'Forwarding from 127.0.0.1:6000 to host port 9999\n');
        await ctx.advance(1_000);
        ctx.snap('fallback', c);
        c.dispose();
    },
    async 'devtunnel child without streams uses configured port'(impl, ctx) {
        ctx.childOpts = { stdout: false, stderr: false };
        const c = devtunnel(impl, ctx);
        ctx.call('connect', () => c.connect('t1'));
        await ctx.advance(0);
        ctx.snap('online', c);
        c.dispose();
    },
    async 'devtunnel forwarded port on stderr split across chunks'(impl, ctx) {
        const c = devtunnel(impl, ctx);
        ctx.call('connect', () => c.connect('t1'));
        await ctx.advance(0);
        ctx.log(['emit-stderr', 0]);
        ctx.children[0].stderr.emit('data', Buffer.from('Forwarding from 127.0.0.1:5'));
        await ctx.advance(100);
        ctx.children[0].stderr.emit('data', Buffer.from('5555 to host port 4000\n'));
        await ctx.advance(300);
        ctx.snap('online', c);
        ctx.stdout(0, 'Forwarding from 127.0.0.1:7777 to host port 4000\n');
        ctx.snap('unchanged', c);
        c.dispose();
    },
    async 'devtunnel port list failures'(impl, ctx) {
        ctx.commandPlan = [
            { reject: { message: 'spawn devtunnel ENOENT', fields: { code: 'ENOENT' } } },
            { reject: { message: 'Command failed: devtunnel port list t1', fields: { code: 1, stdout: '', stderr: 'Login required. Run devtunnel user login\n' } } },
            { reject: { message: 'Command failed', fields: { code: 1, stdout: 'Tunnel not found', stderr: '' } } },
            { stdout: 'no ports here', stderr: '' },
            { stdout: '4000 http a\n5000 http b\n', stderr: '' },
            { stdout: 'Port Number  Protocol\n', stderr: '' },
            { reject: { message: '', fields: {} } },
        ];
        const c = devtunnel(impl, ctx);
        for (let i = 0; i < 7; i++) {
            ctx.call(`connect-${i}`, () => c.connect('t1'));
            await ctx.advance(0);
            ctx.snap(`failed-${i}`, c);
        }
        ctx.timers();
        c.dispose();
    },
    async 'devtunnel health timeout kills child'(impl, ctx) {
        ctx.healthPlan = [{ throw: 'fetch failed' }];
        ctx.healthDefault = false;
        ctx.childOpts = { killMode: 'sync' };
        const c = devtunnel(impl, ctx, { forwardReadyTimeoutMs: 0 });
        ctx.call('connect', () => c.connect('t1'));
        await ctx.advance(1_500);
        ctx.snap('failed', c);
        ctx.timers();
        ctx.healthPlan = [{ after: 2_000, value: true, abortable: true }];
        ctx.healthDefault = true;
        ctx.call('connect-2', () => c.connect('t1'));
        await ctx.advance(3_000);
        ctx.snap('slow health', c);
        c.dispose();
    },
    async 'devtunnel child exit and error while online'(impl, ctx) {
        const c = devtunnel(impl, ctx, { forwardReadyTimeoutMs: 0 });
        ctx.call('connect', () => c.connect('t1'));
        await ctx.advance(0);
        ctx.exit(0, 1, null);
        ctx.snap('exit', c);
        ctx.timers();
        ctx.call('connect-2', () => c.connect('t1'));
        await ctx.advance(0);
        ctx.exit(1, null, 'SIGTERM');
        ctx.snap('signal', c);
        ctx.call('connect-3', () => c.connect('t1'));
        await ctx.advance(0);
        ctx.error(2, 'lost tunnel');
        ctx.snap('error', c);
        ctx.call('connect-4', () => c.connect('t1'));
        await ctx.advance(0);
        ctx.exit(3, 0, null);
        ctx.snap('exit 0', c);
        c.dispose();
    },
    async 'devtunnel exit during readiness'(impl, ctx) {
        ctx.healthPlan = [{ manual: 'h' }];
        const c = devtunnel(impl, ctx, { forwardReadyTimeoutMs: 0 });
        ctx.call('connect', () => c.connect('t1'));
        await ctx.advance(0);
        ctx.exit(0, 1, null);
        ctx.manual.h.resolve(true);
        await ctx.advance(0);
        ctx.snap('failed', c);
        ctx.timers();
        c.dispose();
    },
    async 'devtunnel retries a remote that restarted'(impl, ctx) {
        ctx.commandPlan = [
            ctx.commandDefault,
            { reject: { message: 'Command failed: devtunnel port list t1', fields: { code: 1, stdout: '', stderr: 'connection timed out\n' } } },
        ];
        const c = devtunnel(impl, ctx, { forwardReadyTimeoutMs: 0 });
        ctx.call('connect', () => c.connect('t1'));
        await ctx.advance(0);
        ctx.exit(0, 1, null);
        ctx.snap('went away', c);
        ctx.timers();
        await ctx.advance(2_000);
        await ctx.advance(200);
        ctx.snap('still away', c);
        ctx.timers();
        await ctx.advance(4_000);
        await ctx.advance(200);
        ctx.snap('back', c);
        ctx.timers();
        c.dispose();
    },
    async 'devtunnel renewal at six hours'(impl, ctx) {
        ctx.childOpts = { killMode: 'sync' };
        const c = devtunnel(impl, ctx, { forwardReadyTimeoutMs: 0 });
        ctx.call('connect', () => c.connect('t1'));
        await ctx.advance(0);
        await ctx.advance(6 * HOUR - 1);
        ctx.snap('before', c);
        ctx.commandDefault = { stdout: '5000 http coc', stderr: '' };
        await ctx.advance(1);
        ctx.snap('renewed', c);
        ctx.commandDefault = { reject: { message: 'renewal failed' } };
        await ctx.advance(6 * HOUR);
        ctx.snap('renewal failed', c);
        // Retried after 2 s, 4 s, 8 s ... (recorded from the Rust core: forge never retried).
        await ctx.advance(10 * 60_000);
        ctx.snap('retrying', c);
        ctx.timers();
        c.dispose();
    },
    async 'devtunnel reconnect joins and disconnect cancels'(impl, ctx) {
        ctx.commandPlan = [{ after: 100, result: { stdout: '4000 http coc', stderr: '' } }];
        const c = devtunnel(impl, ctx, { forwardReadyTimeoutMs: 0 });
        ctx.call('connect', () => c.connect('t1'));
        ctx.call('reconnect', () => c.reconnect('t1'));
        ctx.call('disconnect', () => c.disconnect('t1'));
        ctx.call('connect-2', () => c.connect('t1'));
        await ctx.advance(200);
        ctx.snap('online', c);
        ctx.call('reconnect-online', () => c.reconnect('t1'));
        await ctx.advance(0);
        ctx.snap('reconnected', c);
        ctx.call('getStates', () => c.getStates());
        c.dispose();
    },
    async 'devtunnel late command after disconnect'(impl, ctx) {
        ctx.commandPlan = [{ manual: 'old' }, { manual: 'new' }];
        const c = devtunnel(impl, ctx, { forwardReadyTimeoutMs: 0 });
        ctx.call('stale', () => c.connect('t1'));
        c.disconnect('t1');
        ctx.call('replacement', () => c.connect('t1'));
        ctx.manual.old.resolve({ stdout: '4000 http coc', stderr: '' });
        await ctx.advance(0);
        ctx.call('joined', () => c.reconnect('t1'));
        ctx.manual.new.resolve({ stdout: '5000 http coc', stderr: '' });
        await ctx.advance(0);
        ctx.snap('after', c);
        c.dispose();
    },
    async 'devtunnel configured startup and shutdown'(impl, ctx) {
        ctx.commandPlan = [{ manual: 'a' }, { reject: { message: 'boom' } }];
        const c = devtunnel(impl, ctx, { forwardReadyTimeoutMs: 0 });
        ctx.call('configured', () => c.connectConfigured([
            { id: 'w1', label: 'a', kind: 'devtunnel', tunnelId: 'shared', addedAt: 0, updatedAt: 0 },
            { id: 'w2', label: 'b', kind: 'devtunnel', tunnelId: 'shared', addedAt: 0, updatedAt: 0 },
            { id: 'w3', label: 'c', kind: 'devtunnel', tunnelId: 'other', addedAt: 0, updatedAt: 0 },
            sshServer({ id: 's' }),
        ]));
        await ctx.advance(0);
        c.dispose();
        ctx.manual.a.resolve({ stdout: '4000 http coc', stderr: '' });
        await ctx.advance(0);
        ctx.snap('after', c);
    },
    async 'devtunnel spawn throws'(impl, ctx) {
        ctx.spawnPlan = [{ throw: 'spawn failed' }];
        const c = devtunnel(impl, ctx, { forwardReadyTimeoutMs: 0 });
        ctx.call('connect', () => c.connect('t1'));
        await ctx.advance(0);
        ctx.snap('failed', c);
        ctx.call('connect-2', () => c.connect('t1'));
        await ctx.advance(0);
        ctx.snap('online', c);
        c.dispose();
    },
};

async function runScenario(impl, name, fn) {
    const clock = installClock();
    try {
        const ctx = makeContext(impl, clock);
        await fn(impl, ctx);
        await clock.flush();
        return ctx.trace;
    } finally {
        clock.restore();
    }
}

async function runAll(impl, filter) {
    const out = {};
    for (const [name, fn] of Object.entries({ ...SSH_SCENARIOS, ...DEVTUNNEL_SCENARIOS })) {
        if (filter && !filter(name)) continue;
        out[name] = await runScenario(impl, name, fn);
    }
    return out;
}

module.exports = { runAll, scenarioNames: () => [...Object.keys(SSH_SCENARIOS), ...Object.keys(DEVTUNNEL_SCENARIOS)] };
