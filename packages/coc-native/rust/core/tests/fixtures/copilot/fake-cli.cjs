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
//   models.list        -> two models; the first one's name says whose sign-in it is
//   account.getQuota   -> a plan's usage; with FAKE_COPILOT_QUOTA=fail an error
//   account.getCurrentAuth -> { authInfo } of the type FAKE_COPILOT_AUTH, or null;
//                         an error with FAKE_COPILOT_AUTH=fail
//   account.getAllUsers -> two accounts; the signed-in one has FAKE_COPILOT_TOKEN
//
// Sessions, for scripted chat turns (coc's Copilot turn parity test):
//   session.create / session.resume -> { sessionId, workspacePath }; resuming
//                         `missing` fails
//   session.send       -> { messageId }, then the turn's `session.event`s,
//                         scripted by the prompt (see `turn` below); a send
//                         with mode `immediate` during a waiting turn steers it
//                         a prompt with no script gets FAKE_COPILOT_SAYS, else
//                         an echo of itself; with FAKE_COPILOT_ASKS, the
//                         address of a server, that says what happens in a
//                         turn (see `askServer` below)
//   session.abort      -> an `abort` event; session.detach -> { success }
//   session.model.switchTo -> {} (a later turn on `gone-model` fails as an
//                         unavailable model)
//   session.plan.readSqlTodos, session.tools.getCurrentMetadata,
//   session.mcp.oauth.login -> fixed todos, tools and a sign-in page; none for
//                         the MCP servers `asks` (which reports that it wants a
//                         sign-in), `broker` (connected then) and `silent`, and
//                         an error for `refuses`
//   session.mcp.listTools -> two tools of the server, which
//                         session.tools.getCurrentMetadata then has too
//   session.mcp.list   -> the session's MCP servers, waiting for a sign-in
//                         (`broken`: failed, `off`: disabled)
//   session.history.compact -> what it removed; an error when the
//                         instructions say `fail`
//   session.history.truncate -> how many events went; an error for the event
//                         `gone`
//   session.tasks.list -> the shells a turn started; session.permissions.
//                         handlePendingPermissionRequest answers a prompt;
//                         any other `session.*` call -> { success: true }
//   runtime.shutdown   -> {}, once the turns that wait have ended without an error
// With FAKE_COPILOT_ANSWERS set, the function that module exports answers every
// prompt: `(prompt, model, attachments) => Promise<{ text } | { error }>`.
// With FAKE_COPILOT_LAST_LINE set, only a prompt's last line picks the script:
// what the user wrote, below what CoC adds and above a project's context.
// With FAKE_COPILOT_LOG set, every message from the client is appended there
// as a JSON line (method and params, or the answer to a CLI request), with
// the process as `cli` when FAKE_COPILOT_LOG_CLI is set. A CLI that CoC starts
// only to name a chat (its first prompt asks for a short title) is answered
// but left out of the log, so what a chat's own CLIs were told stays as it was:
// its lines are held until it sends something else, or for a second.
'use strict';

const { loopReply, withoutGoal } = require('../loop-replies.cjs');

/** The start of the prompt CoC names a chat with (coc-native `title_prompt`). */
const TITLE_PROMPT = 'Summarise the following ';
/** `held` until this CLI shows whether it only names a chat, then `on` or `off`. */
let logging = 'held';
let held = [];
let heldTimer;

function log(entry) {
    if (!process.env.FAKE_COPILOT_LOG || logging === 'off') return;
    if (process.env.FAKE_COPILOT_LOG_CLI) {entry.cli = `${process.pid} ${performance.timeOrigin}`;}
    const line = JSON.stringify(entry) + '\n';
    if (logging === 'on') {
        require('fs').appendFileSync(process.env.FAKE_COPILOT_LOG, line);
        return;
    }
    held.push(line);
    if (!heldTimer) heldTimer = setTimeout(() => settle(false), 1000);
}

/** Log what was held, unless this CLI only names a chat. */
function settle(names) {
    if (logging !== 'held') return;
    clearTimeout(heldTimer);
    logging = names ? 'off' : 'on';
    if (!names && held.length > 0) require('fs').appendFileSync(process.env.FAKE_COPILOT_LOG, held.join(''));
    held = [];
}
process.on('exit', () => settle(false));

