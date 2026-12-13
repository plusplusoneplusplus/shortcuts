// Generates golden.json from the TypeScript notes-sync planner this module
// replaced: `copyDirContents` (packages/coc/src/server/sync/sync-mirror.ts) and
// `planUnionMerge` / `localVariantPath` / `isDecodableText`
// (packages/coc/src/server/sync/sync-reconcile.ts) at commit f62c26c, before
// the Rust port. Run from anywhere inside the repository:
//   node generate-golden.cjs golden.json [commit]
// It reads both files with `git show <commit>:…`, transpiles them with the
// repo's esbuild, and runs the original code unmodified.
//
// `copyDirContents` interleaves its decisions with filesystem calls, so it runs
// against an in-memory filesystem whose name lookup can be case-insensitive
// (Windows, default macOS) and normalization-insensitive (macOS), and every
// mutating call it makes is logged. Each case records the two tree snapshots
// the new TypeScript hands the planner (readdir order + stat), the options,
// and that log. Cases on a plain case-sensitive volume are also replayed on the
// real disk, and the generator refuses to write a golden if the in-memory log
// differs from the real one.
//
// Rust's tests/sync_mirror.rs replays every case against the native planner.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const out = path.resolve(process.argv[2] || 'golden.json');
const COMMIT = process.argv[3] || 'f62c26c';
const repoRoot = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: __dirname, encoding: 'utf8' }).trim();
const esbuild = require(require.resolve('esbuild', { paths: [repoRoot] }));

function loadOriginal(file, requires) {
    const source = execFileSync('git', ['show', `${COMMIT}:packages/coc/src/server/sync/${file}`], { cwd: repoRoot, encoding: 'utf8' });
    const { code } = esbuild.transformSync(source, { loader: 'ts', format: 'cjs', target: 'node20' });
    const module = { exports: {} };
    new Function('require', 'module', 'exports', code)(id => (id in requires ? requires[id] : require(id)), module, module.exports);
    return module.exports;
}

// ── Name folding (the same definition the Rust planner uses) ────────────────

function fold(name, sem) {
    let s = name;
    if (sem.normalizeUnicode) s = s.normalize('NFC');
    if (sem.caseInsensitive) {
        s = [...s].map(c => {
            const u = c.toUpperCase();
            return [...u].length === 1 ? u : c;
        }).join('');
    }
    return s;
}

const EXACT = { caseInsensitive: false, normalizeUnicode: false };
const WINDOWS = { caseInsensitive: true, normalizeUnicode: false };
const MACOS = { caseInsensitive: true, normalizeUnicode: true };
const MACOS_CS = { caseInsensitive: false, normalizeUnicode: true };

// ── In-memory filesystem ────────────────────────────────────────────────────

const DIR_SIZE = 4096;
const NOW = 2_000_000_000_000;

function byteOrder(a, b) {
    return Buffer.compare(Buffer.from(a.name), Buffer.from(b.name));
}

function buildNode(spec) {
    if (spec.children) {
        return { name: spec.name, kind: 'dir', mtimeMs: spec.mtime, children: spec.children.map(buildNode) };
    }
    return { name: spec.name, kind: 'file', mtimeMs: spec.mtime, content: Buffer.from(spec.content) };
}

function errno(code, p) {
    const e = new Error(`${code}: ${p}`);
    e.code = code;
    return e;
}

class MemFs {
    constructor(src, dest) {
        // Each side is its own volume, with its own name semantics.
        this.volumes = {
            src: { sem: src.sem, root: src.tree === null ? null : { name: 'src', kind: 'dir', mtimeMs: 1, children: src.tree.map(buildNode) } },
            dest: { sem: dest.sem, root: dest.tree === null ? null : { name: 'dest', kind: 'dir', mtimeMs: 1, children: dest.tree.map(buildNode) } },
        };
        this.log = [];
        this.clock = NOW;
        const self = this;
        this.promises = {
            mkdir: async (p, opts) => self.mkdir(p, opts),
            readdir: async (p, opts) => self.readdir(p, opts),
            access: async p => { if (!self.lookup(p)) throw errno('ENOENT', p); },
            stat: async p => self.stat(p),
            rm: async (p, opts) => self.rm(p, opts),
            unlink: async p => self.unlink(p),
            copyFile: async (s, d) => self.copyFile(s, d),
            utimes: async (p, atime, mtime) => self.utimes(p, mtime),
            readFile: async p => self.readFile(p),
        };
    }

