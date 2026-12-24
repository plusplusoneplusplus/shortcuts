/**
 * CoC's Copilot client over a fake connection: launch, handshake, wire
 * params, event routing, permission / MCP OAuth / user input answers, model
 * listing, detach and shutdown, and their error cases. The real runtime is
 * covered by test/copilot-sdk-wrapper/sdk-runtime.test.ts.
 */
import { tmpdir } from 'os';
import * as path from 'path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => {
    type Handler = (params: unknown) => unknown;
    class FakeConnection {
        static instances: FakeConnection[] = [];
        static responder: (method: string, params: any) => unknown = () => ({});
        readonly requests: Array<{ method: string; params: any }> = [];
        readonly notifications = new Map<string, Handler>();
        readonly requestHandlers = new Map<string, Handler>();
        readonly closeHandlers: Array<(reason: string) => void> = [];
        closedReason: string | undefined;
        disposed = false;
        constructor(readonly launch: { command: string; args: string[]; cwd?: string; env: Record<string, string> }) {
            FakeConnection.instances.push(this);
        }
        async request(method: string, params: any): Promise<unknown> {
            this.requests.push({ method, params });
            if (this.disposed) throw new Error('Copilot CLI connection closed');
            return FakeConnection.responder(method, params);
        }
        onNotification(method: string, handler: Handler): void { this.notifications.set(method, handler); }
        onRequest(method: string, handler: Handler): void { this.requestHandlers.set(method, handler); }
        onClose(handler: (reason: string) => void): void { this.closeHandlers.push(handler); }
        inputEnded = false;
        /** The fake exits on EOF unless `lingers` is set, like the real runtime. */
        lingers = false;
        endInput(): void {
            this.inputEnded = true;
            if (!this.lingers) queueMicrotask(() => this.close('CLI server exited with code 0'));
        }
        dispose(): void { this.disposed = true; this.closedReason ??= 'disposed'; }
        /** Deliver a `session.event` notification. */
        event(sessionId: string, type: string, data: unknown = {}): void {
            this.notifications.get('session.event')!({ sessionId, event: { type, data } });
        }
        close(reason: string): void {
            if (this.closedReason !== undefined) return;
            this.closedReason = reason;
            for (const handler of this.closeHandlers) handler(reason);
        }
        methods(): string[] { return this.requests.map(r => r.method); }
        last(method: string): any { return [...this.requests].reverse().find(r => r.method === method)?.params; }
    }
    /** What `COC_TURN_OWNER_COPILOT` says, and who asked. */
    const owner = { value: 'node' as 'node' | 'server', asked: [] as string[] };
    /** A connection "in coc-server": the same fake, marked. */
    const RemoteConnection = {
        open: async (launch: ConstructorParameters<typeof FakeConnection>[0]) => Object.assign(new FakeConnection(launch), { remote: true }),
    };
    return { FakeConnection, RemoteConnection, owner };
});

vi.mock('@plusplusoneplusplus/coc-native', async importOriginal => ({
    ...await importOriginal<typeof import('@plusplusoneplusplus/coc-native')>(),
    CopilotCliConnection: fake.FakeConnection,
    RemoteCopilotCliConnection: fake.RemoteConnection,
    turnOwner: (provider: string) => { fake.owner.asked.push(provider); return fake.owner.value; },
}));

import { CopilotCliClient, CopilotCliSession, COPILOT_PROTOCOL_VERSION, SHUTDOWN_TIMEOUT_MS } from '../../../src/agents/copilot-cli/client';
import * as native from '@plusplusoneplusplus/coc-native';
import { listRunningCopilotShells } from '../../../src/agents/copilot-background-shells';

const { FakeConnection } = fake;
type Fake = InstanceType<typeof FakeConnection>;

function defaultResponder(method: string, params: any): unknown {
    switch (method) {
        case 'connect': return { ok: true, protocolVersion: COPILOT_PROTOCOL_VERSION, version: 'fixture' };
        case 'session.create':
        case 'session.resume': return { sessionId: params.sessionId, workspacePath: '/ws/' + params.sessionId };
        case 'session.send': return { messageId: 'm-1' };
        case 'session.detach': return { success: true };
        default: return {};
    }
}

const flush = () => new Promise(resolve => setTimeout(resolve, 0));

beforeEach(() => {
    fake.owner.value = 'node';
    fake.owner.asked.length = 0;
    FakeConnection.instances.length = 0;
    FakeConnection.responder = defaultResponder;
});

