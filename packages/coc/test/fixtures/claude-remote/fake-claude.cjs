#!/usr/bin/env node
// A scripted Claude Code CLI (stream-json) for the Claude turn parity test:
// the same turns run with the CLI in Node and in coc-server. Each user
// message plays the scenario its text names:
//   stream   streamed deltas, the finished message, a result with usage
//   tool     a Bash tool call, the PostToolUse hooks, its result, a reply
//   fail     an error result
//   hit the limit  an error result: the plan is used up
//   crash    exit 2 with stderr
//   hold     a Bash tool call that never ends
//   wait     nothing until a second message (a steer) or an interrupt
//   ask      can_use_tool for a Bash call (a dangerous one with `danger`);
//            the reply is the decision
//   deaf     exit 0 without taking the prompt
//   background  a reply with a background task still running; with `slow`
//            in the text it comes after a second
//   child    start a process that ignores SIGTERM, name its pid, then wait
//   last     a reply, then exit 0
//   /compact  the PostCompact hooks, a manual boundary and the result; with
//            `nothing` in the text only the result, as for a short chat, and
//            with `fail` exit 2
//   other    `echo: <text>`; the loops CoC runs get loop-replies.cjs's answers
// With FAKE_CLAUDE_LAST_LINE set, only the last line of the text counts, and
// sessions have the id they were started with. FAKE_CLAUDE_LOG names a file
// that gets the arguments, CoC's environment markers and every message
// received, as JSON lines.
// Every message is stamped with the prompt's uuid; frames carry the session
// id. get_context_usage and interrupt are answered; EOF exits 0.
'use strict';

const path = require('path');

const { loopReply, withoutGoal } = require(path.resolve(__dirname, '../../../../coc-native/rust/core/tests/fixtures/loop-replies.cjs'));

const lastLine = !!process.env.FAKE_CLAUDE_LAST_LINE;
const argument = name => process.argv[process.argv.indexOf(name) + 1];
const log = value => {
    if (process.env.FAKE_CLAUDE_LOG) {require('fs').appendFileSync(process.env.FAKE_CLAUDE_LOG, `${JSON.stringify({ pid: process.pid, ...value })}\n`);}
};
log({ method: 'start', params: process.argv.slice(2), entrypoint: process.env.CLAUDE_CODE_ENTRYPOINT, sdk: process.env.CLAUDE_AGENT_SDK_VERSION });
const given = ['--resume', '--session-id'].find(name => process.argv.includes(name));
// The process that names a chat runs beside the chat's own and must not have its id.
const OTHER = process.argv.includes('--no-session-persistence') ? 'sess-fake-side' : 'sess-fake-1';
const SESSION = lastLine && given ? argument(given) : OTHER;
const write = message => process.stdout.write(`${JSON.stringify({ ...message, session_id: SESSION })}\n`);
const waiting = new Map();
let next = 0;
let hooks = {};
let initDone = false;
let waitingTurn = false;

function ask(request) {
    const id = `cli-${next++}`;
    return new Promise(resolve => {
        waiting.set(id, resolve);
        process.stdout.write(`${JSON.stringify({ type: 'control_request', request_id: id, request })}\n`);
    });
}

const state = value => write({ type: 'system', subtype: 'session_state_changed', state: value });
const assistant = (content, id) => write({ type: 'assistant', parent_tool_use_id: null, message: { id, role: 'assistant', content } });
const result = (text, extra = {}) => write({
    type: 'result', subtype: 'success', is_error: false, result: text,
    usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 2 }, num_turns: 1, ...extra,
});

function reply(text) {
    assistant([{ type: 'text', text }], `msg-${next++}`);
    result(text);
    state('idle');
}

function textOf(content) {
    if (typeof content === 'string') content = [{ type: 'text', text: content }];
    const texts = (content || []).filter(block => block.type === 'text').map(block => block.text);
    const text = texts[texts.length - 1] || '';
    return loopReply(text) ?? (lastLine ? withoutGoal(text.trim().split('\n').at(-1)) : text);
}

