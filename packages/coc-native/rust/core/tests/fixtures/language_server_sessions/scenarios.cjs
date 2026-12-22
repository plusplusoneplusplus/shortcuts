// Whole-session and manager scenarios shared by generate-golden.cjs (run
// over the pre-port TypeScript) and coc's
// test/server/language-servers/sessions-golden.test.ts (run over the ported
// session and manager). Sessions run over a scripted fake connection;
// manager scenarios over fake sessions and a temp data directory.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve('/work/project');
const stateJson = (state) => JSON.stringify({ ...state, lastAttemptAt: state.lastAttemptAt === undefined ? undefined : 'T' });

function makeFakeConnection(script, log, RequestError) {
    let instance = 0;
    return (options) => {
        const attempt = instance++;
        const plan = script.attempts[Math.min(attempt, script.attempts.length - 1)];
        log.push(['spawn', attempt]);
        if (plan.spawnError) {
            throw Object.assign(new Error(plan.spawnError.message), { code: plan.spawnError.code });
        }
        let exitResolve;
        const exited = new Promise((resolve) => { exitResolve = resolve; });
        const connection = {
            notifications: new Map(),
            requests: new Map(),
            hasExited: false,
            disposed: false,
            onNotification(method, handler) {
                if (!this.notifications.has(method)) this.notifications.set(method, []);
                this.notifications.get(method).push(handler);
            },
            onRequest(method, handler) { this.requests.set(method, handler); },
            async sendRequest(method, params) {
                log.push(['request', method]);
                if (method === 'initialize') {
                    if (plan.progressBeforeReady) {
                        for (const handler of this.notifications.get('$/progress') ?? []) handler(plan.progressBeforeReady);
                    }
                    if (plan.initialize === 'timeout') {
                        throw new RequestError('timeout', 'initialize', 'Request initialize timed out after 20000ms');
                    }
                    if (plan.initialize === 'error') {
                        throw new RequestError('server-error', 'initialize', plan.message);
                    }
                    if (plan.initialize === 'exit') {
                        setImmediate(() => this.exit(plan.how ?? 'exit code 1'));
                        throw new RequestError('closed', 'initialize', 'Language server exited');
                    }
                    return plan.result;
                }
                if (method === 'shutdown') return null;
                return { echo: method, params: params ?? null };
            },
            sendNotification(method, params) {
                if (this.disposed) return false;
                log.push(['notify', method, params === undefined ? null : JSON.stringify(params)]);
                return true;
            },
            dispose() { this.disposed = true; },
            waitForExit() { return exited; },
            kill(signal) {
                log.push(['kill', signal ?? 'SIGTERM']);
                setImmediate(() => this.exit(`signal ${signal ?? 'SIGTERM'}`, true));
            },
            stderrTail() { return plan.stderr ?? ''; },
            setRequestTimeoutsSuspended(value) { log.push(['suspend', value]); },
            exit(how, quiet) {
                if (this.hasExited) return;
                this.hasExited = true;
                exitResolve();
                if (!quiet || plan.reportKillExit) options.onExit(how);
            },
            progress(params) {
                for (const handler of this.notifications.get('$/progress') ?? []) handler(params);
            },
            request(method, params) { return this.requests.get(method)(params); },
        };
        script.connections.push(connection);
        return connection;
    };
}
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
const sessionScenarios = [
    { name: 'ready with settings', definition: { settings: { demo: { level: 2 } }, initializationOptions: { x: 1 } }, attempts: [{ result: { capabilities: { hoverProvider: true, z: 1, a: 2 }, serverInfo: { name: 'demo', version: '1.0' } } }], steps: ['start', 'stop'] },
    { name: 'null initialize result', attempts: [{ result: null }], steps: ['start'] },
    { name: 'initialize error', options: { recoveryCommand: 'rustup component add rust-analyzer' }, attempts: [{ initialize: 'error', message: `bad root ${ROOT}/x KEY=v`, stderr: 'warn: a\nerror: b /tmp/demo/log\n' }], steps: ['start'] },
    { name: 'initialize timeout', attempts: [{ initialize: 'timeout' }], steps: ['start'] },
    { name: 'rustup missing', options: { recoveryCommand: 'rustup component add rust-analyzer', unavailableDetail: 'rust-analyzer is missing' }, attempts: [{ initialize: 'error', message: 'exit', stderr: "error: 'rust-analyzer' is not installed for the toolchain 'stable'" }], steps: ['start'] },
    { name: 'rustup missing default detail', options: { recoveryCommand: 'x' }, attempts: [{ initialize: 'error', message: 'exit', stderr: 'error: Unknown proxy name' }], steps: ['start'] },
    { name: 'spawn ENOENT', options: { commandLabel: 'demo-ls', unavailableDetail: 'Install demo', recoveryCommand: 'demo install' }, attempts: [{ spawnError: { code: 'ENOENT', message: 'spawn demo-ls ENOENT' } }], steps: ['start'] },
    { name: 'spawn EACCES', attempts: [{ spawnError: { code: 'EACCES', message: 'spawn /opt/tools/bin/demo-ls EACCES' } }], steps: ['start'] },
    { name: 'crash and recover', options: { restartBackoffMs: 1 }, attempts: [{ result: {} }], steps: ['attach', 'start', 'crash', 'wait', 'wait', 'crash', 'wait', 'wait'] },
    { name: 'crash without references', attempts: [{ result: {} }], steps: ['start', 'crash'] },
    { name: 'crash budget exhausted', options: { restartBackoffMs: 1, maxRestarts: 1 }, attempts: [{ result: {} }, { initialize: 'exit', how: 'exit code 9', stderr: 'boom' }], steps: ['attach', 'start', 'crash', 'wait', 'wait', 'wait', 'wait'] },
    { name: 'restart after crash fails', options: { restartBackoffMs: 1, maxRestarts: 3 }, attempts: [{ result: {} }, { initialize: 'error', message: 'nope' }], steps: ['attach', 'start', 'crash', 'wait', 'wait', 'wait'] },
    { name: 'progress', attempts: [{ result: {}, progressBeforeReady: { token: 'p', value: { kind: 'begin' } } }], steps: ['start', ['progress', { token: 'p', value: { kind: 'end' } }], ['progress', { token: 2, value: { kind: 'begin' } }], ['progress', { token: 2, value: { kind: 'end' } }]] },
    { name: 'registrations', attempts: [{ result: {} }], steps: ['start', ['register', { registrations: [{ id: 'w', method: 'workspace/didChangeWatchedFiles', registerOptions: { watchers: [] } }] }], ['unregister', { unregisterations: [{ id: 'w' }] }], 'stop'] },
    { name: 'prime', prime: true, attempts: [{ result: {} }], steps: ['start', ['send', 'workspace/symbol'], ['send', 'workspace/symbol'], ['notify', 'textDocument/didOpen', { textDocument: { uri: 'file:///work/project/b.txt', languageId: 'plaintext', version: 1, text: 'b' } }], ['send', 'workspace/symbol'], ['notify', 'textDocument/didClose', { textDocument: { uri: 'file:///work/project/b.txt' } }], ['send', 'workspace/symbol']] },
    { name: 'user restart', attempts: [{ result: {} }, { initialize: 'error', message: 'second' }, { result: { serverInfo: { name: 'again' } } }], steps: ['start', 'restart', 'restart'] },
    { name: 'idle stop', options: { idleTimeoutMs: 5 }, attempts: [{ result: {} }], steps: ['attach', 'start', 'release', 'wait', 'wait'] },
];
async function runSessionScenario(scenario, { LanguageServerSession, RequestError, setConnectionFactory }) {
    const log = [];
    const script = { attempts: scenario.attempts, connections: [] };
    setConnectionFactory(makeFakeConnection(script, log, RequestError));
    const states = [];
    const session = new LanguageServerSession({
        definition: { id: 'demo', displayName: 'Demo', command: '/opt/tools/bin/demo-ls', args: ['--stdio'], languageIds: ['plaintext'], filePatterns: ['**/*.txt'], ...(scenario.definition ?? {}) },
        rootPath: ROOT,
        killGraceMs: 5,
        ...(scenario.options ?? {}),
        primeDocument: scenario.prime ? () => ({ uri: 'file:///work/project/a.txt', languageId: 'plaintext', text: 'a' }) : undefined,
        onStateChange: (state) => states.push(stateJson(state)),
    });
    let release;
    for (const step of scenario.steps) {
        const [kind, arg, extra] = Array.isArray(step) ? step : [step];
        const latest = () => script.connections.at(-1);
        try {
            switch (kind) {
                case 'start': await session.start(); log.push(['started']); break;
                case 'stop': await session.stop(); break;
                case 'restart': await session.restart(); log.push(['restarted']); break;
                case 'attach': release = session.attach(); break;
                case 'release': release(); break;
                case 'crash': latest().exit('exit code 1'); break;
                case 'wait': await tick(); break;
                case 'progress': latest().progress(arg); break;
                case 'register': latest().request('client/registerCapability', arg); break;
                case 'unregister': latest().request('client/unregisterCapability', arg); break;
                case 'send': log.push(['result', JSON.stringify(await session.sendRequest(arg, extra))]); break;
                case 'notify': log.push(['sent', session.sendNotification(arg, extra)]); break;
                default: throw new Error(kind);
            }
        } catch (error) {
            log.push(['error', error.message]);
        }
    }
    await tick();
    await session.dispose();
    return { name: scenario.name, scenario, states, log };
}