async function started(options: Partial<ConstructorParameters<typeof CopilotCliClient>[0]> = {}): Promise<{ client: CopilotCliClient; conn: Fake }> {
    const client = new CopilotCliClient({ command: '/bin/copilot', env: { PATH: '/x' }, ...options });
    await client.start();
    return { client, conn: FakeConnection.instances.at(-1)! };
}

describe('launch and handshake', () => {
    it('lists detached shells through the RPC proxy without calling a list.call RPC', async () => {
        const { client, conn } = await started();
        const session = new CopilotCliSession('detached-session', client, {});
        const shells = [{ id: '0', type: 'shell', description: 'sleep 120', pid: 4242 }];
        const parse = vi.spyOn(native, 'copilotRunningShells').mockReturnValue(shells);
        FakeConnection.responder = (method, params) => {
            if (method === 'session.tasks.list') return {
                tasks: [{ type: 'shell', id: '0', status: 'running', command: 'sleep 120', pid: 4242 }],
            };
            if (method === 'session.tasks.list.call') throw new Error('Unknown method');
            return defaultResponder(method, params);
        };
        try {
            expect(await listRunningCopilotShells(session)).toEqual(shells);
            expect(parse).toHaveBeenCalledWith([
                { type: 'shell', id: '0', status: 'running', command: 'sleep 120', pid: 4242 },
            ]);
            expect(conn.methods()).toContain('session.tasks.list');
            expect(conn.methods()).not.toContain('session.tasks.list.call');
        } finally {
            parse.mockRestore();
            await client.stop();
        }
    });

    it('spawns once with the launch, a token through the env and connect with Entra + task kinds', async () => {
        const { client, conn } = await started({
            args: ['/cli/index.js'], cwd: tmpdir(), gitHubToken: 'gho_fixture', useLoggedInUser: false, logLevel: 'debug',
            env: { PATH: '/x', NODE_DEBUG: 'net' }, entra: { clientId: 'client-id', matsAppName: 'coc' },
        });
        await client.start();
        expect(FakeConnection.instances).toHaveLength(1);
        expect(conn.launch.command).toBe('/bin/copilot');
        expect(conn.launch.args).toEqual(['/cli/index.js', '--log-level', 'debug', '--auth-token-env', 'COPILOT_SDK_AUTH_TOKEN', '--no-auto-login']);
        expect(conn.launch.cwd).toBe(tmpdir());
        expect(conn.launch.env).toEqual({ PATH: '/x', COPILOT_RUNTIME_PROCESS_FILE_LOGGING: '1', COPILOT_SDK_AUTH_TOKEN: 'gho_fixture' });
        expect(conn.requests[0]).toEqual({
            method: 'connect',
            params: { entra: { clientId: 'client-id', matsAppName: 'coc' }, supportedTaskKinds: ['agent', 'client', 'shell'] },
        });
    });

    it('keeps the token off the command line', async () => {
        const { conn } = await started({ gitHubToken: 'gho_fixture' });
        expect(conn.launch.args.join(' ')).not.toContain('gho_fixture');
    });

    it('runs in WSL through the agent\'s command, translates paths, and ends the run when it closes', async () => {
        const toLinux = (value: any): any => JSON.parse(JSON.stringify(value).replaceAll('C:\\\\x', '/mnt/c/x'));
        const wsl = {
            launch: vi.fn((args: string[], env: Record<string, string>) => ({ command: 'wsl.exe', args: ['--exec', ...args], env, runId: 'r' })),
            toLinux, stop: vi.fn(async () => undefined),
            mcpServers: () => ({ coc: { command: 'bridge' } }),
        };
        const { client, conn } = await started({ wsl: wsl as never, gitHubToken: 'gho_fixture', cwd: tmpdir() });
        expect(conn.launch.command).toBe('wsl.exe');
        expect(conn.launch.args[0]).toBe('--exec');
        expect(conn.launch.cwd).toBeUndefined();
        expect(conn.launch.env.COPILOT_SDK_AUTH_TOKEN).toBe('gho_fixture');
        const session = await client.createSession({ workingDirectory: 'C:\\x', skillDirectories: ['C:\\x'], mcpServers: { coc: { type: 'http', url: 'http://127.0.0.1:1/mcp' } } } as never);
        expect(conn.last('session.create')).toMatchObject({ workingDirectory: '/mnt/c/x', skillDirectories: ['/mnt/c/x'], mcpServers: { coc: { command: 'bridge' } } });
        await session.send({ prompt: 'see C:\\x', attachments: [{ type: 'file', path: 'C:\\x' }] });
        expect(conn.last('session.send')).toMatchObject({ prompt: 'see C:\\x', attachments: [{ type: 'file', path: '/mnt/c/x' }] });
        conn.close('gone');
        expect(wsl.stop).toHaveBeenCalledTimes(1);
    });

    it('rejects another protocol version and disposes the process', async () => {
        FakeConnection.responder = (method, params) => method === 'connect' ? { protocolVersion: 2 } : defaultResponder(method, params);
        const client = new CopilotCliClient({ command: '/bin/copilot' });
        await expect(client.start()).rejects.toThrow('Copilot CLI speaks protocol 2; CoC needs 3');
        expect(FakeConnection.instances[0].disposed).toBe(true);
    });

    it('disposes the process when connect fails, and starts again on the next call', async () => {
        FakeConnection.responder = method => { if (method === 'connect') throw new Error('boom'); return {}; };
        const client = new CopilotCliClient({ command: '/bin/copilot' });
        await expect(client.start()).rejects.toThrow('boom');
        expect(FakeConnection.instances[0].disposed).toBe(true);
        FakeConnection.responder = defaultResponder;
        await client.start();
        expect(FakeConnection.instances).toHaveLength(2);
        expect(FakeConnection.instances[1].disposed).toBe(false);
    });

    it('starts a new process for a new session after the old one exits', async () => {
        const { client, conn } = await started();
        const old = await client.createSession({});
        conn.close('CLI server exited with code 3');
        expect(() => old.on(vi.fn())).toThrow('Session is disconnected');
        await Promise.all([client.createSession({}), client.createSession({})]);
        expect(FakeConnection.instances).toHaveLength(2);
        expect(FakeConnection.instances[1].methods()).toEqual(['connect', 'session.create', 'session.create']);
        await client.stop();
    });

    it('refuses a missing working directory with a readable error and spawns nothing', async () => {
        const missing = path.join(tmpdir(), 'coc-missing-' + process.pid, 'gone');
        const client = new CopilotCliClient({ command: '/bin/copilot', cwd: missing });
        await expect(client.start()).rejects.toThrow(`Working directory ${missing} does not exist or is not a directory`);
        await expect(client.createSession({})).rejects.toThrow('does not exist or is not a directory');
        expect(FakeConnection.instances).toHaveLength(0);
        expect(await client.stop()).toEqual([]);
    });

    it('refuses a working directory that is a file', async () => {
        const client = new CopilotCliClient({ command: '/bin/copilot', cwd: __filename });
        await expect(client.start()).rejects.toThrow('does not exist or is not a directory');
        expect(FakeConnection.instances).toHaveLength(0);
    });
});

