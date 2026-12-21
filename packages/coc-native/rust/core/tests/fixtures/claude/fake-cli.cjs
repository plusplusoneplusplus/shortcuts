// A scripted stand-in for `claude --output-format stream-json --verbose
// --input-format stream-json`: newline-delimited JSON on stdio, shaped like
// Claude Code's control protocol.
//
// Control requests it answers (by `request.subtype`):
//   initialize   -> success { argv, hooks } (argv = its own args)
//   echo         -> success with the request minus `subtype`
//   fail         -> error "nope"
//   fail_bare    -> error with no text
//   ask          -> sends the client a `can_use_tool` control_request
//                   (request_id "cli-1"), then answers `ask` with the
//                   client's reply ({ response } or { error })
//   legacy       -> success with `request_id` beside `response` (older CLIs)
//   exit         -> writes `bye` to stderr and exits with code 3
// A `user` message gets back an `assistant` echo, then a `result`.
// A split line (one byte at a time) and a junk line come before
// `initialize`'s answer. EOF on stdin exits with code 0.
'use strict';

const write = message => process.stdout.write(`${JSON.stringify(message)}\n`);
const success = (request_id, response) =>
    write({ type: 'control_response', response: { subtype: 'success', request_id, ...(response === undefined ? {} : { response }) } });
const failure = (request_id, error) =>
    write({ type: 'control_response', response: { subtype: 'error', request_id, ...(error === undefined ? {} : { error }) } });

const waiting = new Map();

function onMessage(message) {
    if (message.type === 'control_response') {
        const reply = waiting.get(message.response.request_id);
        if (reply) {
            waiting.delete(message.response.request_id);
            reply(message.response);
        }
        return;
    }
    if (message.type === 'user') {
        write({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: `echo: ${message.message.content}` }] } });
        write({ type: 'result', subtype: 'success', result: 'héllo' });
        return;
    }
    if (message.type !== 'control_request') return;
    const { request_id: id, request } = message;
    const { subtype, ...rest } = request;
    switch (subtype) {
        case 'initialize':
            process.stdout.write('not json\n');
            process.stdout.write('{"no":"type"}\n');
            splitWrite({ type: 'control_response', response: { subtype: 'success', request_id: id, response: { argv: process.argv.slice(2), hooks: rest.hooks ?? null } } });
            break;
        case 'echo':
            success(id, rest);
            break;
        case 'fail':
            failure(id, 'nope');
            break;
        case 'fail_bare':
            failure(id);
            break;
        case 'ask':
            waiting.set('cli-1', reply => success(id, reply.subtype === 'error' ? { error: reply.error } : reply.response));
            write({ type: 'control_request', request_id: 'cli-1', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'ls' } } });
            break;
        case 'legacy':
            write({ type: 'control_response', request_id: id, response: { subtype: 'success', response: { old: true } } });
            break;
        case 'exit':
            process.stderr.write('bye\n');
            process.exit(3);
            break;
        default:
            failure(id, `Unsupported control request subtype: ${subtype}`);
    }
}

function splitWrite(message) {
    const line = Buffer.from(`${JSON.stringify(message)}\n`, 'utf8');
    let i = 0;
    const tick = () => {
        if (i < line.length) {
            process.stdout.write(line.subarray(i, i + 1));
            i += 1;
            setTimeout(tick, 1);
        }
    };
    tick();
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
process.stdin.on('end', () => process.exit(0));
