#!/usr/bin/env node
// A scripted ACP agent for the wire-layer goldens: `node fake-agent.cjs
// <scenarios.json> <name>` plays that scenario's `agent` steps and appends
// every line it reads from stdin to $ACP_FAKE_LOG (one JSON string per line).
//
// Steps: {out: text} | {outHex: hex} (raw bytes, e.g. a split UTF-8 sequence)
//   | {outFill: [prefix, char, n, suffix]} | {err: text} | {errRepeat: [text, n]} | {sleep: ms}
//   | {await: n} (until n lines have been read) | {exit: code}
//   | {signal: name} (kill itself) | {hang: true}.
// With no exit step it exits 0 when stdin closes.
'use strict';
const fs = require('fs');

const [scenariosPath, name] = process.argv.slice(2);
const steps = JSON.parse(fs.readFileSync(scenariosPath, 'utf8'))[name].agent;
const log = process.env.ACP_FAKE_LOG;

let received = 0;
let waiter = null;
let buffer = '';
let stdinClosed = false;
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (log) fs.appendFileSync(log, JSON.stringify(line) + '\n');
        received++;
    }
    if (waiter) waiter();
});
process.stdin.on('end', () => { stdinClosed = true; if (waiter) waiter(); });

const write = (stream, data) => new Promise(resolve => stream.write(data, () => resolve()));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const until = predicate => new Promise(resolve => {
    const check = () => { if (predicate()) { waiter = null; resolve(); } };
    waiter = check;
    check();
});

(async () => {
    for (const step of steps) {
        if ('out' in step) await write(process.stdout, step.out);
        else if ('outHex' in step) await write(process.stdout, Buffer.from(step.outHex, 'hex'));
        else if ('outFill' in step) await write(process.stdout, step.outFill[0] + step.outFill[1].repeat(step.outFill[2]) + step.outFill[3]);
        else if ('err' in step) await write(process.stderr, step.err);
        else if ('errRepeat' in step) await write(process.stderr, step.errRepeat[0].repeat(step.errRepeat[1]));
        else if ('sleep' in step) await sleep(step.sleep);
        else if ('await' in step) await until(() => received >= step.await || stdinClosed);
        else if ('exit' in step) process.exit(step.exit);
        else if ('signal' in step) process.kill(process.pid, step.signal);
        else if ('hang' in step) { setInterval(() => {}, 60_000); return; }
    }
    await until(() => stdinClosed);
    process.exit(0);
})();
