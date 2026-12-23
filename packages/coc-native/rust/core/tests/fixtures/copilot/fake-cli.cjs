// A scripted stand-in for `copilot --headless --no-auto-update --stdio`:
// Content-Length framed JSON-RPC 2.0 on stdio, like vscode-jsonrpc.
//
// Requests it answers:
//   connect            -> { protocolVersion: 3, argv }   (argv = its own args)
//   echo               -> params
//   fail               -> error { code: -32001, message: 'nope', data: { why: 1 } }
//   fail_bare          -> error {}   (no code, no message)
//   ask                -> sends the client a `userInput.request` (id "srv-1"),
//                         then answers `ask` with the client's reply
//   notify_twice       -> two `session.event` notifications, then {}
//   split              -> {} written one byte at a time, with a junk frame
//                         (no Content-Length) before it
//   exit               -> writes `bye` to stderr and exits with code 3
//   env                -> { value: process.env[params.name] ?? null }
//
// Sessions, for scripted chat turns (coc's Copilot turn parity test):
//   session.create / session.resume -> { sessionId, workspacePath }; resuming
//                         `missing` fails
//   session.send       -> { messageId }, then the turn's `session.event`s,
//                         scripted by the prompt (see `turn` below); a send
//                         with mode `immediate` during a waiting turn steers it
//   session.abort      -> an `abort` event; session.detach -> { success }
//   session.model.switchTo -> {} (a later turn on `gone-model` fails as an
//                         unavailable model)
//   session.tasks.list -> the shells a turn started; session.permissions.
//                         handlePendingPermissionRequest answers a prompt;
//                         any other `session.*` call -> { success: true }
//   runtime.shutdown   -> {}
// With FAKE_COPILOT_LOG set, every message from the client is appended there
// as a JSON line (method and params, or the answer to a CLI request).
'use strict';

function write(message) {
    const body = Buffer.from(JSON.stringify(message), 'utf8');
    process.stdout.write(`Content-Length: ${body.length}\r\n\r\n`);
    process.stdout.write(body);
}

const waiting = new Map();
let buffer = Buffer.alloc(0);
let serverIds = 1;
let eventIds = 1;
/** Per session: model, waiting turn, permission waiters, shells. */
const sessions = new Map();

function event(sessionId, type, data = {}) {
    write({ jsonrpc: '2.0', method: 'session.event', params: { sessionId, event: { id: `e-${eventIds++}`, type, data } } });
}

function reply(sessionId, text) {
    event(sessionId, 'assistant.turn_start', { turnId: '1' });
    event(sessionId, 'assistant.message_delta', { messageId: 'msg', deltaContent: text.slice(0, 5) });
    event(sessionId, 'assistant.message_delta', { messageId: 'msg', deltaContent: text.slice(5) });
    event(sessionId, 'assistant.message', { messageId: 'msg', content: text });
    event(sessionId, 'assistant.usage', { model: 'fake-model', inputTokens: 10, outputTokens: 5 });
    event(sessionId, 'assistant.turn_end', { turnId: '1' });
    event(sessionId, 'session.idle', {});
}

/** Ask the client something (a CLI→client request); resolves with its answer. */
function askClient(method, params) {
    const id = `srv-${++serverIds}`;
    return new Promise(resolve => {
        waiting.set(id, message => resolve(message));
        write({ jsonrpc: '2.0', id, method, params });
    });
}

/** The scripted turn for `prompt`. */
function turn(sessionId, prompt) {
    const session = sessions.get(sessionId);
    event(sessionId, 'user.message', { content: prompt });
    if (session.model === 'gone-model') {
        event(sessionId, 'session.error', { errorType: 'model', message: 'Model "gone-model" is not available' });
        return;
    }
    if (prompt === 'please fail') {
        event(sessionId, 'session.error', { errorType: 'model', message: 'the model failed' });
        return;
    }
    if (prompt === 'use a tool') {
        event(sessionId, 'assistant.turn_start', { turnId: '0' });
        event(sessionId, 'tool.execution_start', { toolCallId: 't-1', toolName: 'bash', arguments: { command: 'ls' } });
        event(sessionId, 'tool.execution_complete', { toolCallId: 't-1', success: true, result: { content: 'a\nb' } });
        event(sessionId, 'assistant.turn_end', { turnId: '0' });
        reply(sessionId, 'listed: a b');
        return;
    }
    if (prompt === 'ask permission') {
        event(sessionId, 'assistant.turn_start', { turnId: '0' });
        event(sessionId, 'tool.execution_start', { toolCallId: 't-2', toolName: 'bash', arguments: { command: 'touch x' } });
        session.permission = result => {
            event(sessionId, 'tool.execution_complete', { toolCallId: 't-2', success: result.kind === 'approve-once', result: { content: result.kind } });
            reply(sessionId, `permission: ${result.kind}`);
        };
        event(sessionId, 'permission.requested', {
            requestId: 'perm-1',
            permissionRequest: { kind: 'shell', toolCallId: 't-2', fullCommandText: 'touch x', intention: 'make a file' },
        });
        return;
    }
    if (prompt === 'ask me') {
        askClient('userInput.request', { sessionId, question: 'which one?', choices: ['a', 'b'], allowFreeform: true, requestId: 'q-1' })
            .then(message => reply(sessionId, `answer: ${JSON.stringify(message.result ?? message.error)}`));
        return;
    }
    if (prompt === 'please wait' || prompt === 'start a shell') {
        if (prompt === 'start a shell') {
            const child = require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore', detached: true });
            child.unref();
            if (process.env.FAKE_COPILOT_LOG) {
                require('fs').appendFileSync(process.env.FAKE_COPILOT_LOG, JSON.stringify({ shell: { pid: child.pid } }) + '\n');
            }
            session.shells.push({ id: `shell-${child.pid}`, type: 'shell', status: 'running', pid: child.pid, command: 'sleep 60' });
        }
        event(sessionId, 'assistant.turn_start', { turnId: '0' });
        session.waiting = true;
        return;
    }
    reply(sessionId, `echo: ${prompt}`);
}