    split(p) {
        const parts = p.split('/').filter(Boolean);
        return { volume: this.volumes[parts[0]], rest: parts.slice(1) };
    }

    child(volume, dir, name) {
        const key = fold(name, volume.sem);
        return dir.children.find(c => fold(c.name, volume.sem) === key) || null;
    }

    lookup(p) {
        const { volume, rest } = this.split(p);
        let node = volume.root;
        for (const name of rest) {
            if (!node || node.kind !== 'dir') return null;
            node = this.child(volume, node, name);
        }
        return node;
    }

    parentOf(p) {
        const { volume, rest } = this.split(p);
        const parent = this.lookup(path.posix.dirname(p));
        return { volume, parent, name: rest[rest.length - 1] };
    }

    mkdir(p, opts) {
        if (!opts || !opts.recursive) throw new Error('only recursive mkdir is modelled');
        this.log.push(`mkdir ${rel(p)}`);
        const { volume, rest } = this.split(p);
        if (!volume.root) volume.root = { name: p.split('/')[1], kind: 'dir', mtimeMs: this.clock, children: [] };
        let node = volume.root;
        for (const name of rest) {
            if (node.kind !== 'dir') throw errno('ENOTDIR', p);
            let next = this.child(volume, node, name);
            if (!next) {
                next = { name, kind: 'dir', mtimeMs: this.clock, children: [] };
                node.children.push(next);
            }
            node = next;
        }
        if (node.kind !== 'dir') throw errno('EEXIST', p);
    }

    readdir(p) {
        const node = this.lookup(p);
        if (!node) throw errno('ENOENT', p);
        if (node.kind !== 'dir') throw errno('ENOTDIR', p);
        return [...node.children].sort(byteOrder).map(c => ({ name: c.name, isDirectory: () => c.kind === 'dir' }));
    }

    stat(p) {
        const node = this.lookup(p);
        if (!node) throw errno('ENOENT', p);
        const size = node.kind === 'dir' ? DIR_SIZE : node.content.length;
        return { size, mtimeMs: node.mtimeMs, mtime: new Date(node.mtimeMs), atime: new Date(node.mtimeMs) };
    }

    detach(p) {
        const { volume, parent, name } = this.parentOf(p);
        const node = this.child(volume, parent, name);
        parent.children.splice(parent.children.indexOf(node), 1);
        return node;
    }

    rm(p) {
        this.log.push(`rm ${rel(p)}`);
        if (this.lookup(p)) this.detach(p);
    }

    unlink(p) {
        this.log.push(`unlink ${rel(p)}`);
        const node = this.lookup(p);
        if (!node) throw errno('ENOENT', p);
        if (node.kind === 'dir') throw errno('EISDIR', p);
        this.detach(p);
    }

    copyFile(s, d) {
        this.log.push(`copy ${rel(s)} -> ${rel(d)}`);
        const from = this.lookup(s);
        if (!from) throw errno('ENOENT', s);
        if (from.kind === 'dir') throw errno('EISDIR', s);
        const existing = this.lookup(d);
        this.clock += 1;
        if (existing) {
            if (existing.kind === 'dir') throw errno('EISDIR', d);
            // A case/normalization-insensitive volume keeps the existing name.
            existing.content = Buffer.from(from.content);
            existing.mtimeMs = this.clock;
            return;
        }
        const { parent, name } = this.parentOf(d);
        if (!parent || parent.kind !== 'dir') throw errno('ENOENT', d);
        parent.children.push({ name, kind: 'file', mtimeMs: this.clock, content: Buffer.from(from.content) });
    }

    utimes(p, mtime) {
        this.log.push(`utimes ${rel(p)}`);
        const node = this.lookup(p);
        if (!node) throw errno('ENOENT', p);
        node.mtimeMs = mtime.getTime();
    }