describe('turn owner (COC_TURN_OWNER_COPILOT)', () => {
    it('starts the CLI here by default, as the switch says', async () => {
        const { conn } = await started();
        expect(fake.owner.asked).toEqual(['copilot']);
        expect((conn as Fake & { remote?: boolean }).remote).toBeUndefined();
    });

    it('starts the CLI in coc-server with the same launch, token included, when the switch is server', async () => {
        fake.owner.value = 'server';
        const { client, conn } = await started({ args: ['/cli/index.js'], cwd: tmpdir(), gitHubToken: 'gho_fixture' });
        expect((conn as Fake & { remote?: boolean }).remote).toBe(true);
        expect(conn.launch).toEqual({
            command: '/bin/copilot',
            args: ['/cli/index.js', '--auth-token-env', 'COPILOT_SDK_AUTH_TOKEN'],
            cwd: tmpdir(),
            env: { PATH: '/x', COPILOT_RUNTIME_PROCESS_FILE_LOGGING: '1', COPILOT_SDK_AUTH_TOKEN: 'gho_fixture' },
        });
        // Everything above the connection is the same: sessions, events, stop.
        const session = await client.createSession({});
        const events: string[] = [];
        session.on(event => events.push(event.type));
        conn.event(session.sessionId, 'session.idle');
        expect(events).toEqual(['session.idle']);
        await client.stop();
        expect(conn.methods()).toEqual(['connect', 'session.create', 'session.detach', 'runtime.shutdown']);
    });

    it('takes an explicit owner over the switch', async () => {
        fake.owner.value = 'server';
        const { conn } = await started({ turnOwner: 'node' });
        expect(fake.owner.asked).toEqual([]);
        expect((conn as Fake & { remote?: boolean }).remote).toBeUndefined();
    });

    it('refuses a CLI in WSL with the switch on, starting nothing anywhere', async () => {
        fake.owner.value = 'server';
        const wsl = { launch: vi.fn(), stop: vi.fn() };
        const client = new CopilotCliClient({ command: '/bin/copilot', wsl: wsl as never });
        await expect(client.start()).rejects.toThrow('Copilot CLI in WSL cannot run in coc-server yet (COC_TURN_OWNER_COPILOT=server)');
        expect(wsl.launch).not.toHaveBeenCalled();
        expect(FakeConnection.instances).toHaveLength(0);
    });
});

