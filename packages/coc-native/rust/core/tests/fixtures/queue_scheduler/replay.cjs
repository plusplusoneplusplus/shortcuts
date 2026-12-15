// Plays one scenarios.json entry against a TaskQueueManager class and returns
// its trace: after every step the call's result, the events it emitted, and
// the queue, running set and history. Used by generate-golden.cjs (with the
// pre-port manager) and by forge's task-queue-scheduler-parity test (with the
// manager that delegates to the Rust scheduler); both must produce the same
// trace.
//
// The clock and Math.random are replaced while a scenario runs, so pause
// marker ids (`${Date.now()}-${random}`) and timestamps are reproducible.
'use strict';

const START = 1_750_000_000_000;

function makeRandom() {
    let seed = 0x5eed;
    return () => {
        seed = (seed * 1103515245 + 12345) & 0x7fffffff;
        return seed / 0x80000000;
    };
}

function isMarker(item) {
    return !!item && item.kind === 'pause-marker';
}

function label(item) {
    if (isMarker(item)) return `marker:${item.id}`;
    let text = item.id;
    if (item.frozen) text += '*';
    if (item.admitted) text += '+';
    const pred = item.config && item.config.processPredecessorId;
    if (pred !== undefined) text += `<${pred}`;
    return text;
}

function serialize(value) {
    if (value === undefined) return '$undefined';
    if (value === null || typeof value !== 'object') {
        return typeof value === 'number' && !Number.isFinite(value) ? `$${value}` : value;
    }
    if (value instanceof Error) return { $error: value.message };
    if (value instanceof Map) return { $map: [...value].map(([k, v]) => [k, serialize(v)]) };
    if (Array.isArray(value)) return value.map(serialize);
    if (isMarker(value) || (typeof value.id === 'string' && typeof value.status === 'string')) return `$item:${label(value)}`;
    const out = {};
    for (const key of Object.keys(value)) {
        if (value[key] !== undefined) out[key] = serialize(value[key]);
    }
    return out;
}

function taskInput(spec) {
    return {
        type: 'custom',
        priority: 'normal',
        payload: {},
        ...spec,
    };
}

function managerOptions(spec = {}) {
    const { exclusiveTypes, repoIdFromPayload, ...rest } = spec;
    const options = { ...rest };
    if (exclusiveTypes) options.isExclusive = task => exclusiveTypes.includes(task.type);
    if (repoIdFromPayload) options.getTaskRepoId = task => task.payload && task.payload.repoId;
    return options;
}

/**
 * @param TaskQueueManager the class under test
 * @param scenario one scenarios.json entry
 * @param instrument optional `(manager) => void`, called before the first step
 * @param observe optional `(manager) => value`, recorded as each step's
 *   `state` with the clock at 0 (so read paths expire nothing)
 */
function runScenario(TaskQueueManager, scenario, instrument, observe) {
    const realNow = Date.now;
    const realRandom = Math.random;
    let clock = START;
    Date.now = () => clock;
    Math.random = makeRandom();
    try {
        const manager = new TaskQueueManager(managerOptions(scenario.options));
        let events = [];
        const realEmit = manager.emit;
        manager.emit = function (name, ...args) {
            if (name === 'change') {
                const event = args[0];
                events.push(['change', event.type, event.taskId ?? null]);
            } else {
                const first = args[0];
                events.push([name, first && typeof first === 'object' ? first.id ?? null : first ?? null]);
            }
            return realEmit.call(this, name, ...args);
        };
        if (instrument) instrument(manager);
        const steps = [];
        for (const step of scenario.steps) {
            const [op, ...rawArgs] = step;
            events = [];
            let result;
            if (op === 'advance') {
                clock += rawArgs[0];
                result = clock;
            } else {
                const args = rawArgs.map(arg => {
                    if (arg && typeof arg === 'object' && typeof arg.$task === 'string') return manager.getTask(arg.$task);
                    if (arg && typeof arg === 'object' && arg.$now !== undefined) return clock + arg.$now;
                    return arg;
                });
                if (op === 'enqueue') args[0] = taskInput(args[0]);
                if (op === 'restoreQueueItems') args[0] = args[0].map(item => (item.kind ? item : taskInput(item)));
                try {
                    result = serialize(manager[op](...args));
                } catch (error) {
                    result = { $throws: error.message };
                }
            }
            const entry = {
                step,
                result,
                events,
                queue: manager.getQueueItems === undefined ? null : rawQueue(manager).map(label),
                running: manager.getRunning().map(label),
                history: manager.getHistory().map(t => `${t.id}:${t.status}`),
            };
            if (observe) entry.state = atClockZero(() => serialize(observe(manager)));
            steps.push(entry);
        }
        return steps;
    } finally {
        Date.now = realNow;
        Math.random = realRandom;
    }
}

// getQueueItems() sweeps expiries, which would emit events of its own; the
// trace reads the order without side effects.
function rawQueue(manager) {
    return atClockZero(() => manager.getQueueItems());
}

function atClockZero(read) {
    const realNow = Date.now;
    // A sweep at time 0 expires nothing.
    Date.now = () => 0;
    try {
        return read();
    } finally {
        Date.now = realNow;
    }
}

module.exports = { runScenario, isMarker, serialize, taskInput, managerOptions, START };