function write(message) {
    const body = Buffer.from(JSON.stringify(message), 'utf8');
    process.stdout.write(`Content-Length: ${body.length}\r\n\r\n`);
    process.stdout.write(body);
}

const account = { host: 'https://github.com', login: 'someone' };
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

/** The model answers with nothing, which Copilot reports as an error. */
function saysNothing(sessionId) {
    event(sessionId, 'assistant.turn_start', { turnId: '1' });
    event(sessionId, 'assistant.message', { messageId: 'msg', content: '', toolRequests: [] });
    event(sessionId, 'assistant.turn_end', { turnId: '1' });
    event(sessionId, 'session.error', { errorType: 'query', message: 'No response was returned. Send your message again to retry.' });
}

/** Ask the client something (a CLI→client request); resolves with its answer. */
function askClient(method, params) {
    const id = `srv-${++serverIds}`;
    return new Promise(resolve => {
        waiting.set(id, message => resolve(message));
        write({ jsonrpc: '2.0', id, method, params });
    });
}

/** Call a tool of the session's first HTTP MCP server and reply with what it says. */
async function callTool(sessionId, servers, name, args) {
    const [serverName, server] = Object.entries(servers ?? {}).find(([, { type }]) => type === 'http');
    const ids = { toolCallId: 't-4', mcpServerName: serverName, mcpToolName: name };
    event(sessionId, 'assistant.turn_start', { turnId: '0' });
    event(sessionId, 'tool.execution_start', { ...ids, toolName: `${serverName}-${name}`, arguments: args });
    const response = await fetch(server.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...server.headers },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    const { result, error } = JSON.parse((await response.text()).replace(/^[^{]*/, ''));
    const content = result?.content?.map(part => part.text).join('') ?? JSON.stringify(error);
    event(sessionId, 'tool.execution_complete', { ...ids, success: !error && !result.isError, result: { content } });
    reply(sessionId, `tool said: ${content}`);
}

/** The end of a typed prompt: what follows `complete: ` in it, once a permission was answered. */
function completePrompt(session, sessionId, prompt) {
    const typed = JSON.parse(prompt.slice(prompt.lastIndexOf('\nPrefix: ') + '\nPrefix: '.length));
    const [, completion] = typed.split('complete: ');
    if (typed.endsWith('crash now')) process.exit(3);
    if (typed.endsWith('please wait')) {
        session.waiting = true;
        return;
    }
    if (typed.endsWith('no suggestion')) {
        reply(sessionId, '{"completion":null}');
        return;
    }
    if (completion === undefined) {
        reply(sessionId, 'Sure, here is more.');
        return;
    }
    session.permission = () => reply(sessionId, JSON.stringify({ completion }));
    event(sessionId, 'permission.requested', { requestId: 'perm-2', permissionRequest: { kind: 'shell', fullCommandText: 'ls', intention: 'look' } });
}

/** The scripted turn for `prompt`. */
function turn(sessionId, prompt, attachments = []) {
    const session = sessions.get(sessionId);
    event(sessionId, 'user.message', { content: prompt });
    if (session.model === 'gone-model') {
        event(sessionId, 'session.error', { errorType: 'model', message: 'Model "gone-model" is not available' });
        return;
    }
    if (process.env.FAKE_COPILOT_ANSWERS) {
        void require(process.env.FAKE_COPILOT_ANSWERS)(prompt, session.model, attachments).then(({ text, error }) => {
            if (error) event(sessionId, 'session.error', { errorType: 'model', message: error });
            else reply(sessionId, text);
        });
        return;
    }
    if (prompt === 'please fail') {
        event(sessionId, 'session.error', { errorType: 'model', message: 'the model failed' });
        return;
    }
    if (prompt === 'say nothing') {
        saysNothing(sessionId);
        return;
    }
    if (prompt === 'hit the limit') {
        event(sessionId, 'session.error', { errorType: 'quota', message: "You've hit your usage limit." });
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
    if (prompt === 'write a plan') {
        event(sessionId, 'assistant.turn_start', { turnId: '0' });
        event(sessionId, 'tool.execution_start', { toolCallId: 't-5', toolName: 'create', arguments: { path: '/notes/fix.plan.md', file_text: '# Plan' } });
        event(sessionId, 'tool.execution_complete', { toolCallId: 't-5', success: true, result: { content: 'Created' } });
        event(sessionId, 'assistant.turn_end', { turnId: '0' });
        reply(sessionId, 'planned');
        return;
    }
    if (prompt === 'ask permission' || prompt.startsWith('ask permission: ')) {
        const command = prompt.slice('ask permission: '.length) || 'touch x';
        event(sessionId, 'assistant.turn_start', { turnId: '0' });
        event(sessionId, 'tool.execution_start', { toolCallId: 't-2', toolName: 'bash', arguments: { command } });
        session.permission = result => {
            event(sessionId, 'tool.execution_complete', { toolCallId: 't-2', success: result.kind === 'approve-once', result: { content: result.kind } });
            reply(sessionId, `permission: ${result.kind}`);
        };
        event(sessionId, 'permission.requested', {
            requestId: 'perm-1',
            permissionRequest: { kind: 'shell', toolCallId: 't-2', fullCommandText: command, intention: 'make a file' },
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
                log({ shell: { pid: child.pid } });
            }
            session.shells.push({ id: `shell-${child.pid}`, type: 'shell', status: 'running', pid: child.pid, command: 'sleep 60' });
        }
        event(sessionId, 'assistant.turn_start', { turnId: '0' });
        session.waiting = true;
        return;
    }
    if (prompt === 'todos and compaction') {
        event(sessionId, 'assistant.turn_start', { turnId: '0' });
        event(sessionId, 'session.todos_changed', {});
        event(sessionId, 'session.compaction_start', { compactionAttemptId: 'c-1', trigger: 'threshold', currentTokens: 900 });
        event(sessionId, 'session.compaction_complete', {
            compactionAttemptId: 'c-1', trigger: 'threshold', success: true, preCompactionTokens: 900, postCompactionTokens: 100, tokenLimit: 1000,
        });
        setTimeout(() => reply(sessionId, 'tidied up'), 100);
        return;
    }
    if (prompt === 'use the context') {
        event(sessionId, 'assistant.turn_start', { turnId: '0' });
        event(sessionId, 'session.usage_info', { tokenLimit: 1000, currentTokens: 10 });
        event(sessionId, 'session.usage_info', { tokenLimit: 1000, currentTokens: 20 });
        setTimeout(() => reply(sessionId, 'used some'), 3300);
        return;
    }
    if (prompt === 'use a slow tool') {
        event(sessionId, 'assistant.turn_start', { turnId: '0' });
        event(sessionId, 'tool.execution_start', { toolCallId: 't-3', toolName: 'bash', arguments: { z: 1, command: 'make' } });
        event(sessionId, 'tool.execution_progress', { toolCallId: 't-3', progressMessage: 'half way' });
        setTimeout(() => {
            event(sessionId, 'tool.execution_complete', { toolCallId: 't-3', success: false, error: { message: 'make failed' } });
            reply(sessionId, 'it failed');
        }, 700);
        return;
    }
    if (prompt === 'leave a server running') {
        session.shells.push({ id: 'shell-1', type: 'shell', status: 'running', pid: 999999999, command: 'npm start' });
        event(sessionId, 'session.background_tasks_changed', {});
        reply(sessionId, 'it runs');
        return;
    }
    if (prompt === 'leave a real server running') {
        const child = require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60_000)'], { stdio: 'ignore', detached: true, windowsHide: true });
        child.unref();
        session.shells.push({ id: `shell-${child.pid}`, type: 'shell', status: 'running', pid: child.pid, command: 'npm start' });
        event(sessionId, 'session.background_tasks_changed', {});
        reply(sessionId, 'it runs');
        return;
    }
    if (prompt === 'nudge me') {
        event(sessionId, 'assistant.message', { messageId: 'a', content: 'Waiting.' });
        event(sessionId, 'user.message', { content: 'continue', isAutopilotContinuation: true });
        event(sessionId, 'assistant.message', { messageId: 'b', content: 'Still waiting.' });
        setTimeout(() => event(sessionId, 'session.idle', {}), 100);
        return;
    }
    if (prompt.startsWith('sign in to ')) {
        const serverName = prompt.slice('sign in to '.length);
        event(sessionId, 'assistant.turn_start', { turnId: '0' });
        event(sessionId, 'mcp.oauth_required', { requestId: 'auth-1', serverName, serverUrl: `https://${serverName}.example/mcp` });
        setTimeout(() => reply(sessionId, `sign-in: ${JSON.stringify(session.auth ?? null)}`), 200);
        return;
    }
    const tool = /^call tool (\S+) (\{.*\})$/.exec(prompt);
    if (tool) {
        void callTool(sessionId, session.mcpServers, tool[1], JSON.parse(tool[2]));
        return;
    }
    if (prompt.startsWith('Inline ghost-text autocomplete')) {
        completePrompt(session, sessionId, prompt);
        return;
    }
    if (prompt === 'crash now') {
        event(sessionId, 'assistant.turn_start', { turnId: '0' });
        setTimeout(() => { process.stderr.write('oops\n'); process.exit(3); }, 50);
        return;
    }
    reply(sessionId, process.env.FAKE_COPILOT_SAYS ?? `echo: ${prompt}`);
}

/**
 * A turn as the server at FAKE_COPILOT_ASKS tells it: it gets the prompt
 * and the session's MCP servers, and answers with JSON lines, `{ chunk }`, `{ tool }` (a `ToolEvent`) and last
 * `{ result }` (an `IInvocationResult`).
 */
async function askServer(sessionId, prompt) {
    const session = sessions.get(sessionId);
    const asked = session.asked = new AbortController();
    event(sessionId, 'user.message', { content: prompt });
    event(sessionId, 'assistant.turn_start', { turnId: '0' });
    const tell = ({ chunk, tool, result }) => {
        if (chunk !== undefined) event(sessionId, 'assistant.message_delta', { messageId: 'msg', deltaContent: chunk });
        if (tool?.type === 'tool-start') {
            event(sessionId, 'tool.execution_start', { toolCallId: tool.toolCallId, parentToolCallId: tool.parentToolCallId, toolName: tool.toolName, arguments: tool.parameters ?? {} });
        } else if (tool) {
            const outcome = tool.type === 'tool-complete' ? { success: true, result: { content: tool.result ?? '' } } : { success: false, error: { message: tool.error ?? 'failed' } };
            event(sessionId, 'tool.execution_complete', { toolCallId: tool.toolCallId, parentToolCallId: tool.parentToolCallId, ...outcome });
        }
        if (!result) return;
        if (!result.success) {
            event(sessionId, 'session.error', { errorType: 'model', message: result.error ?? 'the turn failed' });
            return;
        }
        const { inputTokens = 10, outputTokens = 5 } = result.tokenUsage ?? {};
        event(sessionId, 'assistant.message', { messageId: 'msg', content: result.response ?? '' });
        event(sessionId, 'assistant.usage', { model: 'fake-model', inputTokens, outputTokens });
        event(sessionId, 'assistant.turn_end', { turnId: '0' });
        event(sessionId, 'session.idle', {});
    };
    try {
        const response = await fetch(process.env.FAKE_COPILOT_ASKS, { method: 'POST', body: JSON.stringify({ prompt, model: session.model, mcpServers: session.mcpServers }), signal: asked.signal });
        let rest = '';
        for await (const part of response.body.pipeThrough(new TextDecoderStream())) {
            const lines = (rest + part).split('\n');
            rest = lines.pop();
            lines.forEach(line => tell(JSON.parse(line)));
        }
    } catch (error) {
        if (!asked.signal.aborted) tell({ result: { success: false, error: String(error) } });
    }
}

/** How an MCP server of the session is doing; one signs in once FAKE_COPILOT_SIGNED_IN, a file, is there. */
function mcpStatus(session, name) {
    if (name === 'broken') return 'failed';
    if (name === 'off') return 'disabled';
    const signedIn = process.env.FAKE_COPILOT_SIGNED_IN && require('fs').existsSync(process.env.FAKE_COPILOT_SIGNED_IN);
    return session.brokered || signedIn ? 'connected' : 'needs-auth';
}

function onSession(id, method, params) {
    const sessionId = params && params.sessionId;
    const session = sessions.get(sessionId);
    switch (method) {
        case 'session.create':
        case 'session.resume':
            if (params.model && params.model === process.env.FAKE_COPILOT_UNAVAILABLE_MODEL) {
                write({ jsonrpc: '2.0', id, error: { code: -32602, message: `Model "${params.model}" is not available.` } });
                return;
            }
            if (method === 'session.resume' && sessionId === 'missing') {
                write({ jsonrpc: '2.0', id, error: { code: -32002, message: 'Session not found: missing' } });
                return;
            }
            sessions.set(sessionId, { model: params.model, mcpServers: params.mcpServers, waiting: false, shells: [], permission: undefined });
            write({ jsonrpc: '2.0', id, result: { sessionId, workspacePath: `/ws/${sessionId}` } });
            return;
        case 'session.send':
            write({ jsonrpc: '2.0', id, result: { messageId: `m-${eventIds}` } });
            if (session.waiting && params.mode === 'immediate') {
                session.waiting = false;
                event(sessionId, 'user.message', { content: params.displayPrompt ?? params.prompt, transformedContent: params.prompt });
                event(sessionId, 'assistant.turn_end', { turnId: '0' });
                if (params.prompt.endsWith('say nothing')) saysNothing(sessionId);
                else reply(sessionId, `steered: ${params.prompt}`);
                return;
            }
            if (process.env.FAKE_COPILOT_ASKS) {
                if (params.prompt.startsWith(TITLE_PROMPT)) reply(sessionId, 'Generated Title');
                else void askServer(sessionId, params.prompt);
                return;
            }
            turn(sessionId, loopReply(params.prompt)
                ?? (process.env.FAKE_COPILOT_LAST_LINE ? withoutGoal(params.prompt.split('\n\n<repo_group_context>')[0].trimEnd().split('\n').pop()) : params.prompt), params.attachments);
            return;
        case 'session.abort':
            write({ jsonrpc: '2.0', id, result: {} });
            if (session) {
                session.waiting = false;
                session.asked?.abort();
            }
            event(sessionId, 'abort', { reason: 'user' });
            return;
        case 'session.detach':
            write({ jsonrpc: '2.0', id, result: { success: true } });
            return;
        case 'session.model.switchTo':
            if (params.modelId && params.modelId === process.env.FAKE_COPILOT_UNAVAILABLE_MODEL) {
                write({ jsonrpc: '2.0', id, error: { code: -32602, message: `Model "${params.modelId}" is not available.` } });
                return;
            }
            if (session) session.model = params.modelId;
            write({ jsonrpc: '2.0', id, result: {} });
            return;
        case 'session.history.compact':
            if ((params.customInstructions ?? '').includes('fail')) {
                write({ jsonrpc: '2.0', id, error: { code: -32000, message: 'the history could not be compacted' } });
                return;
            }
            write({ jsonrpc: '2.0', id, result: {
                success: true, tokensRemoved: 900, messagesRemoved: 1, summaryContent: 'They said hello.',
                contextWindow: { tokenLimit: 1000, currentTokens: 100, messagesLength: 1, systemTokens: 30, conversationTokens: 60, toolDefinitionsTokens: 10 },
            } });
            return;
        case 'session.history.truncate':
            write({ jsonrpc: '2.0', id, ...(params.eventId === 'gone' ? { error: { code: -32000, message: 'Event not found: gone' } } : { result: { eventsRemoved: 2 } }) });
            return;
        case 'session.plan.readSqlTodos':
            write({ jsonrpc: '2.0', id, result: { rows: [{ id: '1', title: 'Look', status: 'done' }, { id: '2', title: 'Leap', status: 'pending' }] } });
            return;
        case 'session.tools.getCurrentMetadata':
            write({ jsonrpc: '2.0', id, result: { tools: [{ name: 'bash', description: 'Run a command', input_schema: { type: 'object' } }, ...(session?.listed ?? [])] } });
            return;
        case 'session.mcp.listTools':
            session.listed = [{ name: `${params.serverName}-find`, mcpServerName: params.serverName, mcpToolName: 'find', input_schema: { type: 'object', a: 1 } }];
            write({ jsonrpc: '2.0', id, result: { tools: [{ name: 'find', description: 'Find it' }, { name: 'plain' }] } });
            return;
        case 'session.mcp.list': {
            const servers = Object.keys((session && session.mcpServers) || {}).map(name => ({ name, status: mcpStatus(session, name) }));
            write({ jsonrpc: '2.0', id, result: { success: true, servers } });
            return;
        }
        case 'session.mcp.oauth.login':
            if (params.serverName === 'refuses') {
                write({ jsonrpc: '2.0', id, error: { code: -32000, message: 'no sign-in here' } });
                return;
            }
            if (['asks', 'broker', 'silent'].includes(params.serverName)) {
                if (params.serverName === 'asks') event(sessionId, 'mcp.oauth_required', { requestId: 'asked-1', serverName: 'asks' });
                session.brokered = params.serverName === 'broker';
                write({ jsonrpc: '2.0', id, result: {} });
                return;
            }
            write({ jsonrpc: '2.0', id, result: { authorizationUrl: `https://sign-in.example/${params.serverName}` } });
            return;
        case 'session.mcp.oauth.handlePendingRequest':
            if (session) session.auth ??= params.result;
            write({ jsonrpc: '2.0', id, result: { success: true } });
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
    if (message.method === 'session.send') {
        settle(String(message.params?.prompt ?? '').startsWith(TITLE_PROMPT));
    } else if (message.method !== 'connect' && message.method !== 'session.create') {
        settle(false);
    }
    log(message.method === undefined
        ? { answer: message.result ?? message.error }
        : { method: message.method, params: message.params });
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
        case 'models.list':
            write({ jsonrpc: '2.0', id, result: { models: [
                {
                    id: 'fake-large', name: `Large of ${process.env.COPILOT_SDK_AUTH_TOKEN ?? 'its own sign-in'}`,
                    capabilities: { supports: { vision: true, reasoningEffort: true }, limits: { max_context_window_tokens: 400000, max_prompt_tokens: 272000 } },
                    supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'], defaultReasoningEffort: 'medium',
                    billing: { multiplier: 1.5, tokenPrices: { longContext: { contextMax: 1000000 } } },
                },
                { id: 'fake-small', name: 'Small' },
            ] } });
            break;
        case 'account.getQuota':
            if (process.env.FAKE_COPILOT_QUOTA === 'fail') {
                write({ jsonrpc: '2.0', id, error: { code: -32603, message: 'not signed in' } });
                break;
            }
            write({ jsonrpc: '2.0', id, result: { quotaSnapshots: {
                premium_interactions: {
                    isUnlimitedEntitlement: false, entitlementRequests: 300, usedRequests: 30, remainingPercentage: 90,
                    usageAllowedWithExhaustedQuota: true, overage: 0, resetDate: '2027-01-01T00:00:00Z',
                },
                chat: { isUnlimitedEntitlement: true, entitlementRequests: 0, usedRequests: 0, remainingPercentage: 100 },
            } } });
            break;
        case 'account.getAllUsers':
            write({ jsonrpc: '2.0', id, result: [
                { authInfo: { type: 'user', host: account.host, login: 'other' }, token: 'gho_other' },
                { authInfo: { type: 'user', ...account }, token: process.env.FAKE_COPILOT_TOKEN },
            ] });
            break;
        case 'account.getCurrentAuth':
            if (process.env.FAKE_COPILOT_AUTH === 'fail') {
                write({ jsonrpc: '2.0', id, error: { code: -32000, message: 'no auth' } });
            } else {
                write({ jsonrpc: '2.0', id, result: { authInfo: process.env.FAKE_COPILOT_AUTH ? { type: process.env.FAKE_COPILOT_AUTH, ...account } : null } });
            }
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
            for (const [sessionId, session] of sessions) {if (session.waiting) {reply(sessionId, 'half');}}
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
