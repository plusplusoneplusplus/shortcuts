// Runs golden scenarios against the pre-port TypeScript and records them; see
// generate-golden.cjs for the format. A scenario's data dir is `<DATA>`, or
// `dataDir` under it.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createStore, drive } = require('./drive.cjs');

os.hostname = () => 'test-host';

let clock = '2026-03-04T05:06:07.089Z';
const RealDate = Date;
global.Date = class extends RealDate {
    constructor(...args) {
        if (args.length === 0) super(clock);
        else super(...args);
    }
};

function snapshot(root) {
    const out = {};
    const walk = rel => {
        for (const name of fs.readdirSync(path.join(root, rel)).sort()) {
            const next = rel ? `${rel}/${name}` : name;
            const stat = fs.lstatSync(path.join(root, next));
            if (stat.isDirectory()) walk(next);
            else if (stat.isFile()) out[next] = fs.readFileSync(path.join(root, next), 'utf-8');
        }
    };
    walk('');
    return out;
}

async function record(api, scenario) {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'repo-groups-')));
    os.homedir = () => path.join(root, 'home');
    const dataDir = path.join(root, scenario.dataDir ?? '');
    const fill = value => JSON.parse(JSON.stringify(value).replaceAll('<DATA>', root));
    const mask = value => JSON.parse(JSON.stringify(value).replaceAll(root, '<DATA>'));
    for (const [name, text] of Object.entries(scenario.files)) {
        const target = path.join(root, name);
        fs.mkdirSync(name.endsWith('/') ? target : path.dirname(target), { recursive: true });
        if (!name.endsWith('/')) fs.writeFileSync(target, text);
    }
    for (const [name, target] of Object.entries(scenario.links ?? {})) fs.symlinkSync(path.join(root, target), path.join(root, name));
    const workspaces = scenario.workspaces;
    const store = createStore(fill(workspaces));
    const ops = [];
    let before = snapshot(root);
    for (const op of scenario.ops) {
        if (op.now) clock = op.now;
        const step = { op, now: clock };
        try {
            const result = await drive(api, dataDir, store, fill(op));
            if (result !== undefined) step.result = mask(result);
        } catch (error) {
            const { statusCode, code, details } = error;
            step.error = mask({ name: error.name, message: error.message, statusCode, code, details });
        }
        const after = snapshot(root);
        const changed = Object.fromEntries(Object.entries(after).filter(([k, v]) => before[k] !== v));
        if (Object.keys(changed).length > 0) step.changed = changed;
        before = after;
        ops.push(step);
    }
    fs.rmSync(root, { recursive: true, force: true });
    return { name: scenario.name, dataDir: scenario.dataDir, files: scenario.files, links: scenario.links, workspaces, ops };
}

module.exports = { record };
