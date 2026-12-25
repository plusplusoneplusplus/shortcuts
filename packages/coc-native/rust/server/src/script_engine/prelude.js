// What core's `tool_script/worker.js` needs of Node, for QuickJS: the modules
// `vm` and `worker_threads`. This is the host's realm; `script` is the global
// object of the script's own realm. `say` writes a line of output and `start`
// is the first line of input. Gives back what the loop in Rust calls.
(function (say, script, start) {
    'use strict';
    const { source, workerData } = JSON.parse(start);
    const toString = Object.prototype.toString;
    const getTime = Date.prototype.getTime;

    // A message is copied before it becomes JSON, as Node copies one to another
    // thread: no function, and no `toJSON` of the script, takes part.
    function copy(value, seen) {
        if (typeof value === 'function') throw new Error(value + ' could not be cloned.');
        if (typeof value === 'symbol') throw new Error(String(value) + ' could not be cloned.');
        if (typeof value !== 'object' || value === null) return value;
        if (seen.has(value)) return seen.get(value);
        if (toString.call(value) === '[object Promise]') throw new Error('#<Promise> could not be cloned.');
        try { return new Date(getTime.call(value)); } catch (_) { /* not a date */ }
        const copied = Array.isArray(value) ? new Array(value.length) : Object.create(null);
        seen.set(value, copied);
        for (const key of Object.keys(value)) copied[key] = copy(value[key], seen);
        return copied;
    }

    const post = message => say(JSON.stringify(copy(message, new Map())));
    const fail = error => post({ type: 'done', ok: false, error: {
        name: String(error?.name || 'Error'), message: String(error?.message ?? error),
    } });

    let hear;
    const evaluate = script.eval;
    const modules = {
        vm: {
            // The realm's code comes from `runInContext` only.
            createContext() {
                const refuse = evaluate(`(function () {
                    throw new EvalError('Code generation from strings disallowed for this context');
                })`);
                script.eval = refuse;
                for (const kind of ['function', 'async function', 'function*', 'async function*']) {
                    const { prototype } = evaluate(`(${kind} () {})`).constructor;
                    const constructor = evaluate(`(function (refuse) {
                        return function Function() { refuse(); };
                    })`)(refuse);
                    constructor.prototype = prototype;
                    Object.defineProperty(prototype, 'constructor', { value: constructor });
                    if (kind === 'function') script.Function = constructor;
                }
                return script;
            },
            runInContext: code => evaluate(code),
        },
        worker_threads: {
            workerData,
            parentPort: { postMessage: post, on(_event, listener) { hear = listener; } },
        },
    };
    // Rejected promises nobody handles, which end a Node worker too.
    const unhandled = new Map();
    return {
        begin() { new Function('require', source)(name => modules[name]); },
        hear: line => hear(JSON.parse(line)),
        rejected(promise, reason, handled) {
            if (handled) unhandled.delete(promise);
            else unhandled.set(promise, reason);
        },
        settle() {
            for (const reason of unhandled.values()) fail(reason);
            unhandled.clear();
        },
    };
})