function onSession(id, method, params) {
    const sessionId = params && params.sessionId;
    const session = sessions.get(sessionId);
    switch (method) {
        case 'session.create':
        case 'session.resume':
            if (method === 'session.resume' && sessionId === 'missing') {
                write({ jsonrpc: '2.0', id, error: { code: -32002, message: 'Session not found: missing' } });
                return;
            }
            sessions.set(sessionId, { model: params.model, waiting: false, shells: [], permission: undefined });
            write({ jsonrpc: '2.0', id, result: { sessionId, workspacePath: `/ws/${sessionId}` } });
            return;
        case 'session.send':
            write({ jsonrpc: '2.0', id, result: { messageId: `m-${eventIds}` } });
            if (session.waiting && params.mode === 'immediate') {
                session.waiting = false;
                event(sessionId, 'user.message', { content: params.prompt });
                event(sessionId, 'assistant.turn_end', { turnId: '0' });
                reply(sessionId, `steered: ${params.prompt}`);
                return;
            }
            turn(sessionId, params.prompt);
            return;
        case 'session.abort':
            write({ jsonrpc: '2.0', id, result: {} });
            if (session) session.waiting = false;
            event(sessionId, 'abort', { reason: 'user' });
            return;
        case 'session.detach':
            write({ jsonrpc: '2.0', id, result: { success: true } });
            return;
        case 'session.model.switchTo':
            if (session) session.model = params.modelId;
            write({ jsonrpc: '2.0', id, result: {} });
            return;
        case 'session.tasks.list':
            write({ jsonrpc: '2.0', id, result: { tasks: session ? session.shells : [] } });
            return;
        case 'session.permissions.handlePendingPermissionRequest': {
            write({ jsonrpc: '2.0', id, result: { success: true } });
            const answer = session && session.permission;
            if (answer) {
                session.permission = undefined;
                answer(params.result);
            }
            return;
        }
        default:
            write({ jsonrpc: '2.0', id, result: { success: true } });
    }
}

function onMessage(message) {
    if (process.env.FAKE_COPILOT_LOG) {
        const entry = message.method === undefined
            ? { answer: message.result ?? message.error }
            : { method: message.method, params: message.params };
        require('fs').appendFileSync(process.env.FAKE_COPILOT_LOG, JSON.stringify(entry) + '\n');
    }
    if (message.method === undefined) {
        const reply = waiting.get(message.id);
        if (reply) {
            waiting.delete(message.id);
            reply(message);
        }
        return;
    }
    const { id, method, params } = message;
    switch (method) {
        case 'connect':
            write({ jsonrpc: '2.0', id, result: { protocolVersion: 3, argv: process.argv.slice(2) } });
            break;
        case 'echo':
            write({ jsonrpc: '2.0', id, result: params });
            break;
        case 'fail':
            write({ jsonrpc: '2.0', id, error: { code: -32001, message: 'nope', data: { why: 1 } } });
            break;
        case 'fail_bare':
            write({ jsonrpc: '2.0', id, error: {} });
            break;
        case 'ask':
            waiting.set('srv-1', reply => write({ jsonrpc: '2.0', id, result: reply.result ?? { error: reply.error } }));
            write({ jsonrpc: '2.0', id: 'srv-1', method: 'userInput.request', params: { question: 'ok?' } });
            break;
        case 'notify_twice':
            write({ jsonrpc: '2.0', method: 'session.event', params: { sessionId: 's', event: { type: 'a' } } });
            write({ jsonrpc: '2.0', method: 'session.event', params: { sessionId: 's', event: { type: 'b', text: 'héllo' } } });
            write({ jsonrpc: '2.0', id, result: {} });
            break;
        case 'split': {
            process.stdout.write('X-Junk: 1\r\n\r\n');
            const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, result: { text: 'ünïcode' } }), 'utf8');
            const frame = Buffer.concat([Buffer.from(`content-length: ${body.length}\r\n\r\n`), body]);
            let i = 0;
            const tick = () => {
                if (i < frame.length) {
                    process.stdout.write(frame.subarray(i, i + 1));
                    i += 1;
                    setTimeout(tick, 1);
                }
            };
            tick();
            break;
        }
        case 'runtime.shutdown':
            write({ jsonrpc: '2.0', id, result: {} });
            break;
        case 'env':
            write({ jsonrpc: '2.0', id, result: { value: process.env[params.name] ?? null } });
            break;
        case 'exit':
            process.stderr.write('bye\n');
            process.exit(3);
            break;
        default:
            if (method.startsWith('session.')) {
                onSession(id, method, params);
                break;
            }
            write({ jsonrpc: '2.0', id, error: { code: -32601, message: `Unhandled method ${method}` } });
    }
}

process.stdin.on('data', chunk => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
        const end = buffer.indexOf('\r\n\r\n');
        if (end < 0) return;
        const match = /content-length:\s*(\d+)/i.exec(buffer.subarray(0, end).toString());
        const length = Number(match[1]);
        if (buffer.length < end + 4 + length) return;
        const body = buffer.subarray(end + 4, end + 4 + length).toString('utf8');
        buffer = buffer.subarray(end + 4 + length);
        onMessage(JSON.parse(body));
    }
});
