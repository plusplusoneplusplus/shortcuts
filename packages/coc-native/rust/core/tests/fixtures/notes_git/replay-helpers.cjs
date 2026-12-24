// Shared by generate-golden.cjs and coc-native's notes-git boundary test:
// scenario setup steps, the snapshot of a scenario's repositories, and the
// normalization every record goes through. tests/notes_git.rs mirrors these.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

function dirOf(root, at) {
    if (at === 'notes') return path.join(root, 'data', 'repos', 'ws', 'notes');
    if (at === 'other') return path.join(root, 'other');
    if (at === 'root') return root;
    throw new Error(`unknown location ${at}`);
}

function sub(root, value) {
    return value.split('<root>').join(root);
}

/** A call argument: `<root>` and `<H{i}>` / `<h{i}>` (the i-th commit hash, full or 7 chars) filled in. */
function resolveArg(value, root, hashes) {
    return sub(root, value).replace(/<([Hh])(\d+)>/g, (_m, kind, i) => {
        const full = hashes[Number(i)];
        if (!full) throw new Error(`no commit hash ${i} yet`);
        return kind === 'H' ? full : full.slice(0, 7);
    });
}

function git(cwd, args) {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function runSetup(root, step) {
    const base = dirOf(root, step.at);
    if (step.do === 'write') {
        const file = path.join(base, ...step.path.split('/'));
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, step.content);
    } else if (step.do === 'remove') {
        fs.rmSync(path.join(base, ...step.path.split('/')), { recursive: true, force: true });
    } else if (step.do === 'git') {
        git(base, step.args.map(a => sub(root, a)));
    } else {
        throw new Error(`unknown step ${step.do}`);
    }
}

function gitOrNull(cwd, args) {
    try {
        return git(cwd, args).trim();
    } catch {
        return null;
    }
}

/** Files and directories under the notes folder (not `.git`), and git's view of it. */
function snapshot(root) {
    const notes = dirOf(root, 'notes');
    const exists = fs.existsSync(notes);
    const files = [];
    const walk = (dir, prefix) => {
        for (const name of fs.readdirSync(dir).sort()) {
            if (!prefix && name === '.git') continue;
            const abs = path.join(dir, name);
            const rel = prefix ? `${prefix}/${name}` : name;
            if (fs.statSync(abs).isDirectory()) {
                files.push([rel, null]);
                walk(abs, rel);
            } else {
                files.push([rel, fs.readFileSync(abs, 'utf8')]);
            }
        }
    };
    if (exists) walk(notes, '');
    const gitDir = exists && fs.existsSync(path.join(notes, '.git'));
    const origin = path.join(root, 'origin.git');
    return {
        snapshot: {
            exists,
            files,
            gitDir,
            hooksPath: gitDir ? gitOrNull(notes, ['config', '--get', 'core.hooksPath']) : null,
            remotes: gitDir ? gitOrNull(notes, ['remote', '-v']) : null,
            subjects: gitDir ? gitOrNull(notes, ['log', '--format=%s']) : null,
            origin: fs.existsSync(origin) ? gitOrNull(origin, ['log', '--format=%s', '--all']) : null,
        },
    };
}

const ISO_NOW = /\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g;

function isHex(c) {
    return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f');
}

/** Maximal runs of lowercase hex digits: [start, end) pairs. */
function hexRuns(s) {
    const runs = [];
    let i = 0;
    while (i < s.length) {
        if (!isHex(s[i])) { i++; continue; }
        let j = i;
        while (j < s.length && isHex(s[j])) j++;
        runs.push([i, j]);
        i = j;
    }
    return runs;
}

/** Strings in canonical order: arrays in order, object keys sorted. */
function eachString(value, fn) {
    if (typeof value === 'string') fn(value);
    else if (Array.isArray(value)) value.forEach(v => eachString(v, fn));
    else if (value && typeof value === 'object') Object.keys(value).sort().forEach(k => eachString(value[k], fn));
}

function mapStrings(value, fn, key) {
    if (typeof value === 'string') return fn(value);
    if (typeof value === 'number' && key === 'mtimeMs') return '<mtime>';
    if (Array.isArray(value)) return value.map(v => mapStrings(v, fn));
    if (value && typeof value === 'object') {
        const outObj = {};
        for (const k of Object.keys(value).sort()) {
            if (value[k] === undefined) continue;
            outObj[k] = mapStrings(value[k], fn, k);
        }
        return outObj;
    }
    return value;
}

/**
 * Normalize one record. `hashes` carries the commit hashes seen so far in
 * the scenario, in order of appearance (40-hex runs).
 */
function normalize(record, root, hashes) {
    const roots = [root, root.replace(/\\/g, '/')];
    if (record.err && typeof record.err.message === 'string') {
        // Windows paths in git's and Node's messages read with `/`.
        record = { err: { ...record.err, message: record.err.message.replace(/\\/g, '/') } };
    }
    let value = mapStrings(record, s => {
        let t = s;
        for (const r of roots) t = t.split(r).join('<root>');
        // Git's %aI writes UTC as `+00:00` or, in newer releases, `Z`.
        t = t.split('2026-01-02T03:04:05Z').join('2026-01-02T03:04:05+00:00');
        return t.replace(ISO_NOW, '<now>');
    });
    if (value.err && typeof value.err.message === 'string') {
        value.err.message = value.err.message.replace(/ failed: [\s\S]*$/, ' failed: <git>');
    }
    eachString(value, s => {
        for (const [a, b] of hexRuns(s)) {
            const h = s.slice(a, b);
            if (h.length === 40 && !hashes.includes(h)) hashes.push(h);
        }
    });
    value = mapStrings(value, s => {
        let outStr = '';
        let last = 0;
        for (const [a, b] of hexRuns(s)) {
            const h = s.slice(a, b);
            if (h.length < 7) continue;
            const i = hashes.findIndex(full => full.startsWith(h));
            if (i < 0) continue;
            outStr += s.slice(last, a) + (h.length === 40 ? `<H${i}>` : `<h${i}>`);
            last = b;
        }
        return outStr + s.slice(last);
    });
    return value;
}

module.exports = { dirOf, runSetup, snapshot, normalize, resolveArg };