async function onUser(message) {
    const text = textOf(message.message.content);
    if (text.includes('deaf')) process.exit(0);
    if (message.uuid) write({ type: 'system', subtype: 'status', status: null, user_message_uuid: message.uuid });
    if (!initDone) {
        initDone = true;
        write({ type: 'system', subtype: 'init', tools: ['Bash', 'Read', 'mcp__coc_llm_tools__ask_user'], mcp_servers: [{ name: 'coc_llm_tools', status: 'connected' }], model: 'claude-test' });
    }
    if (waitingTurn) {
        waitingTurn = false;
        reply(`steered: ${text}`);
        return;
    }
    state('running');
    if (text.startsWith('/compact')) {
        if (text.includes('fail')) process.exit(2);
        if (!text.includes('nothing')) {
            for (const id of (hooks.PostCompact || []).flatMap(m => m.hookCallbackIds)) {
                await ask({ subtype: 'hook_callback', callback_id: id, input: { hook_event_name: 'PostCompact', compact_summary: 'They said hello.' } });
            }
            write({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'manual', pre_tokens: 500, post_tokens: 42 } });
            write({ type: 'user', parent_tool_use_id: null, message: { role: 'user', content: 'This session is being continued: they said hello.' } });
        }
        result('');
        state('idle');
    } else if (text.includes('stream')) {
        write({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start', message: { id: 'm-1' } } });
        for (const piece of ['Hel', 'lo ', 'there']) {
            write({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: piece } } });
        }
        assistant([{ type: 'text', text: 'Hello there' }], 'm-1');
        result('Hello there');
        state('idle');
    } else if (text.includes('tool')) {
        assistant([{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'ls' } }], 'm-2');
        for (const id of (hooks.PostToolUse || []).flatMap(m => m.hookCallbackIds)) {
            await ask({ subtype: 'hook_callback', callback_id: id, input: { hook_event_name: 'PostToolUse', tool_name: 'Bash' }, tool_use_id: 'toolu_1' });
        }
        write({ type: 'user', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'file.txt' }] } });
        reply('listed');
    } else if (text.includes('hold')) {
        assistant([{ type: 'tool_use', id: 'toolu_3', name: 'Bash', input: { command: 'sleep 9' } }], 'm-5');
        waitingTurn = true;
    } else if (text.includes('fail')) {
        write({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['quota hit'] });
        state('idle');
    } else if (text.includes('hit the limit')) {
        write({ type: 'result', subtype: 'success', is_error: true, result: "You've hit your usage limit." });
        state('idle');
    } else if (text.includes('crash')) {
        process.stderr.write('boom\n');
        process.exit(2);
    } else if (text.includes('ask')) {
        const answer = await ask({ subtype: 'can_use_tool', tool_name: 'Bash', input: { command: text.includes('danger') ? 'rm -rf /' : 'rm x' }, tool_use_id: 'toolu_2' });
        reply(JSON.stringify(answer.response ?? answer.error));
    } else if (text.includes('background')) {
        if (text.includes('slow')) {await new Promise(resolve => setTimeout(resolve, 1000));}
        write({ type: 'system', subtype: 'task_started', task_id: 'b-1', task_type: 'local_bash', description: 'sleep' });
        assistant([{ type: 'text', text: 'started' }], 'm-3');
        result('started');
    } else if (text.includes('child')) {
        const child = require('child_process').spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); console.log("up"); setInterval(() => {}, 1000)'], { stdio: ['ignore', 'pipe', 'ignore'] });
        log({ child: child.pid });
        child.stdout.once('data', () => assistant([{ type: 'text', text: String(child.pid) }], 'm-4'));
        waitingTurn = true;
    } else if (text.includes('last')) {
        reply('last words');
        setTimeout(() => process.exit(0), 50);
    } else if (text.includes('wait')) {
        waitingTurn = true;
    } else {
        reply(`echo: ${text}`);
    }
}

function onMessage(message) {
    log({ method: message.request?.subtype ?? message.type, params: message });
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
    const ok = response => process.stdout.write(`${JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: id, response } })}\n`);
    switch (request.subtype) {
        case 'initialize':
            hooks = request.hooks || {};
            ok({ models: [{ value: 'sonnet', displayName: 'Sonnet', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high'] }], commands: [{ name: 'compact' }], account: { subscriptionType: 'pro' } });
            break;
        case 'get_context_usage':
            ok({ totalTokens: 42, maxTokens: 1000, rawMaxTokens: 1000 });
            break;
        case 'interrupt':
            ok({});
            if (waitingTurn) {
                waitingTurn = false;
                reply('interrupted');
            }
            break;
        default:
            process.stdout.write(`${JSON.stringify({ type: 'control_response', response: { subtype: 'error', request_id: id, error: `Unsupported control request subtype: ${request.subtype}` } })}\n`);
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
process.stdin.on('end', () => setTimeout(() => process.exit(0), 10));