describe('session wire params', () => {
    it('keeps handlers local, says which ones CoC has and sends the config fields the CLI knows', async () => {
        const { client, conn } = await started();
        await client.createSession({
            model: 'gpt-x',
            onPermissionRequest: () => ({ kind: 'approve-once' }),
            onMcpAuthRequest: () => ({ kind: 'cancelled' }),
            mcpServers: { local: { command: 'srv', workingDirectory: '/repo' } as object },
            someCallback: () => undefined,
            workingDirectory: '/repo',
        });
        const params = conn.last('session.create');
        expect(params).toMatchObject({
            model: 'gpt-x', requestPermission: true, requestUserInput: false, workingDirectory: '/repo',
            mcpServers: { local: { command: 'srv', cwd: '/repo' } },
        });
        for (const key of ['onPermissionRequest', 'onMcpAuthRequest', 'someCallback', 'reasoningEffort']) expect(params).not.toHaveProperty(key);
        await client.createSession({ onUserInputRequest: async () => ({ answer: '', wasFreeform: true }) });
        expect(conn.last('session.create')).toMatchObject({ requestPermission: false, requestUserInput: true });
    });
});

describe('sessions', () => {
    it('creates with a fresh id, resumes with the given one and records the workspace path', async () => {
        const { client, conn } = await started();
        const created = await client.createSession({});
        expect(created.sessionId).toMatch(/^[0-9a-f-]{36}$/);
        expect(created.workspacePath).toBe('/ws/' + created.sessionId);
        const resumed = await client.resumeSession('old-1', { model: 'm' });
        expect(resumed.sessionId).toBe('old-1');
        expect(conn.last('session.resume')).toMatchObject({ sessionId: 'old-1', model: 'm' });
        expect(conn.methods()).not.toContain('session.eventLog.registerInterest');
    });

    it('registers interest in MCP OAuth events only when a handler is set', async () => {
        const { client, conn } = await started();
        const session = await client.createSession({ onMcpAuthRequest: () => ({ kind: 'cancelled' }) });
        expect(conn.last('session.eventLog.registerInterest')).toEqual({ sessionId: session.sessionId, eventType: 'mcp.oauth_required' });
    });

    it.each([
        ['no sessionId', () => ({}), 'session.resume response did not include a sessionId'],
        ['another sessionId', () => ({ sessionId: 'other' }), 'session.resume returned sessionId other but the caller requested wanted'],
    ])('rejects a resume answered with %s and drops the session', async (_label, answer, message) => {
        const { client, conn } = await started();
        FakeConnection.responder = (method, params) => method === 'session.resume' ? answer() : defaultResponder(method, params);
        await expect(client.resumeSession('wanted', {})).rejects.toThrow(message);
        // The failed session is forgotten: its events reach nobody and stop() does not detach it.
        conn.event('wanted', 'assistant.message', {});
        await client.stop();
        expect(conn.methods()).not.toContain('session.detach');
    });

    it('routes events to their session in order: typed handlers, then all-event handlers', async () => {
        const { client, conn } = await started();
        const a = await client.createSession({});
        const b = await client.createSession({});
        const order: string[] = [];
        a.on(event => order.push('a:all:' + event.type));
        a.on('session.idle', () => order.push('a:typed'));
        a.on(() => { throw new Error('ignored'); });
        b.on(event => order.push('b:' + event.type));
        conn.event(a.sessionId, 'session.idle');
        conn.event('unknown', 'session.idle');
        expect(order).toEqual(['a:typed', 'a:all:session.idle']);
    });

    it('keeps rpc proxies safe to print, await and serialize', async () => {
        const { client, conn } = await started();
        const session = await client.createSession({});
        const before = conn.requests.length;
        expect(Object.keys(session)).not.toContain('rpc');
        expect(JSON.stringify({ rpc: session.rpc.mcp })).toBe('{}');
        expect(String(Object.prototype.toString.call(session.rpc))).toBe('[object Function]');
        expect(await Promise.resolve(session.rpc.mcp)).toBe(session.rpc.mcp);
        expect(session.rpc.mcp).toBe(session.rpc.mcp);
        expect(session.rpc.constructor).toBeUndefined();
        expect(conn.requests.length).toBe(before);
    });

    it('stops delivering to an unsubscribed handler', async () => {
        const { client, conn } = await started();
        const session = await client.createSession({});
        const handler = vi.fn();
        const off = session.on(handler);
        off();
        conn.event(session.sessionId, 'session.idle');
        expect(handler).not.toHaveBeenCalled();
    });

    it('sends, aborts, switches model and calls rpc paths with the sessionId', async () => {
        const { client, conn } = await started();
        const session = await client.createSession({});
        expect(await session.send({ prompt: 'hi', mode: 'enqueue' })).toBe('m-1');
        expect(conn.last('session.send')).toEqual({ sessionId: session.sessionId, prompt: 'hi', mode: 'enqueue' });
        await session.abort();
        expect(conn.last('session.abort')).toEqual({ sessionId: session.sessionId });
        await session.setModel('gpt-y', { reasoningEffort: 'high' });
        expect(conn.last('session.model.switchTo')).toEqual({ modelId: 'gpt-y', reasoningEffort: 'high', sessionId: session.sessionId });
        await session.rpc.history.compact();
        expect(conn.last('session.history.compact')).toEqual({ sessionId: session.sessionId });
        await client.rpc.account.getQuota();
        expect(conn.last('account.getQuota')).toEqual({});
    });

    it('detaches with one retry, then drops later events and refuses new handlers', async () => {
        const { client, conn } = await started();
        const session = await client.createSession({});
        const handler = vi.fn();
        session.on(handler);
        let tries = 0;
        FakeConnection.responder = (method, params) => method === 'session.detach' ? { success: ++tries > 1 } : defaultResponder(method, params);
        await session.disconnect();
        expect(tries).toBe(2);
        conn.event(session.sessionId, 'session.idle');
        expect(handler).not.toHaveBeenCalled();
        expect(() => session.on(vi.fn())).toThrow('Session is disconnected');
        await session.disconnect();
        expect(tries).toBe(2);
    });

    it('detaches once when it is asked to twice at a time', async () => {
        const { client } = await started();
        const session = await client.createSession({});
        let tries = 0;
        FakeConnection.responder = (method, params) => method === 'session.detach' ? { success: ++tries > 0 } : defaultResponder(method, params);
        await Promise.all([session.disconnect(), session.disconnect()]);
        expect(tries).toBe(1);
    });

    it('reports a detach that fails twice', async () => {
        const { client } = await started();
        const session = await client.createSession({});
        FakeConnection.responder = (method, params) => method === 'session.detach' ? { success: false, error: 'busy' } : defaultResponder(method, params);
        await expect(session.disconnect()).rejects.toThrow(`Failed to disconnect session ${session.sessionId}: busy`);
    });

    it('marks every session disconnected when the process closes', async () => {
        const { client, conn } = await started();
        const session = await client.createSession({});
        conn.close('CLI server exited with code 1');
        expect(() => session.on(vi.fn())).toThrow('Session is disconnected');
    });
});

