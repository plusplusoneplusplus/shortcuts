// Engine-free native-browser protocol fixture. Never opens a UI or loads the addon.
const readline = require('node:readline');
const input = readline.createInterface({ input: process.stdin });
const send = value => process.stdout.write(JSON.stringify(value) + '\n');

send({ event: 'ready' });
input.on('line', line => {
    const { id, op, ...payload } = JSON.parse(line);
    if (op === 'quit') {
        input.close();
        process.exit(0);
    }
    if (op === 'wait') return;
    if (op === 'invalid-message') {
        process.stdout.write('invalid\n');
        return;
    }
    if (op === 'evaluate' && payload.expression === 'throw') {
        send({ id, ok: false, reason: 'evaluation-failed', message: 'Fixture evaluation failed.' });
        return;
    }
    const result = payload.large ? '🦀'.repeat(300_000) : payload;
    send({ id, ok: true, result });
});