    readFile(p) {
        const node = this.lookup(p);
        if (!node) throw errno('ENOENT', p);
        if (node.kind === 'dir') throw errno('EISDIR', p);
        return Buffer.from(node.content);
    }

    // The snapshot the new TypeScript hands the planner: readdir order, the
    // Dirent's directory bit, `fs.stat` size/mtime, children for directories.
    snapshot(p, ignore) {
        let entries;
        try { entries = this.readdir(p); } catch { return null; }
        return entries.map(e => {
            const childPath = `${p}/${e.name}`;
            // Ignored names are listed (a case-insensitive volume can match a
            // dest name against them) but never stat'ed or descended into.
            if (ignore.includes(e.name)) return { name: e.name, isDir: e.isDirectory(), size: null, mtimeMs: null };
            const node = this.lookup(childPath);
            const stat = this.stat(childPath);
            const entry = { name: e.name, isDir: e.isDirectory(), size: stat.size, mtimeMs: stat.mtimeMs };
            if (entry.isDir) entry.children = this.snapshot(childPath, ignore);
            else entry.content = node.content.toString('base64');
            return entry;
        });
    }
}

function rel(p) {
    return p.replace(/^\/+/, '');
}

function forgeShim(fsLike) {
    return {
        safeExistsAsync: async p => {
            try { await fsLike.promises.access(p); return true; } catch { return false; }
        },
        safeReadDirAsync: async (p, withFileTypes) => {
            try { return { success: true, data: await fsLike.promises.readdir(p, { withFileTypes }) }; }
            catch (error) { return { success: false, error }; }
        },
    };
}

// ── Real-disk replay (case-sensitive volumes only) ──────────────────────────

function writeTree(dir, specs) {
    fs.mkdirSync(dir, { recursive: true });
    for (const spec of specs) {
        const p = path.join(dir, spec.name);
        if (spec.children) {
            writeTree(p, spec.children);
        } else {
            fs.writeFileSync(p, spec.content);
            fs.utimesSync(p, spec.mtime / 1000, spec.mtime / 1000);
        }
    }
    // Directory mtimes last: writing a child freshens its parent.
    for (const spec of specs) {
        if (spec.children) fs.utimesSync(path.join(dir, spec.name), spec.mtime / 1000, spec.mtime / 1000);
    }
}

async function replayOnDisk(c) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-golden-'));
    try {
        if (c.src !== null) writeTree(path.join(root, 'src'), c.src);
        if (c.dest !== null) writeTree(path.join(root, 'dest'), c.dest);
        const log = [];
        const relTo = p => path.relative(root, p).split(path.sep).join('/');
        const wrap = (name, fmt) => async (...args) => {
            log.push(fmt(...args));
            return fs.promises[name](...args);
        };
        const loggingFs = {
            ...fs,
            promises: {
                ...fs.promises,
                mkdir: wrap('mkdir', p => `mkdir ${relTo(p)}`),
                rm: wrap('rm', p => `rm ${relTo(p)}`),
                unlink: wrap('unlink', p => `unlink ${relTo(p)}`),
                copyFile: wrap('copyFile', (s, d) => `copy ${relTo(s)} -> ${relTo(d)}`),
                utimes: wrap('utimes', p => `utimes ${relTo(p)}`),
            },
        };
        const mirror = loadOriginal('sync-mirror.ts', { fs: loggingFs, path, '@plusplusoneplusplus/forge': forgeShim(loggingFs) });
        const copied = await mirror.copyDirContents(path.join(root, 'src'), path.join(root, 'dest'), copyOptions(c));
        return { log, copied };
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
}

// ── Mirror cases ────────────────────────────────────────────────────────────

const T0 = 1_700_000_000_000;
const CUTOFF = 1_800_000_000_000;
const f = (name, content, mtime = T0) => ({ name, content, mtime });
const d = (name, children, mtime = T0) => ({ name, children, mtime });

function copyOptions(c) {
    const options = {};
    if (c.ignore) options.ignore = new Set(c.ignore);
    if (c.mirrorDeletes !== undefined) options.mirrorDeletes = c.mirrorDeletes;
    if (c.preserveNewerThanMs !== undefined) options.preserveNewerThanMs = c.preserveNewerThanMs;
    return options;
}