describe('permission prompts', () => {
    async function prompt(handler: (...args: any[]) => any, data: Record<string, unknown> = {}) {
        const { client, conn } = await started();
        const onPermissionRequest = vi.fn(handler);
        const session = await client.createSession({ onPermissionRequest });
        conn.event(session.sessionId, 'permission.requested', {
            requestId: 'r-1', permissionRequest: { kind: 'shell', fullCommandText: 'rm x' }, promptRequest: { title: 't' }, ...data,
        });
        await flush();
        await flush();
        return { conn, session, onPermissionRequest };
    }

    it('passes the request and invocation to the handler and sends its answer', async () => {
        const { conn, session, onPermissionRequest } = await prompt(() => ({ kind: 'approve-once' }));
        expect(onPermissionRequest).toHaveBeenCalledWith(
            { kind: 'shell', fullCommandText: 'rm x' },
            { sessionId: session.sessionId, managedSettingsEnabled: false, promptRequest: { title: 't' } },
        );
        expect(conn.last('session.permissions.handlePendingPermissionRequest')).toEqual({
            requestId: 'r-1', result: { kind: 'approve-once' }, sessionId: session.sessionId,
        });
    });

    it('unwraps an attributed answer with its decision context', async () => {
        const { conn } = await prompt(() => ({ kind: 'attributed', result: { kind: 'reject' }, decisionContext: { by: 'rule' } }));
        expect(conn.last('session.permissions.handlePendingPermissionRequest')).toMatchObject({
            requestId: 'r-1', result: { kind: 'reject' }, decisionContext: { by: 'rule' },
        });
    });

    it('answers user-not-available when the handler throws', async () => {
        const { conn } = await prompt(() => { throw new Error('boom'); });
        expect(conn.last('session.permissions.handlePendingPermissionRequest')).toMatchObject({ requestId: 'r-1', result: { kind: 'user-not-available' } });
    });

    it.each([
        ['a no-result answer', () => ({ kind: 'no-result' }), {}],
        ['a prompt a hook resolved', () => ({ kind: 'approve-once' }), { resolvedByHook: true }],
    ])('sends nothing for %s', async (_label, handler, data) => {
        const { conn } = await prompt(handler, data);
        expect(conn.methods()).not.toContain('session.permissions.handlePendingPermissionRequest');
    });
});

