// The Node process of one `run_tool_script` script. Its first input line
// starts the script's worker; after that each line goes to the worker, and
// each message of the worker comes back as a line. The worker keeps a busy
// script from blocking the lines and holds its memory limit.
'use strict';
const { Worker } = require('worker_threads');

let worker;
const say = message => process.stdout.write(JSON.stringify(message) + '\n');

function start({ source, workerData, maxOldGenerationSizeMb }) {
    worker = new Worker(source, { eval: true, workerData, resourceLimits: { maxOldGenerationSizeMb } });
    worker.on('message', message => {
        try {
            say(message);
        } catch (error) {
            // Only a call's arguments can hold what JSON has no form for.
            worker.postMessage({ type: 'result', id: message.id, ok: false, error: {
                code: 'TOOL_ERROR', message: 'Arguments for ' + message.name + ' must be plain data: ' + error.message,
            } });
        }
    });
    worker.on('error', error => say({ type: 'done', ok: false, error: { name: error.name || 'Error', message: error.message } }));
    worker.on('exit', code => say({ type: 'exit', code }));
}

// Not `readline`, which also splits at U+2028 and U+2029.
let rest = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
    const lines = (rest + chunk).split('\n');
    rest = lines.pop();
    for (const line of lines) {
        const message = JSON.parse(line);
        if (worker) worker.postMessage(message);
        else start(message);
    }
});
process.stdin.on('end', () => process.exit());
