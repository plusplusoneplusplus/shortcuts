// Runs one recorded script against a relay class and logs, per step, what each
// window received and how each waiting call ended. The generator runs it on the
// old TypeScript, coc's `live-relays-golden.test.ts` on today's classes, and
// `tests/live_relays.rs` reads the same scripts in Rust.
'use strict';

const show = error => (error instanceof Error ? error.message : String(error));

async function drive(Relay, script) {
    const relay = new Relay();
    const browser = script.relay === 'browser';
    const policy = { enabled: true, takeover: true, cursor: false, approval: true, ...script.policy };
    const windows = new Map();
    const signals = new Map();
    const ids = new Map();
    const turns = new Map();
    const saved = new Set();
    const log = [];
    let step;
    let asking;
    let settled = [];
    const turnName = id => {
        if (/^t\d$/.test(id)) return id;
        if (!turns.has(id)) turns.set(id, `turn-${turns.size}`);
        return turns.get(id);
    };
    const received = data => {
        const message = JSON.parse(data);
        const request = message.request;
        if (request) {
            ids.set(asking, request.id);
            request.id = `call-${asking}`;
            if (request.turnId) request.turnId = turnName(request.turnId);
        }
        if (message.id) message.id = `call-${[...ids].find(([, id]) => id === message.id)[0]}`;
        if (message.turnId) message.turnId = turnName(message.turnId);
        return message;
    };
    const windowOf = name => {
        if (!windows.has(name)) {
            const window = { id: name.replace(/'$/, ''), broken: false, send(data) {
                if (window.broken) throw new Error('closed socket');
                step.sent.push([name, received(data)]);
            } };
            windows.set(name, window);
        }
        return windows.get(name);
    };
    if (browser) {
        relay.setEnabledGetter(() => policy.enabled);
        relay.setHumanTakeoverEnabledGetter(() => policy.takeover);
        relay.setCursorOverlayEnabledGetter(() => policy.cursor);
        relay.setNavigationApprovalEnabledGetter(() => policy.approval);
        relay.setNavigationApprovals({
            isAllowed: (...key) => saved.has(key[2]) || saved.has(key.join('|')),
            allowOnce: (...key) => { saved.add(key.join('|')); step.sent.push(['once', key]); },
            allowAlways: site => { saved.add(site); step.sent.push(['always', site]); },
        });
    }
    const track = (index, promise) => promise.then(
        value => settled.push([index, { value }]), error => settled.push([index, { error: show(error) }]));
    for (const [index, op] of script.steps.entries()) {
        step = { sent: [], ended: [] };
        settled = [];
        const window = op.window && windowOf(op.window);
        const signal = op.signal && (signals.get(op.signal) ?? signals.set(op.signal, new AbortController()).get(op.signal));
        const answer = op.call !== undefined && { ...op.reply, id: ids.get(op.call) ?? 'unknown' };
        switch (op.op) {
            case 'policy': Object.assign(policy, op.policy); break;
            case 'break': window.broken = op.broken; break;
            case 'abort': signal.abort(new Error('stopped')); break;
            case 'sync': relay.syncPolicies(); break;
            case 'finish': relay.finishProcess(op.workspace, op.process); break;
            case 'revision': step.sent.push(['revision', relay.getHumanTakeoverRevision(op.workspace, op.process) || 0]); break;
            case 'takeover': relay.takeoverState(window, op.state); break;
            case 'advertise':
                if (browser) relay.advertise(window, op.workspace, op.focused, op.background, op.supported);
                else relay.advertise(window, op.workspace, op.revision, op.focused);
                break;
            case 'clear': relay.clear(window, op.background); break;
            case 'disconnect': relay.disconnect(window); break;
            case 'waiting': relay.waiting(window, ids.get(op.call) ?? 'unknown', op.waiting); break;
            case 'check': relay.navigationCheck(window, op.message); break;
            case 'answer': relay.navigationAnswer(window, op.checkId, op.answer); break;
            case 'reply': browser ? relay.reply(window, answer) : relay.reply(window, answer, op.kind); break;
            case 'execute':
                asking = index;
                void track(index, relay.execute(op.workspace, op.process, op.command, op.tab, signal?.signal, op.turn, op.observed, op.input));
                break;
            case 'ask':
                asking = index;
                void track(index, op.query ? relay.searchChats(op.workspace, op.query, signal?.signal) : relay.listWorkspaces(op.workspace, signal?.signal));
                break;
            default: throw new Error(op.op);
        }
        await new Promise(resolve => setImmediate(resolve));
        step.ended = settled.sort((a, b) => a[0] - b[0]);
        log.push(step);
    }
    // Ends the time limits of calls still waiting.
    step = { sent: [], ended: [] };
    for (const window of windows.values()) relay.disconnect(window);
    return JSON.parse(JSON.stringify(log));
}

module.exports = { drive };