const IGNORE = ['.git', '.lock'];
const NFC = 'café.md';
const NFD = 'café.md';

const mirrorCases = [
    { name: 'identical trees skip by size and mtime', src: [f('a.md', 'A'), d('sub', [f('b.md', 'B')])], dest: [f('a.md', 'A'), d('sub', [f('b.md', 'B')])] },
    { name: 'new file and new nested dir', src: [f('a.md', 'A'), d('n', [d('m', [f('deep.md', 'D')])])], dest: [] },
    { name: 'size change copies', src: [f('a.md', 'AAA')], dest: [f('a.md', 'A')] },
    { name: 'same size, new mtime, same bytes realigns mtime', src: [f('a.md', 'A', T0 + 5000)], dest: [f('a.md', 'A')] },
    { name: 'same size, new mtime, new bytes copies', src: [f('a.md', 'B', T0 + 5000)], dest: [f('a.md', 'A')] },
    { name: 'sub-millisecond mtime difference is the fast path', src: [f('a.md', 'B', T0 + 0.2)], dest: [f('a.md', 'A', T0 + 0.9)] },
    { name: 'mtime across a millisecond boundary compares', src: [f('a.md', 'A', T0 + 0.9)], dest: [f('a.md', 'A', T0 + 1.1)] },
    { name: 'dest-only file and dir are deleted', src: [f('keep.md', 'K')], dest: [f('keep.md', 'K'), f('gone.md', 'G'), d('gone', [d('deeper', [f('x.md', 'X')])])] },
    { name: 'nested deletes inside a shared dir', src: [d('a', [d('b', [f('keep.md', 'K')])])], dest: [d('a', [f('stale.md', 'S'), d('b', [f('keep.md', 'K'), f('stale2.md', 'S'), d('c', [f('x.md', 'X')])])])] },
    { name: 'mirrorDeletes off keeps dest-only at every depth', mirrorDeletes: false, src: [d('sub', [f('n.md', 'N')]), f('keep.md', 'K')], dest: [f('absent.md', 'X'), d('sub', [f('nested.md', 'Y')]), d('only', [f('z.md', 'Z')])] },
    { name: 'cutoff preserves fresh entries and deletes stale ones', preserveNewerThanMs: CUTOFF, src: [f('keep.md', 'K'), d('shared', [f('k.md', 'K')])], dest: [f('fresh.md', 'F', CUTOFF), f('old.md', 'O', CUTOFF - 60_000), d('freshdir', [f('x.md', 'X')], CUTOFF + 10), d('staledir', [f('newfile.md', 'N', CUTOFF + 10)], CUTOFF - 1), d('shared', [f('k.md', 'K'), f('fresh2.md', 'F', CUTOFF + 1), f('old2.md', 'O', CUTOFF - 1)])] },
    { name: 'cutoff with mirrorDeletes off deletes nothing', mirrorDeletes: false, preserveNewerThanMs: CUTOFF, src: [f('a.md', 'A')], dest: [f('old.md', 'O')] },
    { name: 'ignored names survive and are not copied', ignore: IGNORE, src: [f('note.md', 'N'), d('.git', [f('HEAD', 'junk')]), f('.lock', '1'), d('sub', [d('.git', [f('x', 'x')])])], dest: [d('.git', [f('HEAD', 'ref')]), f('.lock', '123'), d('sub', [f('.lock', '9')])] },
    { name: 'ignored source name still matches a folded dest name', ignore: IGNORE, srcSem: WINDOWS, destSem: WINDOWS, src: [f('note.md', 'N'), d('.git', [f('HEAD', 'h')]), f('.lock', '1')], dest: [d('.GIT', [f('HEAD', 'ref')]), f('.LOCK', '2'), f('other', 'o')] },
    { name: 'ignore is exact even on a case-insensitive volume', ignore: IGNORE, srcSem: WINDOWS, destSem: WINDOWS, src: [f('note.md', 'N')], dest: [d('.GIT', [f('HEAD', 'ref')]), f('.Lock', '1'), d('.git', [f('HEAD', 'r')])] },
    { name: 'no ignore set copies dotfiles', src: [f('.lock', '1'), d('.git', [f('HEAD', 'h')])], dest: [f('.lock', '2')] },
    { name: 'file rename', src: [f('b.md', 'A')], dest: [f('a.md', 'A')] },
    { name: 'dir rename', src: [d('new', [f('x.md', 'X'), d('y', [f('z.md', 'Z')])])], dest: [d('old', [f('x.md', 'X'), d('y', [f('z.md', 'Z')])])] },
    { name: 'case-only rename on a case-sensitive volume', src: [f('note.md', 'N')], dest: [f('Note.md', 'N')] },
    { name: 'case-only rename on Windows keeps the existing name', srcSem: WINDOWS, destSem: WINDOWS, src: [f('note.md', 'N')], dest: [f('Note.md', 'N')] },
    { name: 'case-only rename on Windows with an edit', srcSem: WINDOWS, destSem: WINDOWS, src: [f('note.md', 'N2', T0 + 1)], dest: [f('Note.md', 'N')] },
    { name: 'case-only rename on macOS with same size edit', srcSem: MACOS, destSem: MACOS, src: [f('NOTE.md', 'X', T0 + 9)], dest: [f('note.md', 'N')] },
    { name: 'case-only dir rename on Windows recurses into the existing dir', srcSem: WINDOWS, destSem: WINDOWS, src: [d('projects', [f('a.md', 'A'), f('b.md', 'B')])], dest: [d('Projects', [f('a.md', 'A'), f('stale.md', 'S'), d('Old', [f('o.md', 'O')])])] },
    { name: 'case-only dir rename on a case-sensitive volume', src: [d('projects', [f('a.md', 'A')])], dest: [d('Projects', [f('a.md', 'A')])] },
    { name: 'NFC source over NFD dest on a case-sensitive volume', src: [f(NFC, 'C')], dest: [f(NFD, 'C')] },
    { name: 'NFC source over NFD dest on macOS', srcSem: MACOS, destSem: MACOS, src: [f(NFC, 'C')], dest: [f(NFD, 'C')] },
    { name: 'NFD source over NFC dest on case-sensitive APFS', srcSem: MACOS_CS, destSem: MACOS_CS, src: [f(NFD, 'C2', T0 + 1)], dest: [f(NFC, 'C')] },
    { name: 'NFC vs NFD is distinct on Windows', srcSem: WINDOWS, destSem: WINDOWS, src: [f(NFC, 'C')], dest: [f(NFD, 'C')] },
    { name: 'case and normalization together on macOS', srcSem: MACOS, destSem: MACOS, src: [d('CafÉ', [f('x.md', 'X')])], dest: [d('café', [f('X.MD', 'X'), f('y.md', 'Y')])] },
    { name: 'case-sensitive source folding into a Windows dest', srcSem: EXACT, destSem: WINDOWS, src: [f('A.md', 'first'), f('a.md', 'second!')], dest: [] },
    { name: 'case-sensitive source over an existing Windows dest', srcSem: EXACT, destSem: WINDOWS, src: [f('A.md', 'one', T0 + 3), f('a.md', 'two', T0 + 3)], dest: [f('a.md', 'old')] },
    { name: 'case-sensitive source dirs folding into a Windows dest', srcSem: EXACT, destSem: WINDOWS, src: [d('D', [f('x.md', 'X')]), d('d', [f('y.md', 'Y')])], dest: [d('d', [f('z.md', 'Z')])] },
    { name: 'Windows source against a case-sensitive dest', srcSem: WINDOWS, destSem: EXACT, src: [f('note.md', 'N')], dest: [f('Note.md', 'N'), f('note.md', 'M')] },
    { name: 'Windows source keeps a dest-only case variant', srcSem: WINDOWS, destSem: EXACT, src: [f('note.md', 'N')], dest: [f('NOTE.md', 'N')] },
    { name: 'source missing deletes every dest entry', src: null, dest: [f('a.md', 'A'), d('b', [f('c.md', 'C')])] },
    { name: 'source missing with cutoff', src: null, preserveNewerThanMs: CUTOFF, dest: [f('a.md', 'A'), f('fresh.md', 'F', CUTOFF + 5)] },
    { name: 'source missing without mirror deletes', src: null, mirrorDeletes: false, dest: [f('a.md', 'A')] },
    { name: 'dest missing', src: [f('a.md', 'A'), d('b', [f('c.md', 'C')])], dest: null },
    { name: 'both missing', src: null, dest: null },
    { name: 'both empty', src: [], dest: [] },
    { name: 'empty source dirs are created', src: [d('empty', []), d('e2', [d('e3', [])])], dest: [] },
    { name: 'unicode and odd names', src: [f('\u{1F600}.md', 'E'), f('～.md', 'W'), f('a b.md', 'S'), f('back\\slash.md', 'B'), f('日本.md', 'J'), f('Z.md', 'Z'), f('z.md', 'z')], dest: [f('\u{1F601}.md', 'X'), f('a  b.md', 'Y')] },
    { name: 'Turkish dotted I and sharp s on Windows', srcSem: WINDOWS, destSem: WINDOWS, src: [f('i̇.md', 'A'), f('straße.md', 'B'), f('ı.md', 'C')], dest: [f('İ.md', 'X'), f('STRASSE.md', 'Y'), f('I.md', 'Z')] },
    { name: 'Greek sigma forms on macOS', srcSem: MACOS, destSem: MACOS, src: [f('σ.md', 'A'), f('ςx.md', 'B')], dest: [f('Σ.md', 'A'), f('ΣX.md', 'B')] },
    { name: 'empty and non-empty files', src: [f('empty.md', ''), f('e2.md', '', T0 + 7)], dest: [f('empty.md', ''), f('e2.md', '')] },
];