describe('MCP OAuth', () => {
    async function oauth(result: () => unknown, runtimeRefreshSupported = false) {
        const { client, conn } = await started();
        const session = await client.createSession({ onMcpAuthRequest: vi.fn(result) as any });
        conn.event(session.sessionId, 'mcp.oauth_required', { requestId: 'o-1', serverName: 'srv', runtimeRefreshSupported });
        await flush();
        await flush();
        return conn.last('session.mcp.oauth.handlePendingRequest');
    }

    it.each<[string, () => unknown, boolean, unknown]>([
        ['a token', () => ({ accessToken: 'at', expiresIn: 60 }), false, { kind: 'token', accessToken: 'at', expiresIn: 60 }],
        ['a cancel', () => ({ kind: 'cancelled' }), false, { kind: 'cancelled' }],
        ['a supported runtime refresh', () => ({ kind: 'runtimeRefresh' }), true, { kind: 'runtimeRefresh' }],
        ['an unsupported runtime refresh', () => ({ kind: 'runtimeRefresh' }), false, { kind: 'cancelled' }],
        ['an empty token', () => ({ accessToken: '' }), false, { kind: 'cancelled' }],
        ['a throwing handler', () => { throw new Error('no'); }, false, { kind: 'cancelled' }],
    ])('answers %s', async (_label, result, refresh, expected) => {
        expect(await oauth(result, refresh)).toMatchObject({ requestId: 'o-1', result: expected });
    });
});

describe('user input', () => {
    it('routes userInput.request to the session handler', async () => {
        const { client, conn } = await started();
        const onUserInputRequest = vi.fn(async () => ({ answer: 'yes', wasFreeform: false }));
        const session = await client.createSession({ onUserInputRequest });
        expect(conn.last('session.create')).toMatchObject({ requestUserInput: true });
        const answer = await conn.requestHandlers.get('userInput.request')!({ sessionId: session.sessionId, question: 'Go?', choices: ['yes'], allowFreeform: false });
        expect(answer).toEqual({ answer: 'yes', wasFreeform: false });
        expect(onUserInputRequest).toHaveBeenCalledWith({ question: 'Go?', choices: ['yes'], allowFreeform: false, requestId: undefined }, { sessionId: session.sessionId });
    });

    it.each([
        ['a malformed payload', { question: 1 }, 'Invalid user input request payload'],
        ['an unknown session', { sessionId: 'nope', question: 'q' }, 'Session not found: nope'],
    ])('rejects %s', async (_label, payload, message) => {
        const { conn } = await started();
        await expect(Promise.resolve().then(() => conn.requestHandlers.get('userInput.request')!(payload))).rejects.toThrow(message);
    });

    it('rejects when the session has no handler', async () => {
        const { client, conn } = await started();
        const session = await client.createSession({});
        await expect(conn.requestHandlers.get('userInput.request')!({ sessionId: session.sessionId, question: 'q' }) as Promise<unknown>)
            .rejects.toThrow('User input requested but no handler registered');
    });
});

