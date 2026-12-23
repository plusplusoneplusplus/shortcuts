#!/usr/bin/env node
/**
 * Records whole notes syncs of the TypeScript `SyncEngine` that
 * `coc_native_core::notes_sync::run` replaced, against real git repositories.
 *
 *   NODE_PATH=<repo>/node_modules node generate-golden.cjs golden.json <old server dist> [random scenarios]
 *
 * A scenario is a list of steps. Each `sync` step records the log, the AI
 * prompts, the status, the notes folder, the remote's tree, history and tags,
 * and both markers. Commit ids, times, folders and git's own error texts are
 * replaced, because they differ between runs and git versions.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const [out, serverDir, randomCount = '30'] = process.argv.slice(2);
const { SyncEngine } = require(path.join(path.resolve(serverDir), 'sync', 'sync-engine.js'));

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-run-golden-'));
fs.writeFileSync(path.join(home, 'gitconfig'), [
    '[user]', 'name = Sync Test', 'email = sync-test@example.test',
    '[init]', 'defaultBranch = main', '[core]', 'autocrlf = false',
    '[commit]', 'gpgsign = false', '[gc]', 'auto = 0', '',
].join('\n'));
Object.assign(process.env, {
    GIT_CONFIG_GLOBAL: path.join(home, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
});

const git = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'ignore'] });
const show = bytes => {
    const text = bytes.toString('utf8');
    return Buffer.from(text, 'utf8').equals(bytes) && !text.includes('\0') ? text : `base64:${bytes.toString('base64')}`;
};
const bytesOf = text => text.startsWith('base64:') ? Buffer.from(text.slice(7), 'base64') : Buffer.from(text, 'utf8');

function readFolder(dir, prefix = '', into = {}) {
    if (!fs.existsSync(dir)) return null;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (e.isDirectory()) readFolder(path.join(dir, e.name), `${prefix}${e.name}/`, into);
        else into[prefix + e.name] = show(fs.readFileSync(path.join(dir, e.name)));
    }
    return into;
}

function write(dir, files) {
    for (const [name, text] of Object.entries(files)) {
        const target = path.join(dir, ...name.split('/'));
        if (text === null) { fs.rmSync(target, { recursive: true, force: true }); continue; }
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, bytesOf(text));
    }
}

const AI = {
    merge: prompt => ({ success: true, response: `# merged ${/^File: (.*)$/m.exec(prompt)[1]}\n` }),
    fence: () => ({ success: true, response: '```md\n# fenced\n```' }),
    markers: () => ({ success: true, response: '<<<<<<< still here' }),
    blank: () => ({ success: true, response: '  \n' }),
    refuse: () => ({ success: false, error: 'quota used up' }),
    silent: () => ({ success: false }),
    throw: () => { throw new Error('offline'); },
};

async function run(steps, root) {
    const at = (...parts) => path.join(root, ...parts);
    const remote = at('remote.git');
    const other = at('other');
    const notes = at('data', 'repos', 'my_work', 'notes');
    const mirror = at('data', 'sync', 'my-work');
    const lock = at('data', 'sync', 'my-work.lock');
    git(root, 'init', '--bare', '-q', remote);

    let mode = null;
    let url = remote;
    let logs = [];
    let prompts = [];
    let engine;
    const normal = text => text
        .split(root).join('<root>').split(os.hostname()).join('<host>')
        .replace(/(git [^\n]*? failed:)[\s\S]*$/, '$1')
        .replace(/\d{4}-\d\d-\d\dT\d\d[:-]\d\d[:-]\d\d[.-]\d{3}Z/g, '<time>')
        .replace(/\b[0-9a-f]{40}\b/g, '<sha>').replace(/(Reconcile pushed )[0-9a-f]{8}/, '$1<sha>');
    const start = () => {
        engine = new SyncEngine({
            dataDir: at('data'), workspaceId: 'my_work',
            logger: Object.fromEntries(['info', 'warn', 'error'].map(l => [l, m => logs.push(`${l}: ${normal(m)}`)])),
            aiInvoker: mode === null ? undefined : async prompt => {
                const s = engine.getStatus();
                prompts.push({
                    text: normal(prompt.slice(prompt.indexOf('File: '))),
                    inProgress: s.inProgress, reconcileInProgress: s.reconcileInProgress,
                });
                return AI[mode](prompt);
            },
        });
    };
    start();

    const results = [];
    for (const step of steps) {
        if (step.local) write(notes, step.local);
        if (step.remote) {
            fs.rmSync(other, { recursive: true, force: true });
            git(root, 'clone', '-q', remote, other);
            write(other, step.remote);
            git(other, 'add', '-A');
            git(other, 'commit', '-q', '--allow-empty', '-m', 'from another device');
            // The hook refuses this device only.
            const hooks = path.join(remote, 'hooks');
            fs.renameSync(hooks, `${hooks}.off`);
            git(other, 'push', '-q', 'origin', 'HEAD');
            fs.renameSync(`${hooks}.off`, hooks);
        }
        if ('ai' in step) { const { pushPending, lastPushError } = engine.getStatus(); mode = step.ai; start(); Object.assign(engine.status, { pushPending, lastPushError }); }
        if (step.mirror) write(mirror, step.mirror);
        if (step.unrelated) {
            fs.rmSync(mirror, { recursive: true, force: true });
            fs.mkdirSync(mirror, { recursive: true });
            git(mirror, 'init', '-q'); git(mirror, 'remote', 'add', 'origin', remote);
            write(mirror, step.unrelated);
            git(mirror, 'add', '-A'); git(mirror, 'commit', '-q', '-m', 'unrelated');
        }
        if (step.baseline) {
            fs.writeFileSync(path.join(mirror, '.git', 'coc-reconciled.json'), '{"version":1,"mergedCommit":"x","reconciledAt":"y"}');
        }
        if ('reject' in step) {
            const hook = path.join(remote, 'hooks', 'pre-receive');
            if (step.reject === null) fs.rmSync(hook, { force: true });
            else fs.writeFileSync(hook, `#!/bin/sh\nwhile read -r old new ref; do case "$ref" in ${step.reject}) exit 1;; esac; done\n`, { mode: 0o755 });
        }
        if ('url' in step) url = step.url === null ? remote : at(step.url);
        if (step.move) fs.symlinkSync(remote, at(step.move), 'junction');
        if ('lock' in step) {
            if (step.lock === null) fs.rmSync(lock, { force: true });
            else { fs.mkdirSync(path.dirname(lock), { recursive: true }); fs.writeFileSync(lock, step.lock === 'self' ? String(process.pid) : step.lock); }
        }
        if (!step.sync) continue;

        logs = []; prompts = [];
        const status = await engine.triggerSync(url);
        const marker = name => {
            const file = path.join(mirror, '.git', name);
            return fs.existsSync(file) ? normal(fs.readFileSync(file, 'utf8')) : null;
        };
        const hasHead = git(remote, 'for-each-ref', 'refs/heads').length > 0;
        const tree = hasHead ? {} : null;
        if (hasHead) for (const f of git(remote, 'ls-tree', '-r', '--name-only', '-z', 'HEAD').toString().split('\0').filter(Boolean)) {
            tree[f] = show(git(remote, 'show', `HEAD:${f}`));
        }
        const head = hasHead ? git(remote, 'rev-parse', 'HEAD').toString().trim() : null;
        results.push({
            logs, prompts,
            status: JSON.parse(JSON.stringify(status), (_, v) => typeof v === 'string' ? normal(v) : v),
            landed: status.reconcileReport ? status.reconcileReport.mergedCommit === head : null,
            local: readFolder(notes),
            remote: tree,
            history: hasHead ? git(remote, 'log', '--format=%P%x00%B%x01', 'HEAD').toString().split('\x01').map(s => s.trim()).filter(Boolean)
                .map(s => { const [parents, body] = s.includes('\0') ? s.split('\0') : ['', s]; return `${parents.split(' ').filter(Boolean).length} ${normal(body.trim())}`; }) : [],
            tags: git(remote, 'tag', '-l').toString().split('\n').filter(Boolean).map(normal),
            baseline: marker('coc-reconciled.json'), resolution: marker('coc-last-resolution.json'),
            locked: fs.existsSync(lock),
        });
    }
    return results;
}

const PNG = 'base64:iVBORwD/AAE=';
const PNG2 = 'base64:iVBORwD/AAI=';
const sync = { sync: true };
const scenarios = {
    'first push to an empty remote': [{ local: { 'a.md': '# A\n', 'sub/b.md': '# B\n', 'é t.md': 'x\n' } }, sync, sync,
        { local: { 'a.md': '# A2\n' } }, sync, { local: { 'sub/b.md': null } }, sync],
    'nothing anywhere': [sync, sync],
    'empty device pulls': [{ remote: { 'a.md': '# A\n', 'day one/é.md': 'hi\n' } }, sync, sync, { local: { 'a.md': null } }, sync],
    'first merge without AI': [{ remote: { 'b.md': '# B remote\n', 'd.md': 'D\n', 'same.md': 's\n', 'img.png': PNG } },
        { local: { 'a.md': 'A\n', 'b.md': '# B local\n', 'same.md': 's\n', 'img.png': PNG2, '.lock': 'x', 'sub/.git/x': 'y' } }, sync, sync,
        { local: { 'a.md': null, 'b.md': 'B3\n' } }, sync],
    'first merge already agrees': [{ remote: { 'a.md': 'A\n' } }, { local: { 'a.md': 'A\n' } }, sync, { remote: { 'a.md': null, 'c.md': 'C\n' } }, sync],
    'first merge push rejected': [{ remote: { 'd.md': 'D\n' } }, { local: { 'a.md': 'A\n' } }, { reject: '*' }, sync, { reject: null }, sync],
    'first merge branch rejected': [{ remote: { 'd.md': 'D\n' } }, { local: { 'a.md': 'A\n' } }, { reject: 'refs/heads/*' }, sync, { reject: null }, sync],
    'unrelated mirror without baseline': [{ remote: { 'd.md': 'D\n' } }, { local: { 'a.md': 'A\n' } }, { unrelated: { 'a.md': 'A\n' } }, sync, sync],
    'unrelated mirror with baseline': [{ remote: { 'd.md': 'D\n', 'a.md': 'R\n' } }, { local: { 'a.md': 'A\n' } }, { ai: 'merge' },
        { unrelated: { 'a.md': 'A\n' } }, { baseline: true }, sync, sync],
    'remote unreachable': [{ local: { 'a.md': 'A\n' } }, { url: 'missing.git' }, sync, { url: null }, sync, { url: 'missing.git' }, { local: { 'a.md': 'A2\n' } }, sync, sync, { url: null }, sync],
    'remote moved': [{ local: { 'a.md': 'A\n' } }, sync, { move: 'moved.git' }, { url: 'moved.git' }, { local: { 'b.md': 'B\n' } }, sync],
    'push rejected then lands': [{ local: { 'a.md': 'A\n' } }, { reject: '*' }, sync, sync, { reject: null }, sync, sync],
    'stray mirror folder': [{ remote: { 'r.md': 'R\n' } }, { mirror: { 'leftover.md': 'x' } }, sync],
    'mirror history lost': [{ local: { 'a.md': 'A\n' } }, sync, { mirror: { '.git': null } }, sync, { local: { 'a.md': null } }, sync],
    'mirror refs broken': [{ local: { 'a.md': 'A\n' } }, sync, { mirror: { '.git/refs/heads/broken': 'abababababababababababababababababababab\n' } }, sync],
    'lock held then stale': [{ local: { 'a.md': 'A\n' } }, { lock: 'self' }, sync, { lock: '2147483646' }, sync, { lock: 'junk' }, sync, { lock: null }, sync],
    'edited here, deleted there': [{ local: { 'a.md': 'A\n', 'k.md': 'K\n' } }, sync, { remote: { 'a.md': null } }, { local: { 'a.md': 'A2\n' } }, sync, sync],
    'deleted here, edited there': [{ local: { 'a.md': 'A\n', 'k.md': 'K\n' } }, sync, { remote: { 'a.md': 'A2\n' } }, { local: { 'a.md': null } }, sync, sync],
    'binary conflict': [{ local: { 'i.png': PNG } }, sync, { remote: { 'i.png': PNG2 } }, { local: { 'i.png': 'base64:iVBORwD/AAM=' } }, sync, sync],
};
for (const mode of [null, ...Object.keys(AI)]) {
    scenarios[`two conflicts, AI ${mode}`] = [{ ai: mode }, { local: { 'a.md': 'one\ntwo\n', 'sub/b.md': 'x\n' } }, sync,
        { remote: { 'a.md': 'one\nREMOTE\n', 'sub/b.md': 'y\n', 'n.md': 'new\n' } }, { local: { 'a.md': 'one\nLOCAL\n', 'sub/b.md': 'z\n' } }, sync, sync];
    scenarios[`first merge, AI ${mode}`] = [{ ai: mode }, { remote: { 'a.md': 'R\n', 'b.md': 'R2\n' } }, { local: { 'a.md': 'L\n', 'b.md': 'L2\n\n\n' } }, sync, sync];
}

let seed = 20261222;
const rand = n => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return (seed >>> 8) % n; };
const pick = list => list[rand(list.length)];
const NAMES = ['a.md', 'b.md', 'sub/c.md', 'sub/deep/d.md', 'i.png'];
for (let i = 0; i < Number(randomCount); i++) {
    const edit = side => {
        const files = {};
        for (let k = 0; k <= rand(3); k++) {
            const name = pick(NAMES);
            files[name] = rand(5) === 0 ? null : name.endsWith('.png') ? `base64:${Buffer.from([0, 255, rand(256), rand(4)]).toString('base64')}`
                : Array.from({ length: 1 + rand(4) }, () => pick(['# title', 'todo', `${side} ${rand(9)}`, '', 'done'])).join('\n') + pick(['', '\n', '\n\n']);
        }
        return { [side]: files };
    };
    const steps = [{ ai: pick([null, 'merge', 'refuse']) }];
    for (let k = 0; k < 3; k++) {
        if (rand(3)) steps.push(edit('local'));
        if (rand(3)) steps.push(edit('remote'));
        if (rand(6) === 0) steps.push({ reject: '*' });
        else if (rand(3) === 0) steps.push({ reject: null });
        steps.push(sync);
    }
    scenarios[`random ${i}`] = steps;
}

(async () => {
    const cases = [];
    let n = 0;
    for (const [name, steps] of Object.entries(scenarios)) {
        const root = path.join(home, `s${n++}`);
        fs.mkdirSync(root);
        cases.push({ name, steps, syncs: await run(steps, root) });
    }
    fs.writeFileSync(out, `${JSON.stringify(cases, null, 1)}\n`);
    fs.rmSync(home, { recursive: true, force: true });
    console.log(`${cases.length} scenarios, ${cases.reduce((a, c) => a + c.syncs.length, 0)} syncs`);
})().catch(err => { console.error(err); process.exit(1); });