// Seeded pseudo-random tree pairs, for coverage beyond the hand-written cases.
function rng(seed) {
    let s = seed >>> 0;
    return () => {
        s = (s * 1664525 + 1013904223) >>> 0;
        return s / 2 ** 32;
    };
}

const NAMES = ['a.md', 'b.md', 'A.md', 'notes', 'Notes', NFC, NFD, 'x', 'X', '.git', '.lock', 'todo.md', '\u{1F4DD}.md', 'deep'];
const CONTENTS = ['', 'a', 'b', 'ab', 'hello', 'HELLO'];
const MTIMES = [T0, T0 + 1, T0 + 0.5, CUTOFF - 1, CUTOFF, CUTOFF + 1];
const SEMS = [EXACT, WINDOWS, MACOS, MACOS_CS];

function randomTree(r, depth, dirNames) {
    const count = Math.floor(r() * (depth === 0 ? 7 : 4));
    const out = [];
    const taken = new Set();
    for (let i = 0; i < count; i++) {
        const name = NAMES[Math.floor(r() * NAMES.length)];
        if (taken.has(name)) continue;
        taken.add(name);
        const mtime = MTIMES[Math.floor(r() * MTIMES.length)];
        // A name is always a dir or always a file within one seed, so the two
        // sides never put a file where the other has a directory (the original
        // throws there, and a plan cannot model a throw).
        if (dirNames.has(name) && depth < 3) out.push(d(name, randomTree(r, depth + 1, dirNames), mtime));
        else if (!dirNames.has(name)) out.push(f(name, CONTENTS[Math.floor(r() * CONTENTS.length)], mtime));
    }
    return out;
}