describe('models', () => {
    it('normalizes capabilities, reads once and hands out copies', async () => {
        const { client, conn } = await started();
        FakeConnection.responder = (method, params) => method === 'models.list'
            ? { models: [{ id: 'a' }, { id: 'b', capabilities: { limits: { max_context_window_tokens: 9 } } }] }
            : defaultResponder(method, params);
        const first = await client.listModels();
        expect(first).toEqual([
            { id: 'a', capabilities: { supports: {}, limits: { max_context_window_tokens: 0 } } },
            { id: 'b', capabilities: { supports: {}, limits: { max_context_window_tokens: 9 } } },
        ]);
        first.pop();
        expect(await client.listModels()).toHaveLength(2);
        expect(conn.methods().filter(m => m === 'models.list')).toHaveLength(1);
    });

    it('reads again after a failure', async () => {
        const { client } = await started();
        let calls = 0;
        FakeConnection.responder = (method, params) => {
            if (method !== 'models.list') return defaultResponder(method, params);
            if (++calls === 1) throw new Error('offline');
            return { models: [] };
        };
        await expect(client.listModels()).rejects.toThrow('offline');
        await flush();
        await expect(client.listModels()).resolves.toEqual([]);
    });
});

describe('stop', () => {
    it('detaches each session, shuts the runtime down and disposes', async () => {
        const { client, conn } = await started();
        const a = await client.createSession({});
        await client.createSession({});
        expect(await client.stop()).toEqual([]);
        expect(conn.methods().filter(m => m === 'session.detach')).toHaveLength(2);
        expect(conn.methods().at(-1)).toBe('runtime.shutdown');
        expect(conn.inputEnded).toBe(true);
        expect(conn.closedReason).toBe('CLI server exited with code 0');
        expect(conn.disposed).toBe(true);
        expect(() => a.on(vi.fn())).toThrow('Session is disconnected');
    });

    it('kills a runtime that does not exit after EOF once the shutdown timeout passes', async () => {
        vi.useFakeTimers();
        try {
            const { client, conn } = await started();
            conn.lingers = true;
            const stopping = client.stop();
            await vi.advanceTimersByTimeAsync(SHUTDOWN_TIMEOUT_MS);
            expect(await stopping).toEqual([]);
            expect(conn.inputEnded).toBe(true);
            expect(conn.closedReason).toBe('disposed');
            expect(conn.disposed).toBe(true);
        } finally {
            vi.useRealTimers();
        }
    });

    it('reports detach failures but still shuts down', async () => {
        const { client, conn } = await started();
        const session = await client.createSession({});
        FakeConnection.responder = (method, params) => method === 'session.detach' ? { success: false, error: 'stuck' } : defaultResponder(method, params);
        const errors = await client.stop();
        expect(errors.map(e => e.message)).toEqual([`Failed to disconnect session ${session.sessionId}: stuck`]);
        expect(conn.methods().at(-1)).toBe('runtime.shutdown');
        expect(conn.disposed).toBe(true);
    });

    it('never restarts the CLI for a session call after stop', async () => {
        const { client } = await started();
        const session = await client.createSession({});
        await client.stop();
        await expect(session.abort()).rejects.toThrow(`Copilot session ${session.sessionId} is disconnected`);
        await expect(session.send('late')).rejects.toThrow('is disconnected');
        await expect(session.rpc.model.switchTo({ modelId: 'm' })).rejects.toThrow('is disconnected');
        await expect(session.disconnect()).resolves.toBeUndefined();
        expect(FakeConnection.instances).toHaveLength(1);
    });

    it('never restarts the CLI for a session call after the process exited', async () => {
        const { client, conn } = await started();
        const session = await client.createSession({});
        conn.close('CLI server exited with code 1');
        await expect(session.abort()).rejects.toThrow('is disconnected');
        expect(FakeConnection.instances).toHaveLength(1);
    });

    it('skips the goodbye when the process already exited, and is a no-op before start', async () => {
        expect(await new CopilotCliClient({ command: '/bin/copilot' }).stop()).toEqual([]);
        const { client, conn } = await started();
        await client.createSession({});
        conn.close('CLI server exited with code 1');
        const before = conn.requests.length;
        expect(await client.stop()).toEqual([]);
        expect(conn.requests.length).toBe(before);
        expect(conn.disposed).toBe(true);
    });
});