function echoDefinition(overrides) {
    return { id: 'echo', displayName: 'Echo', command: 'echo-ls', args: [], languageIds: ['plaintext'], filePatterns: ['**/*.txt'], rootMarkers: [], ...overrides };
}
const managerScenarios = [
    {
        name: 'share, release, reacquire',
        definitions: [echoDefinition({})],
        steps: [['acquire', 'w1', 'b1', 'a.txt'], ['acquire', 'w1', 'b1', 'sub/b.txt'], ['acquire', 'w1', 'b2', 'a.txt'], ['list'], ['release', 0], ['release', 0], ['list'], ['disposeEditing', 'w1', 'b2'], ['list'], ['disposeWorkspace', 'w1'], ['list']],
    },
    {
        name: 'workspace scope splits on a second owner',
        definitions: [echoDefinition({ sessionScope: 'workspace' })],
        steps: [['acquire', 'w1', 'b1', 'a.txt'], ['acquire', 'w1', 'b2', 'b.txt'], ['acquire', 'w1', 'b2', 'a.txt'], ['acquire', 'w1', 'b1', './a.txt'], ['list'], ['release', 0], ['acquire', 'w1', 'b3', 'a.txt'], ['disposeEditing', 'w1', 'b2'], ['list'], ['disposeEditing', 'w1', 'b1'], ['list']],
    },
    {
        name: 'capacity and eviction',
        limits: { maxSessionsPerWorkspace: 2, maxSessions: 3 },
        definitions: [echoDefinition({}), echoDefinition({ id: 'md', filePatterns: ['**/*.md'] }), echoDefinition({ id: 'log', filePatterns: ['**/*.log'], maxSessions: 1 })],
        steps: [['acquire', 'w1', 'b1', 'a.txt'], ['acquire', 'w1', 'b2', 'a.txt'], ['acquire', 'w1', 'b3', 'a.txt'], ['release', 1], ['acquire', 'w1', 'b3', 'a.txt'], ['list'], ['acquire', 'w2', 'b1', 'x.log'], ['acquire', 'w2', 'b2', 'x.log'], ['release', 3], ['acquire', 'w2', 'b2', 'x.log'], ['acquire', 'w3', 'b1', 'a.md'], ['list'], ['acquireAll', 'w2', 'b9', 'n.md'], ['list']],
    },
    {
        name: 'config change replaces sessions',
        definitions: [echoDefinition({}), echoDefinition({ id: 'md', filePatterns: ['**/*.md'] })],
        steps: [['acquire', 'w1', 'b1', 'a.txt'], ['acquire', 'w1', 'b1', 'a.md'], ['config', [echoDefinition({}), echoDefinition({ id: 'md', filePatterns: ['**/*.md'], args: ['--v2'] })]], ['wait'], ['list'], ['config', [echoDefinition({ settings: { a: 1 } })], ['/opt/bin']], ['wait'], ['list'], ['acquire', 'w1', 'b1', 'a.txt'], ['list'], ['config', [echoDefinition({ settings: { a: 1 } })], ['/opt/bin'], ['echo']], ['wait'], ['acquire', 'w1', 'b1', 'a.txt']],
    },
    {
        name: 'no definition and shutdown',
        definitions: [echoDefinition({})],
        steps: [['acquire', 'w1', 'b1', 'a.unknown'], ['acquireAll', 'w1', 'b1', 'a.unknown'], ['acquire', 'w1', 'b1', 'a.txt'], ['retry', 'w1', 0], ['retry', 'w2', 0], ['retry', 'w1', 'nope'], ['dispose'], ['acquire', 'w1', 'b1', 'a.txt'], ['acquireAll', 'w1', 'b1', 'a.txt']],
    },
    {
        name: 'definition timeouts reach the session',
        definitions: [echoDefinition({ requestTimeoutMs: 1234, idleTimeoutMs: 99 })],
        steps: [['acquire', 'w1', 'b1', 'deep/x/a.txt'], ['list']],
    },
];
async function runManagerScenario(scenario, { LanguageServerManager, writeLanguageServerConfig }) {
    const dataDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'lspsess-golden-')));
    const workspaceRoot = path.join(dataDir, 'workspace');
    fs.mkdirSync(workspaceRoot);
    const log = [];
    const sessions = [];
    const handles = [];
    const clean = (value) => JSON.parse(JSON.stringify(value).split(encodeURIComponent(workspaceRoot)).join('<ROOT>').split(JSON.stringify(workspaceRoot).slice(1, -1)).join('<ROOT>'));
    const config = (definitions, searchPaths, disabled) => {
        for (const ws of ['w1', 'w2', 'w3']) {
            const result = writeLanguageServerConfig(dataDir, ws, { definitions, searchPaths, disabled });
            if (!result.ok) throw new Error(JSON.stringify(result.errors));
        }
    };
    config(scenario.definitions);
    const manager = new LanguageServerManager({
        dataDir,
        ...(scenario.limits ?? {}),
        exists: () => false,
        env: {},
        createSession: (options) => {
            const index = sessions.length;
            const session = {
                index, status: 'disabled', references: 0,
                attach() { this.references++; let done = false; return () => { if (!done) { done = true; this.references--; log.push(['session-release', index, this.references]); } }; },
                getState() { return { status: this.status, definitionId: options.definition.id, displayName: options.definition.displayName, restarts: 0, generation: 0 }; },
                async restart() { log.push(['session-restart', index]); },
                async dispose() { log.push(['session-dispose', index]); },
            };
            sessions.push(session);
            log.push(['created', index, clean({ definition: options.definition.id, rootPath: options.rootPath, requestTimeoutMs: options.requestTimeoutMs ?? null, idleTimeoutMs: options.idleTimeoutMs ?? null, env: options.env ?? null })]);
            return session;
        },
    });
    manager.onSessionClosed((event) => log.push(['closed', clean(event)]));
    const record = (result) => {
        if (!result.ok) return { ok: false, reason: result.reason, detail: result.detail };
        const list = result.handles ?? [result.handle];
        return {
            ok: true,
            handles: list.map((handle) => {
                handles.push(handle);
                return clean({ index: handles.length - 1, key: handle.key, session: handle.session.index, definition: handle.definition.id, languageId: handle.languageId, rootPath: handle.rootPath });
            }),
        };
    };
    for (const [kind, ...args] of scenario.steps) {
        switch (kind) {
            case 'acquire': log.push(['acquire', args, record(manager.acquire({ workspaceId: args[0], editingSessionId: args[1], relativePath: args[2], workspaceRoot }))]); break;
            case 'acquireAll': log.push(['acquireAll', args, record(manager.acquireAll({ workspaceId: args[0], editingSessionId: args[1], relativePath: args[2], workspaceRoot }))]); break;
            case 'release': if (!handles[args[0]]) throw new Error(`${scenario.name}: no handle ${args[0]}`); handles[args[0]].release(); break;
            case 'list': log.push(['list', clean(manager.listStates().map(({ sessionId, ...rest }) => ({ ...rest, sessionId: typeof sessionId })))]); break;
            case 'disposeEditing': await manager.disposeEditingSession(args[0], args[1]); log.push(['disposed-editing', args]); break;
            case 'disposeWorkspace': await manager.disposeWorkspace(args[0]); log.push(['disposed-workspace', args]); break;
            case 'config': config(...args); break;
            case 'wait': await tick(); break;
            case 'retry': {
                const states = manager.listStates(args[0]);
                const id = typeof args[1] === 'number' ? manager.listStates()[args[1]]?.sessionId : args[1];
                log.push(['retry', args, await manager.retry(args[0], id), states.length]);
                break;
            }
            case 'dispose': await manager.dispose(); log.push(['manager-disposed', manager.size]); break;
            default: throw new Error(kind);
        }
    }
    await manager.dispose();
    fs.rmSync(dataDir, { recursive: true, force: true });
    return { name: scenario.name, scenario, log };
}

module.exports = { ROOT, stateJson, sessionScenarios, managerScenarios, runSessionScenario, runManagerScenario };
