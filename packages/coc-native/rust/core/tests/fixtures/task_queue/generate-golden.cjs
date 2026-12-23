// Generates golden.json: what forge's TaskQueueManager does with every
// operation of the other queue fixtures' scenarios (`queue_*/scenarios.json`),
// for `core/tests/task_queue.rs` to replay on the core's `TaskQueue`:
//   node generate-golden.cjs [golden.json] [path/to/forge/dist/queue/task-queue-manager.js]
//
// A step holds the operation with its arguments as the manager got them, the
// clock, the result, the changes it announced (with the task as it was then)
// and, where they changed, the whole queue, running set and history.
'use strict';

const fs = require('fs');
const path = require('path');
const { START, taskInput, managerOptions } = require('../queue_scheduler/replay.cjs');
const { decode, encode } = require('../queue_edits/replay.cjs');

const [, , outFile = path.join(__dirname, 'golden.json'), managerPath = path.join(__dirname, '../../../../../../forge/dist/queue/task-queue-manager.js')] = process.argv;
const { TaskQueueManager } = require(path.resolve(managerPath));

// Steps of the scenarios' own test helpers, and changes made to a task or a
// gate behind the manager's back: an owned queue has no such references.
const SKIPPED = new Set([
    'failOnChange', 'mutateTask', 'swapBotControl', 'mutateGateCopy',
    'gateKeys', 'gateJson', 'gateEvents', 'recordRepoGateCompletionEntries', 'recordRepoGateSubmissionEntries',
]);
// The argument that is an index, which a typed caller always has as a number.
const INDEX_ARG = { moveToPosition: 1, insertPauseMarker: 0 };

const plain = value => (value instanceof Map ? [...value] : encode(value) ?? value);
const copy = value => (value === undefined ? null : JSON.parse(JSON.stringify(value, (_key, v) => plain(v))));

function play(scenario) {
    const realNow = Date.now;
    const realRandom = Math.random;
    let clock = START;
    let seed = 0x5eed;
    Date.now = () => clock;
    Math.random = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x80000000;
    // At time 0 a read ends no pause.
    const quietly = read => {
        const at = clock;
        clock = 0;
        try { return copy(read()); } finally { clock = at; }
    };
    try {
        const manager = new TaskQueueManager(managerOptions(scenario.options));
        let changes = [];
        manager.on('change', e => changes.push(copy([e.type, e.task ?? e.item ?? null])));
        const last = { queue: '[]', running: '[]', history: '[]' };
        const steps = [];
        for (const [op, ...raw] of scenario.steps) {
            if (SKIPPED.has(op)) continue;
            if (op === 'advance') { clock += raw[0]; continue; }
            const args = raw.map(decode).map(arg => {
                if (typeof arg?.$task === 'string') return manager.getTask(arg.$task);
                return arg?.$now === undefined ? arg : clock + arg.$now;
            });
            if (op in INDEX_ARG && typeof args[INDEX_ARG[op]] !== 'number') continue;
            if (op === 'enqueue') args[0] = taskInput(args[0]);
            if (op === 'restoreQueueItems') args[0] = args[0].map(item => (item.kind ? item : taskInput(item)));
            const step = { op, now: clock, args: copy(args) };
            changes = [];
            try {
                step.result = copy(manager[op](...args));
            } catch (error) {
                // The manager tripped over a stored task without a config.
                if (error instanceof TypeError) break;
                step.throws = error.message;
            }
            step.changes = changes;
            const now = {
                queue: quietly(() => manager.getQueueItems()),
                running: quietly(() => manager.getRunning()),
                history: quietly(() => manager.getHistory()),
            };
            for (const [part, value] of Object.entries(now)) {
                const json = JSON.stringify(value);
                if (json !== last[part]) step[part] = value;
                last[part] = json;
            }
            steps.push(step);
        }
        return { name: scenario.name, options: scenario.options ?? {}, steps };
    } finally {
        Date.now = realNow;
        Math.random = realRandom;
    }
}

const fixtures = path.join(__dirname, '..');
const scenarios = fs.readdirSync(fixtures).sort()
    .filter(folder => folder.startsWith('queue_'))
    .map(folder => path.join(fixtures, folder, 'scenarios.json'))
    .filter(file => fs.existsSync(file))
    .flatMap(file => JSON.parse(fs.readFileSync(file, 'utf8')));
const golden = scenarios.map(play);
// One step a line, so a changed step is a changed line.
const text = golden.map(({ steps, ...head }) =>
    `${JSON.stringify(head).slice(0, -1)},"steps":[\n${steps.map(s => JSON.stringify(s)).join(',\n')}\n]}`);
fs.writeFileSync(outFile, `[\n${text.join(',\n')}\n]\n`);
console.log(`wrote ${outFile}: ${golden.length} scenarios, ${golden.reduce((n, s) => n + s.steps.length, 0)} steps`);