for (let seed = 1; seed <= 60; seed++) {
    const r = rng(seed);
    // Decided per folded name, so a case or normalization variant is never a
    // file where its twin is a directory.
    const dirKeys = new Set(NAMES.map(n => fold(n, MACOS)).filter(() => r() < 0.4));
    const dirNames = new Set(NAMES.filter(n => dirKeys.has(fold(n, MACOS))));
    const sem = SEMS[Math.floor(r() * SEMS.length)];
    const c = {
        name: `random seed ${seed}`,
        srcSem: sem,
        destSem: sem,
        src: randomTree(r, 0, dirNames),
        dest: randomTree(r, 0, dirNames),
    };
    if (r() < 0.5) c.ignore = IGNORE;
    if (r() < 0.2) c.mirrorDeletes = false;
    if (r() < 0.4) c.preserveNewerThanMs = CUTOFF;
    mirrorCases.push(c);
}

function sameFoldedKindConflict(a, b, sem) {
    // A file on one side where the other has a directory, at any depth.
    if (!a || !b) return false;
    for (const x of a) {
        for (const y of b) {
            if (fold(x.name, sem) !== fold(y.name, sem)) continue;
            if (!!x.children !== !!y.children) return true;
            if (x.children && sameFoldedKindConflict(x.children, y.children, sem)) return true;
        }
    }
    return false;
}

