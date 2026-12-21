#!/usr/bin/env node
// A scripted stand-in for the Claude Code CLI in stream-json mode, for
// query() tests. It records its argv and environment markers in the
// initialize answer and plays FAKE_CLAUDE_SCENARIO per user message:
//   reply    (default) assistant text, then result + session idle
//   tool     asks can_use_tool, runs hook_callback hook_0 when allowed, then reply
//   busy     result while the session stays "running"; idle 300 ms later
//   error    an error result, then exit 1 with stderr
//   crash    exit 2 with stderr "boom"
//   hang     nothing (for abort/close)
// get_context_usage and interrupt are answered; EOF exits 0.
'use strict';

const write = message => process.stdout.write(`${JSON.stringify(message)}\n`);
const scenario = process.env.FAKE_CLAUDE_SCENARIO || 'reply';
const waiting = new Map();
let next = 0;
let hooks = {};

function ask(request) {
    const id = `cli-${next++}`;
    return new Promise(resolve => {
        waiting.set(id, resolve);
        write({ type: 'control_request', request_id: id, request });
    });
}

function state(value) {
    write({ type: 'system', subtype: 'session_state_changed', state: value });
}

function reply(text) {
    write({ type: 'assistant', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text }] } });
    write({ type: 'result', subtype: 'success', is_error: false, result: text });
    state('idle');
}

async function onUser(message) {
    state('running');
    const text = typeof message.message.content === 'string' ? message.message.content : JSON.stringify(message.message.content);
    switch (scenario) {
        case 'tool': {
            const answer = await ask({ subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'ls' }, tool_use_id: 'toolu_1' });
            if (answer.subtype === 'success' && answer.response.behavior === 'allow') {
                const ids = (hooks.PostToolUse || []).flatMap(m => m.hookCallbackIds);
                for (const id of ids) {
                    const hook = await ask({ subtype: 'hook_callback', callback_id: id, input: { hook_event_name: 'PostToolUse', tool_name: 'Bash' }, tool_use_id: 'toolu_1' });
                    write({ type: 'system', subtype: 'hook_answer', answer: hook });
                }
            }
            reply(`tool ${JSON.stringify(answer.subtype === 'success' ? answer.response : { error: answer.error })}`);
            break;
        }
        case 'busy':
            write({ type: 'result', subtype: 'success', is_error: false, result: 'early' });
            setTimeout(() => state('idle'), 300);
            break;
        case 'error':
            write({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: [' quota hit ', ''] });
            process.stderr.write('failed\n');
            setTimeout(() => process.exit(1), 20);
            break;
        case 'crash':
            process.stderr.write('boom\n');
            process.exit(2);
            break;
        case 'hang':
            break;
        default:
            reply(`echo: ${text}`);
    }
}

function onMessage(message) {
    if (message.type === 'control_response') {
        const resolve = waiting.get(message.response.request_id);
        waiting.delete(message.response.request_id);
        resolve?.(message.response);
        return;
    }
    if (message.type === 'user') {
        void onUser(message);
        return;
    }
    if (message.type !== 'control_request') return;
    const { request_id: id, request } = message;
    const ok = response => write({ type: 'control_response', response: { subtype: 'success', request_id: id, response } });
    switch (request.subtype) {
        case 'initialize':
            hooks = request.hooks || {};
            ok({
                argv: process.argv.slice(2),
                env: {
                    entrypoint: process.env.CLAUDE_CODE_ENTRYPOINT,
                    sdkVersion: process.env.CLAUDE_AGENT_SDK_VERSION,
                    readsState: process.env.CLAUDE_CODE_SDK_READS_SESSION_STATE,
                    nodeOptions: process.env.NODE_OPTIONS ?? null,
                    marker: process.env.FAKE_MARKER ?? null,
                },
                request,
                cwd: process.cwd(),
                models: [{ value: 'sonnet', displayName: 'Sonnet' }],
                commands: [{ name: 'compact' }],
                account: { email: 'someone@example.com', subscriptionType: 'pro' },
            });
            break;
        case 'get_context_usage':
            ok({ totalTokens: 42, maxTokens: 1000 });
            break;
        case 'interrupt':
            ok({});
            reply('interrupted');
            break;
        default:
            write({ type: 'control_response', response: { subtype: 'error', request_id: id, error: `Unsupported control request subtype: ${request.subtype}` } });
    }
}

let pending = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
    pending += chunk;
    let newline;
    while ((newline = pending.indexOf('\n')) >= 0) {
        const line = pending.slice(0, newline).trim();
        pending = pending.slice(newline + 1);
        if (line) onMessage(JSON.parse(line));
    }
});
process.stdin.on('end', () => {
    write({ type: 'system', subtype: 'stdin_closed' });
    setTimeout(() => process.exit(0), 10);
});