async function runMirrorCase(c) {
    const srcSem = c.srcSem || EXACT;
    const destSem = c.destSem || EXACT;
    if (sameFoldedKindConflict(c.src, c.dest, destSem) || sameFoldedKindConflict(c.src, c.dest, srcSem)) return null;
    const memfs = new MemFs({ sem: srcSem, tree: c.src }, { sem: destSem, tree: c.dest });
    const ignore = c.ignore || [];
    const input = {
        src: memfs.snapshot('/src', ignore),
        dest: memfs.snapshot('/dest', ignore),
    };
    const mirror = loadOriginal('sync-mirror.ts', { fs: memfs, path: path.posix, '@plusplusoneplusplus/forge': forgeShim(memfs) });
    let copied;
    try {
        copied = await mirror.copyDirContents('/src', '/dest', copyOptions(c));
    } catch (error) {
        throw new Error(`case "${c.name}" threw in the original: ${error.message}`);
    }
    const result = {
        name: c.name,
        srcNames: srcSem,
        destNames: destSem,
        ignore,
        mirrorDeletes: c.mirrorDeletes === undefined ? true : c.mirrorDeletes,
        preserveNewerThanMs: c.preserveNewerThanMs === undefined ? null : c.preserveNewerThanMs,
        src: input.src,
        dest: input.dest,
        log: memfs.log,
        copied,
    };
    if (srcSem === EXACT && destSem === EXACT) {
        const disk = await replayOnDisk(c);
        if (JSON.stringify(disk.log) !== JSON.stringify(result.log) || disk.copied !== copied) {
            throw new Error(`case "${c.name}": in-memory log differs from the real disk\nmemfs: ${JSON.stringify(result.log)}\ndisk:  ${JSON.stringify(disk.log)}`);
        }
        result.diskVerified = true;
    }
    return result;
}

// ── Union-merge cases ───────────────────────────────────────────────────────

const b = s => Buffer.from(s);
const BIN = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]);
const BIN2 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x02]);
const BAD_UTF8 = Buffer.from([0x61, 0xff, 0x62]);
const SURROGATE_UTF8 = Buffer.from([0xed, 0xa0, 0x80]);
const OVERLONG = Buffer.from([0xc0, 0xaf]);
const BOM = Buffer.from([0xef, 0xbb, 0xbf, 0x61]);

const unionCases = [
    { name: 'empty', local: {}, remote: {} },
    { name: 'disjoint', local: { 'a.md': b('A') }, remote: { 'b.md': b('B') } },
    { name: 'identical', local: { 'a.md': b('A'), 'd/x.md': b('X') }, remote: { 'a.md': b('A'), 'd/x.md': b('X') } },
    { name: 'text differs', local: { 'a.md': b('local\n') }, remote: { 'a.md': b('remote\n') } },
    { name: 'binary differs', local: { 'img.png': BIN }, remote: { 'img.png': BIN2 } },
    { name: 'one side binary', local: { 'a.md': b('text') }, remote: { 'a.md': BIN } },
    { name: 'invalid utf8', local: { 'a.txt': BAD_UTF8 }, remote: { 'a.txt': b('ok') } },
    { name: 'encoded surrogate', local: { 'a.txt': SURROGATE_UTF8 }, remote: { 'a.txt': b('ok') } },
    { name: 'overlong', local: { 'a.txt': OVERLONG }, remote: { 'a.txt': b('ok') } },
    { name: 'bom is text', local: { 'a.txt': BOM }, remote: { 'a.txt': b('b') } },
    { name: 'empty vs text', local: { 'a.md': b('') }, remote: { 'a.md': b('x') } },
    { name: 'variant name taken on either side', local: { 'img.png': BIN, 'img.local.png': b('real') }, remote: { 'img.png': BIN2, 'img.local-2.png': b('real') } },
    { name: 'two collisions share a stem', local: { 'a.bin': BIN, 'a': BIN, 'a.local': b('x') }, remote: { 'a.bin': BIN2, 'a': BIN2 } },
    { name: 'variant handed out earlier is taken later', local: { 'x.png': BIN, 'x.local.png': BIN }, remote: { 'x.png': BIN2, 'x.local.png': BIN2 } },
    { name: 'extension edge cases', local: Object.fromEntries(['.bashrc', 'a.', 'dir.v2/file', 'noext', 'a..b', '...', '..', 'dir/.hidden', 'x.tar.gz', 'dir.d/x.y'].map(p => [p, BIN])), remote: Object.fromEntries(['.bashrc', 'a.', 'dir.v2/file', 'noext', 'a..b', '...', '..', 'dir/.hidden', 'x.tar.gz', 'dir.d/x.y'].map(p => [p, BIN2])) },
    { name: 'utf16 sort order', local: { '\u{1F600}.md': b('a'), '～.md': b('b'), 'B.md': b('c'), 'a.md': b('d'), 'é.md': b('e'), 'é.md': b('f') }, remote: { '�.md': b('g'), 'a.md': b('d'), '\u{10000}.md': b('h') } },
    { name: 'mixed', local: { 'n/1.md': b('same'), 'n/2.md': b('L'), 'n/3.png': BIN, 'only-local.md': b('l') }, remote: { 'n/1.md': b('same'), 'n/2.md': b('R'), 'n/3.png': BIN2, 'only-remote.md': b('r') } },
];

const variantCases = [
    ['a.md', []], ['a', []], ['.bashrc', []], ['a.', []], ['..', []], ['...', []], ['a..b', []],
    ['dir.v2/file', []], ['dir/.hidden', []], ['x.tar.gz', []], ['café.\u{1F600}', []],
    ['a.md', ['a.local.md']], ['a.md', ['a.local.md', 'a.local-2.md', 'a.local-3.md']], ['a.md', ['a.local-2.md']],
];

const decodableCases = [b(''), b('plain'), BIN, BAD_UTF8, SURROGATE_UTF8, OVERLONG, BOM, b('\u{1F600}'), Buffer.from([0xf4, 0x90, 0x80, 0x80]), Buffer.from([0xe2, 0x82])];

async function main() {
    const reconcile = loadOriginal('sync-reconcile.ts', {});
    const golden = { commit: COMMIT, mirror: [], unionMerge: [], localVariantPath: [], isDecodableText: [] };
    let skipped = 0;
    for (const c of mirrorCases) {
        const result = await runMirrorCase(c);
        if (result) golden.mirror.push(result);
        else skipped++;
    }
    for (const c of unionCases) {
        const toMap = o => new Map(Object.entries(o));
        const plan = reconcile.planUnionMerge(toMap(c.local), toMap(c.remote));
        const enc = o => Object.entries(o).map(([p, buf]) => [p, buf.toString('base64')]);
        golden.unionMerge.push({ name: c.name, local: enc(c.local), remote: enc(c.remote), plan });
    }
    for (const [p, taken] of variantCases) {
        golden.localVariantPath.push({ path: p, taken, result: reconcile.localVariantPath(p, new Set(taken)) });
    }
    for (const buf of decodableCases) {
        golden.isDecodableText.push({ bytes: buf.toString('base64'), result: reconcile.isDecodableText(buf) });
    }
    fs.writeFileSync(out, `${JSON.stringify(golden, null, 1)}\n`);
    const verified = golden.mirror.filter(c => c.diskVerified).length;
    console.log(`mirror: ${golden.mirror.length} cases (${verified} verified on disk, ${skipped} skipped as file/dir clashes); union: ${golden.unionMerge.length}; variants: ${golden.localVariantPath.length}; decodable: ${golden.isDecodableText.length}`);
}

main().catch(error => {
    console.error(error);
    process.exit(1);
});
