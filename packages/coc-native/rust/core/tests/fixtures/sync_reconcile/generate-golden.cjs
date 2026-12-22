// Generates golden.json from the TypeScript notes-sync kernels this module
// replaced: `sync-reconcile.ts`, the pure parts of `sync-conflict.ts`, and
// `SyncGitRepository` (`sync-git.ts`), all under packages/coc/src/server/sync
// at commit 367e8200fb, before the Rust port. Run from anywhere inside the
// repository, with packages/coc-native built (the old union-merge planner is
// already native):
//   node generate-golden.cjs golden.json [commit]
// It reads the files with `git show <commit>:…`, transpiles them with the
// repo's esbuild, and runs the original code unmodified.
//
// - Markers, tree reads and the merge write-back run against real temp
//   directories: each case records the tree before, what was called, and the
//   tree after.
// - `SyncGitRepository` runs against a scripted `execGitAsync`: each case
//   records the answers git gave, the commands the kernel ran, what it logged
//   and what it returned or threw.
//
// Rust's tests/sync_reconcile.rs replays every case; coc-native's
// test/sync-reconcile-boundary.test.ts replays the disk cases through the
// TypeScript wrapper.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const out = path.resolve(process.argv[2] || 'golden.json');
const COMMIT = process.argv[3] || '367e8200fb';
const repoRoot = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: __dirname, encoding: 'utf8' }).trim();
const esbuild = require(require.resolve('esbuild', { paths: [repoRoot] }));
const native = require(path.join(repoRoot, 'packages', 'coc-native'));

function loadOriginal(file, requires) {
    const source = execFileSync('git', ['show', `${COMMIT}:packages/coc/src/server/sync/${file}`], { cwd: repoRoot, encoding: 'utf8' });
    const { code } = esbuild.transformSync(source, { loader: 'ts', format: 'cjs', target: 'node20' });
    const module = { exports: {} };
    new Function('require', 'module', 'exports', code)(id => (id in requires ? requires[id] : require(id)), module, module.exports);
    return module.exports;
}

const reconcile = loadOriginal('sync-reconcile.ts', { '@plusplusoneplusplus/coc-native': native });
const conflict = loadOriginal('sync-conflict.ts', { './sync-reconcile': reconcile });

const b64 = buf => Buffer.from(buf).toString('base64');
const b = s => Buffer.from(s, 'utf8');
const BIN = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]);
const BIN2 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x02]);

// ── Disk trees ──────────────────────────────────────────────────────────────
// A tree is a list of { path, kind: 'file' | 'dir' | 'symlink', content?, target? }
// with `/`-separated paths and base64 content.

function tmpRoot(prefix) {
    return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function buildTree(root, spec) {
    for (const e of spec) {
        const abs = path.join(root, ...e.path.split('/'));
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        if (e.kind === 'dir') fs.mkdirSync(abs, { recursive: true });
        else if (e.kind === 'symlink') fs.symlinkSync(e.target, abs);
        else fs.writeFileSync(abs, Buffer.from(e.content, 'base64'));
    }
}

/** Every entry under root, sorted by path. */
function readTree(root) {
    const outList = [];
    const walk = (dir, prefix) => {
        for (const name of fs.readdirSync(dir).sort()) {
            const abs = path.join(dir, name);
            const rel = prefix ? `${prefix}/${name}` : name;
            const st = fs.lstatSync(abs);
            if (st.isSymbolicLink()) outList.push({ path: rel, kind: 'symlink', target: fs.readlinkSync(abs) });
            else if (st.isDirectory()) { outList.push({ path: rel, kind: 'dir' }); walk(abs, rel); }
            else outList.push({ path: rel, kind: 'file', content: b64(fs.readFileSync(abs)) });
        }
    };
    if (fs.existsSync(root)) walk(root, '');
    return outList;
}

const f = (p, content) => ({ path: p, kind: 'file', content: b64(typeof content === 'string' ? b(content) : content) });
const d = p => ({ path: p, kind: 'dir' });
const l = (p, target) => ({ path: p, kind: 'symlink', target });

// ── Markers ─────────────────────────────────────────────────────────────────

const SAMPLE = { version: 1, mergedCommit: '0123456789abcdef0123456789abcdef01234567', reconciledAt: '2026-07-16T12:00:00.000Z' };
const SUMMARY = {
    counts: { identical: 0, addedFromLocal: 2, keptFromRemote: 2, combined: 1, keptBothBinary: 0 },
    total: 5, combined: ['b.md'], flagged: [], backupTag: 'sync-backup/2026-07-16T12-00-00-000Z',
};
const J = v => JSON.stringify(v);

const reconcileMarkerTexts = [
    ['absent', null],
    ['minimal', J(SAMPLE)],
    ['pretty with newline', `${JSON.stringify(SAMPLE, null, 2)}\n`],
    ['with report', J({ ...SAMPLE, report: SUMMARY })],
    ['extra keys dropped', J({ extra: 1, ...SAMPLE, more: { a: 1 } })],
    ['key order normalized', J({ reconciledAt: SAMPLE.reconciledAt, mergedCommit: SAMPLE.mergedCommit, version: 1 })],
    ['duplicate keys', '{"version":1,"mergedCommit":"a","reconciledAt":"t","mergedCommit":"b"}'],
    ['fractional version', J({ ...SAMPLE, version: 1.5 })],
    ['negative and exponent version', J({ ...SAMPLE, version: -2e21 })],
    ['missing mergedCommit', J({ version: 1, reconciledAt: SAMPLE.reconciledAt })],
    ['missing reconciledAt', J({ version: 1, mergedCommit: SAMPLE.mergedCommit })],
    ['missing version', J({ mergedCommit: SAMPLE.mergedCommit, reconciledAt: SAMPLE.reconciledAt })],
    ['empty mergedCommit', J({ ...SAMPLE, mergedCommit: '' })],
    ['empty reconciledAt', J({ ...SAMPLE, reconciledAt: '' })],
    ['string version', J({ ...SAMPLE, version: '1' })],
    ['null version', J({ ...SAMPLE, version: null })],
    ['array', '[]'],
    ['null', 'null'],
    ['string', '"x"'],
    ['number', '1'],
    ['truncated', '{"version": 1, "mergedCo'],
    ['empty file', ''],
    ['bom', `\uFEFF${J(SAMPLE)}`],
    ['trailing garbage', `${J(SAMPLE)}x`],
    ['unicode and escapes', J({ ...SAMPLE, mergedCommit: 'caf\u00e9 \u{1F600} "q" \\ \n\t\u0001' })],
    ['report counts missing a key', J({ ...SAMPLE, report: { ...SUMMARY, counts: { identical: 0, addedFromLocal: 2, keptFromRemote: 2, combined: 1 } } })],
    ['report counts string', J({ ...SAMPLE, report: { ...SUMMARY, counts: { ...SUMMARY.counts, combined: '1' } } })],
    ['report counts array', J({ ...SAMPLE, report: { ...SUMMARY, counts: [0, 1, 2, 3, 4] } })],
    ['report counts extra keys and order', J({ ...SAMPLE, report: { ...SUMMARY, counts: { keptBothBinary: 9, extra: 1, combined: 1.5, keptFromRemote: 2, addedFromLocal: 2, identical: -1 } } })],
    ['report total string', J({ ...SAMPLE, report: { ...SUMMARY, total: '5' } })],
    ['report total missing', J({ ...SAMPLE, report: { ...SUMMARY, total: undefined } })],
    ['report backupTag null', J({ ...SAMPLE, report: { ...SUMMARY, backupTag: null } })],
    ['report backupTag missing', J({ ...SAMPLE, report: { ...SUMMARY, backupTag: undefined } })],
    ['report backupTag number', J({ ...SAMPLE, report: { ...SUMMARY, backupTag: 1 } })],
    ['report combined non-string', J({ ...SAMPLE, report: { ...SUMMARY, combined: ['a', 1] } })],
    ['report combined not array', J({ ...SAMPLE, report: { ...SUMMARY, combined: 'a' } })],
    ['report flagged pass-through', J({ ...SAMPLE, report: { ...SUMMARY, flagged: [{ z: 1, path: 'img.png', localVariantPath: 'img.local.png', extra: [1, { a: null }] }, { path: 'x' }] } })],
    ['report flagged entry without path', J({ ...SAMPLE, report: { ...SUMMARY, flagged: [{ localVariantPath: 'a' }] } })],
    ['report flagged entry null', J({ ...SAMPLE, report: { ...SUMMARY, flagged: [null] } })],
    ['report flagged entry string', J({ ...SAMPLE, report: { ...SUMMARY, flagged: ['a'] } })],
    ['report flagged entry array', J({ ...SAMPLE, report: { ...SUMMARY, flagged: [['a']] } })],
    ['report is array', J({ ...SAMPLE, report: [] })],
    ['report is string', J({ ...SAMPLE, report: 'r' })],
    ['report null', J({ ...SAMPLE, report: null })],
    ['report extra keys and order', J({ ...SAMPLE, report: { backupTag: 't', extra: 1, flagged: [], combined: [], total: 0, counts: SUMMARY.counts } })],
];

const RES = { resolvedAt: '2026-07-16T12:00:00.000Z', files: [{ path: 'a.md', strategy: 'ai' }, { path: 'n/b.md', strategy: 'keptRemoteFallback' }], commit: 'abc123' };
const resolutionMarkerTexts = [
    ['absent', null],
    ['valid', J(RES)],
    ['empty files', J({ ...RES, files: [] })],
    ['extra keys dropped and order normalized', J({ commit: 'c', x: 1, files: [{ strategy: 'simple', path: 'p', y: 2 }], resolvedAt: 'r' })],
    ['missing commit', J({ ...RES, commit: undefined })],
    ['empty commit', J({ ...RES, commit: '' })],
    ['empty resolvedAt', J({ ...RES, resolvedAt: '' })],
    ['numeric resolvedAt', J({ ...RES, resolvedAt: 1 })],
    ['files not array', J({ ...RES, files: { 0: RES.files[0] } })],
    ['unknown strategy', J({ ...RES, files: [{ path: 'a', strategy: 'magic' }] })],
    ['strategy number', J({ ...RES, files: [{ path: 'a', strategy: 1 }] })],
    ['empty path', J({ ...RES, files: [{ path: '', strategy: 'ai' }] })],
    ['entry null', J({ ...RES, files: [null] })],
    ['entry array', J({ ...RES, files: [['a']] })],
    ['entry string', J({ ...RES, files: ['a'] })],
    ['array', '[]'],
    ['null', 'null'],
    ['truncated', '{"resolvedAt":'],
    ['invalid utf8 inside a string', Buffer.concat([b('{"resolvedAt":"x\u00e9'), Buffer.from([0xff, 0xfe]), b('","files":[],"commit":"c"}')])],
];

async function markerReads(texts, name, read) {
    const results = [];
    for (const [label, text] of texts) {
        const root = tmpRoot('coc-golden-marker-');
        if (text !== null) {
            fs.mkdirSync(path.join(root, '.git'));
            fs.writeFileSync(path.join(root, '.git', name), Buffer.isBuffer(text) ? text : b(text));
        }
        const value = await read(root);
        results.push({ name: label, bytes: text === null ? null : b64(Buffer.isBuffer(text) ? text : b(text)), result: value });
        fs.rmSync(root, { recursive: true, force: true });
    }
    return results;
}

const reconcileMarkerWrites = [
    SAMPLE,
    { ...SAMPLE, report: SUMMARY },
    { version: 1, mergedCommit: 'caf\u00e9 "q" \\ \n\u0001\u007f\u2028 \u{1F600}', reconciledAt: 't', report: { counts: { identical: 1, addedFromLocal: 0, keptFromRemote: 0, combined: 0, keptBothBinary: 2 }, total: 3, combined: [], flagged: [{ path: 'a.png', localVariantPath: 'a.local.png' }, { path: 'b', localVariantPath: 'b.local-2' }], backupTag: null } },
    { version: 1.5, mergedCommit: 'x', reconciledAt: 'y', report: { counts: { identical: 1e21, addedFromLocal: 0.1, keptFromRemote: -0, combined: 123456789012, keptBothBinary: 5e-7 }, total: 1.25, combined: ['a', 'b/c.md'], flagged: [], backupTag: 'tag' } },
];
const resolutionMarkerWrites = [
    RES,
    { resolvedAt: 'r', files: [], commit: 'c' },
    { resolvedAt: 'r', files: [{ path: 'caf\u00e9/"x".md', strategy: 'simple' }], commit: 'c' },
];

async function markerWrites(markers, name, write, preexisting) {
    const results = [];
    for (const marker of markers) {
        const root = tmpRoot('coc-golden-marker-');
        if (preexisting) {
            fs.mkdirSync(path.join(root, '.git'));
            fs.writeFileSync(path.join(root, '.git', name), 'old');
        }
        await write(root, marker);
        const files = fs.readdirSync(path.join(root, '.git')).sort();
        results.push({ marker, preexisting, text: fs.readFileSync(path.join(root, '.git', name), 'utf8'), files });
        fs.rmSync(root, { recursive: true, force: true });
    }
    return results;
}

// ── Plans ───────────────────────────────────────────────────────────────────

const unionCases = [
    { name: 'empty', local: {}, remote: {} },
    { name: 'north star', local: { 'A.md': b('A'), 'B.md': b('B local\n'), 'C.md': b('C') }, remote: { 'B.md': b('B remote\n'), 'D.md': b('D'), 'E.md': b('E') } },
    { name: 'binaries', local: { 'img.png': BIN, 'n/x.bin': BIN, 'n/x.local.bin': b('taken') }, remote: { 'img.png': BIN2, 'n/x.bin': BIN2 } },
    { name: 'mixed', local: { 'n/1.md': b('same'), 'n/2.md': b('L'), 'n/3.png': BIN, 'only-local.md': b('l') }, remote: { 'n/1.md': b('same'), 'n/2.md': b('R'), 'n/3.png': BIN2, 'only-remote.md': b('r') } },
    { name: 'identical only', local: { 'a.md': b('x') }, remote: { 'a.md': b('x') } },
    { name: 'unicode', local: { 'caf\u00e9.md': b('l\u00e9'), '\u{1F600}/x.png': BIN }, remote: { 'caf\u00e9.md': b('r\u00e9'), '\u{1F600}/x.png': BIN2 } },
];
const toMap = o => new Map(Object.entries(o));
const enc = o => Object.entries(o).map(([p, buf]) => [p, b64(buf)]);

// ── Conflict texts ──────────────────────────────────────────────────────────

const simpleCases = [
    '',
    'no conflict\nhere',
    '<<<<<<< ours\na\n=======\nb\n>>>>>>> theirs',
    '<<<<<<< ours\nsame\n=======\nsame\n>>>>>>> theirs\n',
    'pre\n<<<<<<< ours\n=======\nb\n>>>>>>> theirs\npost',
    'pre\n<<<<<<< ours\na\n=======\n>>>>>>> theirs\npost',
    '<<<<<<< ours\n=======\n>>>>>>> theirs',
    '<<<<<<< a\n1\n2\n=======\n3\n>>>>>>> b\nmid\n<<<<<<< a\nx\n=======\ny\n>>>>>>> b\n',
    '======= outside\n>>>>>>> outside\nkeep',
    '<<<<<<< unterminated\na\n=======\nb',
    '<<<<<<< nested\na\n<<<<<<< again\nb\n=======\nc\n>>>>>>> end',
    '<<<<<<< x\r\na\r\n=======\r\nb\r\n>>>>>>> y\r\n',
    '<<<<<<< x\na\n=======\nb\n=======\nc\n>>>>>>> y',
    'caf\u00e9\n<<<<<<< \u{1F600}\n\u00e9\n=======\n\u00e8\n>>>>>>>',
];

const blobCases = [
    ['', ''], ['a', 'b'], ['a\n', 'b\n\n\n'], ['\n\n', '\n'], ['l1\nl2\n', 'r1\r\n'], ['x\n \n', 'y'], ['caf\u00e9 \u{1F600}\n', '<<<<<<< nested\n'],
];

const aiCases = [
    { fileName: 'my-work/notes.md', content: 'c', result: { success: true, response: 'resolved' } },
    { fileName: 'a.md', content: 'c', result: { success: true, response: '  \n resolved text \n\t' } },
    { fileName: 'a.md', content: 'c', result: { success: true, response: '```markdown\nline 1\nline 2\n```' } },
    { fileName: 'a.md', content: 'c', result: { success: true, response: '```\nonly\n```  ' } },
    { fileName: 'a.md', content: 'c', result: { success: true, response: '```markdown\nunterminated' } },
    { fileName: 'a.md', content: 'c', result: { success: true, response: '```' } },
    { fileName: 'a.md', content: 'c', result: { success: true, response: '```\n```' } },
    { fileName: 'a.md', content: 'c', result: { success: true, response: 'x ```' } },
    { fileName: 'a.md', content: 'c', result: { success: true, response: 'a\n<<<<<<< ours\nb' } },
    { fileName: 'a.md', content: 'c', result: { success: true, response: 'a >>>>>>> b' } },
    { fileName: 'a.md', content: 'c', result: { success: true, response: '```\n<<<<<<<\n```' } },
    { fileName: 'a.md', content: 'c', result: { success: true, response: 'ok ======= fine' } },
    { fileName: 'a.md', content: 'c', result: { success: false, error: 'rate limited' } },
    { fileName: 'a.md', content: 'c', result: { success: false, error: '' } },
    { fileName: 'a.md', content: 'c', result: { success: false } },
    { fileName: 'a.md', content: 'c', result: { success: false, response: 'ignored', error: 'boom' } },
    { fileName: 'a.md', content: 'c', result: { success: true, response: '' } },
    { fileName: 'a.md', content: 'c', result: { success: true, response: ' \n\t ' } },
    { fileName: 'a.md', content: 'c', result: { success: true } },
    { fileName: 'a.md', content: 'c', result: { success: true, response: '', error: 'why' } },
    { fileName: 'a.md', content: 'c', result: { success: true, response: '\uFEFF\u00a0\u2028text\u3000\u2029' } },
    { fileName: 'a.md', content: 'c', result: { success: true, response: '\u0085text\u0085' } },
    { fileName: 'a.md', content: 'c', result: { success: true, response: '\u200btext' } },
    { fileName: 'a $& $$ $` $\' $1 $<n> $', content: 'body $& $$ $` $\' $1 $', result: { success: true, response: 'r' } },
    { fileName: '{{content}}', content: 'C', result: { success: true, response: 'r' } },
    { fileName: 'f', content: '{{fileName}} {{content}}', result: { success: true, response: 'r' } },
    { fileName: 'caf\u00e9 \u{1F600}.md', content: '<<<<<<< a\n\u00e9\n=======\n\u00e8\n>>>>>>> b\n', result: { success: true, response: '\u00e9\u00e8' } },
];

// ── Disk scans ──────────────────────────────────────────────────────────────

const IGNORE = ['.git', '.lock'];
const treeCases = [
    { name: 'missing', tree: null, ignore: IGNORE },
    { name: 'empty', tree: [], ignore: IGNORE },
    { name: 'one file', tree: [f('a.md', 'A')], ignore: IGNORE },
    { name: 'empty file', tree: [f('a.md', '')], ignore: IGNORE },
    { name: 'deep file', tree: [f('x/y/z/a.md', 'A')], ignore: IGNORE },
    { name: 'only ignored', tree: [d('.git'), f('.git/HEAD', 'ref'), f('.lock', '1')], ignore: IGNORE },
    { name: 'ignored at depth', tree: [f('n/.lock', '1'), f('n/.git/x', 'y'), f('n/keep.md', 'K'), f('top.md', 'T')], ignore: IGNORE },
    { name: 'empty dirs', tree: [d('a'), d('b/c')], ignore: IGNORE },
    { name: 'no ignore set', tree: [f('.git/HEAD', 'ref'), f('.lock', '1')], ignore: null },
    { name: 'binary and unicode', tree: [f('img.png', BIN), f('caf\u00e9/\u{1F600}.md', 'x'), f('b/a.md', 'BA'), f('a/b.md', 'AB')], ignore: IGNORE },
    { name: 'symlinks are skipped by the scan but count as content', tree: [d('d'), f('d/real.md', 'R'), l('link.md', 'd/real.md'), l('dirlink', 'd')], ignore: IGNORE, unixOnly: true },
    { name: 'only a symlink', tree: [l('link.md', 'nowhere')], ignore: IGNORE, unixOnly: true },
];

// ── Merge write-back ────────────────────────────────────────────────────────

const applyCases = [
    { name: 'north star into empty', dest: [], ...unionCases[1] },
    { name: 'remote only into empty', dest: [], local: {}, remote: { 'D.md': b('D') } },
    { name: 'nested', dest: [], local: { 'x/y/local.md': b('L') }, remote: { 'p/q/remote.md': b('R') } },
    { name: 'already merged writes nothing', dest: [f('a.md', 'A'), f('img.png', BIN2), f('img.local.png', BIN)], local: { 'a.md': b('A'), 'img.png': BIN }, remote: { 'img.png': BIN2 } },
    { name: 'stale files rewritten, extras kept', dest: [f('a.md', 'old'), f('extra.md', 'E'), d('emptydir')], local: { 'a.md': b('A') }, remote: { 'b.md': b('B') } },
    { name: 'combined', dest: [f('c.md', 'stale')], local: { 'c.md': b('mine\n') }, remote: { 'c.md': b('theirs\n') } },
    { name: 'binaries', dest: [], ...unionCases[2] },
    { name: 'mixed', dest: [f('n/1.md', 'same')], ...unionCases[3] },
    { name: 'unicode', dest: [], ...unionCases[5] },
    { name: 'sort order of written', dest: [], local: { 'b.md': b('1'), 'B.txt': b('2'), '\u{1F600}.md': b('3'), '\uff5e.md': b('4'), 'a/z.md': b('5') }, remote: { 'a.md': b('6') } },
];

/** The resolver every apply case uses: deterministic, and it shows the blob. */
const resolverText = (filePath, blob) => `[${filePath}]\n${conflict.resolveConflictSimple(blob)}`;

// ── Git ─────────────────────────────────────────────────────────────────────

const ok = text => ({ ok: text });
const err = message => ({ err: message });
const gitCases = [
    { op: 'isUsable', script: [ok('true'), ok('')] },
    { op: 'isUsable', script: [err('git rev-parse --is-inside-work-tree failed: not a git repository')] },
    { op: 'isUsable', script: [ok('true'), err('git for-each-ref failed: fatal: bad object refs/heads/main')] },
    { op: 'ensureRemote', args: ['git@host:n.git'], script: [ok('git@host:n.git')] },
    { op: 'ensureRemote', args: ['git@host:n.git'], script: [ok('git@host:old.git'), ok('')] },
    { op: 'ensureRemote', args: ['git@host:n.git'], script: [ok('git@host:old.git'), err('git remote set-url failed: x'), ok('')] },
    { op: 'ensureRemote', args: ['git@host:n.git'], script: [ok('git@host:old.git'), err('git remote set-url failed: x'), err('git remote add failed: y')] },
    { op: 'ensureRemote', args: ['git@host:n.git'], script: [err('git remote get-url origin failed: error: No such remote'), ok('')] },
    { op: 'ensureRemote', args: ['git@host:n.git'], script: [err('no remote'), err('git remote add origin git@host:n.git failed: denied')] },
    { op: 'clone', args: ['/srv/r.git'], script: [ok('')] },
    { op: 'clone', args: ['/srv/r.git'], script: [err("git clone /srv/r.git . failed: fatal: repository '/srv/r.git' does not exist")] },
    { op: 'hasRemoteCommits', script: [ok('abc123\tHEAD')] },
    { op: 'hasRemoteCommits', script: [ok('')] },
    { op: 'hasRemoteCommits', script: [ok(' abc\tHEAD')] },
    { op: 'hasRemoteCommits', script: [ok('\u00a0abc\tHEAD')] },
    { op: 'hasRemoteCommits', script: [ok('\u0085abc')] },
    { op: 'hasRemoteCommits', script: [err('unreachable')] },
    { op: 'hasRemoteChanges', script: [ok('abc\tHEAD'), ok('abc')] },
    { op: 'hasRemoteChanges', script: [ok('abc\tHEAD'), ok('def')] },
    { op: 'hasRemoteChanges', script: [ok('abc\tHEAD'), err('unborn')] },
    { op: 'hasRemoteChanges', script: [ok('')] },
    { op: 'hasRemoteChanges', script: [err('unreachable')] },
    { op: 'hasRemoteChanges', script: [ok('abc HEAD\nxyz HEAD'), ok('abc')] },
    { op: 'stageAll', args: [['.git', '.lock']], script: [ok(''), ok('')] },
    { op: 'stageAll', args: [['.git', '.lock']], script: [ok(''), err('git diff --cached --quiet failed: ')] },
    { op: 'stageAll', args: [[]], script: [err('git add failed: index.lock exists')] },
    { op: 'commit', args: ['msg\n\nbody'], script: [ok('')] },
    { op: 'commit', args: ['m'], script: [err('git commit -m m failed: nothing to commit')] },
    { op: 'pull', script: [err('unreachable')] },
    { op: 'pull', script: [ok(''), ok('Already up to date.')] },
    { op: 'pull', script: [ok(''), err('git pull failed: CONFLICT'), ok('100644 abc 1\ta.md')] },
    { op: 'pull', script: [ok(''), err("git pull failed: fatal: couldn't find remote ref HEAD"), ok('')] },
    { op: 'pull', script: [ok(''), err('git pull failed: There is no tracking information for the current branch.'), err('x')] },
    { op: 'pull', script: [ok(''), err('git pull --no-rebase origin HEAD failed: fatal: refusing to merge unrelated histories'), ok('')] },
    { op: 'pull', script: [ok(''), err('git pull failed: boom'), err('ls-files failed')] },
    { op: 'push', script: [ok('')] },
    { op: 'push', script: [err('git push -u origin HEAD failed: rejected')] },
    { op: 'pushTag', args: ['sync-backup/x'], script: [ok('')] },
    { op: 'tag', args: ['sync-backup/x', 'abc'], script: [ok('')] },
    { op: 'headSha', script: [ok('abc')] },
    { op: 'headSha', script: [err('git rev-parse HEAD failed: unborn')] },
    { op: 'fetchHeadSha', script: [ok(''), ok('def')] },
    { op: 'fetchHeadSha', script: [err('git fetch origin HEAD failed: x')] },
    { op: 'readTree', args: ['abc', ['.git', '.lock']], script: [ok('a.md\0n/b.png\0.lock\0n/.git/x\0n/.lockx\0')], bytes: { 'a.md': b64(b('A\n')), 'n/b.png': b64(BIN), 'n/.lockx': b64(b('')) } },
    { op: 'readTree', args: ['abc', []], script: [ok('')] },
    { op: 'readTree', args: ['abc', []], script: [ok('a.md\0sub\0')], bytes: { 'a.md': b64(b('A')), sub: null } },
    { op: 'readTree', args: ['abc', []], script: [err('git ls-tree failed: bad ref')] },
    { op: 'defaultBranch', script: [ok('ref: refs/heads/main\tHEAD\nabc\tHEAD')] },
    { op: 'defaultBranch', script: [ok('abc\tHEAD\nref: refs/heads/feature/x\tHEAD')] },
    { op: 'defaultBranch', script: [ok('ref:\n refs/heads/m\n\nHEAD')] },
    { op: 'defaultBranch', script: [ok('ref: refs/heads/main\tHEADX\nref: refs/heads/dev HEAD\r\n')] },
    { op: 'defaultBranch', script: [ok('ref:refs/heads/main\tHEAD')] },
    { op: 'defaultBranch', script: [ok(' ref: refs/heads/main\tHEAD')] },
    { op: 'defaultBranch', script: [ok('ref: refs/heads/\tHEAD')] },
    { op: 'defaultBranch', script: [ok('ref: refs/heads/caf\u00e9\u00a0HEAD\u2028')] },
    { op: 'defaultBranch', script: [ok('')] },
    { op: 'defaultBranch', script: [err('unreachable')] },
    { op: 'setHeadToBranch', args: ['main'], script: [ok('')] },
    { op: 'resetMixed', args: ['abc'], script: [ok('')] },
    { op: 'conflictedFiles', script: [ok('UU a.md\nAA b.md\nDU c.md\nUD d.md\nM  e.md\n?? f.md\nDD g.md\nUU  spaced.md \nUU\nAU h.md')] },
    { op: 'conflictedFiles', script: [ok(' M x\nUU caf\u00e9.md')] },
    { op: 'conflictedFiles', script: [err('git status failed')] },
    { op: 'add', args: ['a.md'], script: [ok('')] },
    { op: 'checkoutTheirs', args: ['a.md'], script: [ok(''), ok('')] },
    { op: 'checkoutTheirs', args: ['a.md'], script: [err('git checkout --theirs a.md failed: x')] },
];

async function runGitCase(c) {
    const script = [...c.script];
    const calls = [];
    const reads = [];
    const logs = [];
    const fake = {
        NativeAddonLoadError: class NativeAddonLoadError extends Error {},
        execGitAsync: async (args, dir, options) => {
            calls.push(args);
            if (dir !== '/mirror' || options.maxBuffer !== 10 * 1024 * 1024 || options.timeout !== 120000) {
                throw new Error('unexpected runner options');
            }
            const next = script.shift();
            if (!next) throw new Error(`unscripted call: ${args.join(' ')}`);
            if ('err' in next) throw new Error(next.err);
            return next.ok;
        },
        loadNativeGit: () => ({
            gitFileBytesAtCommit: async (dir, rev, filePath) => {
                reads.push([rev, filePath]);
                const value = c.bytes?.[filePath];
                return value === null || value === undefined ? null : Buffer.from(value, 'base64');
            },
        }),
    };
    const git = loadOriginal('sync-git.ts', { '@plusplusoneplusplus/coc-native': fake });
    const logger = { info: m => logs.push(['info', m]), warn: m => logs.push(['warn', m]), error: m => logs.push(['error', m]) };
    const repo = new git.SyncGitRepository('/mirror', logger);
    const args = (c.args ?? []).map(a => (Array.isArray(a) ? new Set(a) : a));
    const result = { op: c.op, args: c.args ?? [], script: c.script, bytes: c.bytes ?? {} };
    try {
        let value = await repo[c.op](...args);
        if (value instanceof Map) value = [...value].map(([p, buf]) => [p, b64(buf)]);
        result.result = value === undefined ? null : value;
    } catch (e) {
        result.error = e.message;
    }
    if (script.length) throw new Error(`${c.op}: ${script.length} scripted answers unused`);
    return { ...result, calls, reads, logs };
}

async function main() {
    const golden = { commit: COMMIT };

    golden.reconcileMarkerRead = await markerReads(reconcileMarkerTexts, reconcile.RECONCILE_MARKER_NAME, reconcile.readReconcileMarker);
    golden.resolutionMarkerRead = await markerReads(resolutionMarkerTexts, reconcile.RESOLUTION_MARKER_NAME, reconcile.readResolutionMarker);
    golden.reconcileMarkerWrite = [
        ...await markerWrites(reconcileMarkerWrites, reconcile.RECONCILE_MARKER_NAME, reconcile.writeReconcileMarker, false),
        ...await markerWrites([SAMPLE], reconcile.RECONCILE_MARKER_NAME, reconcile.writeReconcileMarker, true),
    ];
    golden.resolutionMarkerWrite = [
        ...await markerWrites(resolutionMarkerWrites, reconcile.RESOLUTION_MARKER_NAME, reconcile.writeResolutionMarker, false),
        ...await markerWrites([RES], reconcile.RESOLUTION_MARKER_NAME, reconcile.writeResolutionMarker, true),
    ];

    golden.unrelatedHistories = [
        'fatal: refusing to merge unrelated histories',
        'git pull --no-rebase origin HEAD failed: From x\n * branch HEAD\nfatal: refusing to merge unrelated histories\n',
        'REFUSING TO MERGE UNRELATED HISTORIES',
        'Refusing To Merge Unrelated Histories',
        'refusing to merge unrelated history',
        'refusing  to merge unrelated histories',
        '\u0130 refusing to merge unrelated histories',
        're\u017Fusing to merge unrelated hi\u017Ftories',
        '',
    ].map(message => ({ message, result: reconcile.isUnrelatedHistoriesError(message) }));

    golden.shouldReconcile = [];
    for (const markerPresent of [false, true]) {
        for (const localTreeNonEmpty of [false, true]) {
            for (const remoteHasCommits of [false, true]) {
                const input = { markerPresent, localTreeNonEmpty, remoteHasCommits };
                golden.shouldReconcile.push({ ...input, result: reconcile.shouldReconcile(input) });
            }
        }
    }

    golden.plans = unionCases.map(c => {
        const local = toMap(c.local);
        const remote = toMap(c.remote);
        const plan = reconcile.planUnionMerge(local, remote);
        return {
            name: c.name,
            local: enc(c.local),
            remote: enc(c.remote),
            plan,
            commitMessage: reconcile.reconcileCommitMessage({ localCount: local.size, remoteCount: remote.size, plan }),
            summary: reconcile.summarizeMergePlan(plan, 'sync-backup/tag'),
            summaryWithoutTag: reconcile.summarizeMergePlan(plan, null),
        };
    });

    golden.resolutionCommitMessage = [
        [],
        [{ path: 'a.md', strategy: 'ai' }],
        [{ path: 'a.md', strategy: 'ai' }, { path: 'n/b.md', strategy: 'simple' }, { path: 'caf\u00e9.md', strategy: 'keptRemoteFallback' }],
    ].map(files => ({ files, message: reconcile.resolutionCommitMessage(files) }));
    golden.resolutionStrategyLabel = ['ai', 'simple', 'keptRemoteFallback'].map(s => ({ strategy: s, label: reconcile.resolutionStrategyLabel(s) }));

    golden.conflictBlob = blobCases.map(([local, remote]) => ({ local, remote, blob: reconcile.buildConflictBlob(local, remote) }));
    golden.resolveConflictSimple = simpleCases.map(content => ({ content, result: conflict.resolveConflictSimple(content) }));

    golden.ai = [];
    for (const c of aiCases) {
        let prompt = null;
        const invoker = async p => { prompt = p; return c.result; };
        const entry = { fileName: c.fileName, content: c.content, response: c.result };
        try {
            entry.resolved = await conflict.resolveConflictWithAI(invoker, c.fileName, c.content);
        } catch (e) {
            entry.error = e.message;
        }
        entry.prompt = prompt;
        golden.ai.push(entry);
    }

    golden.trees = [];
    for (const c of treeCases) {
        const base = tmpRoot('coc-golden-tree-');
        const root = path.join(base, 'notes');
        if (c.tree) { fs.mkdirSync(root); buildTree(root, c.tree); }
        const ignore = c.ignore ? new Set(c.ignore) : undefined;
        const nonEmpty = await reconcile.isNotesTreeNonEmpty(root, ignore);
        const scanned = await reconcile.scanTreeToMap(root, ignore);
        const files = [...scanned].map(([p, buf]) => [p, b64(buf)]).sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0));
        golden.trees.push({ name: c.name, tree: c.tree, ignore: c.ignore, unixOnly: !!c.unixOnly, nonEmpty, files });
        fs.rmSync(base, { recursive: true, force: true });
    }

    golden.apply = [];
    for (const c of applyCases) {
        const root = tmpRoot('coc-golden-apply-');
        buildTree(root, c.dest);
        const local = toMap(c.local);
        const remote = toMap(c.remote);
        const plan = reconcile.planUnionMerge(local, remote);
        const resolverCalls = [];
        const { written } = await reconcile.applyMergePlan({
            destDir: root, plan, local, remote,
            resolveText: async (p, blob) => { resolverCalls.push([p, blob]); return resolverText(p, blob); },
        });
        golden.apply.push({ name: c.name, before: c.dest, local: enc(c.local), remote: enc(c.remote), resolverCalls, written, after: readTree(root) });
        fs.rmSync(root, { recursive: true, force: true });
    }

    golden.git = [];
    for (const c of gitCases) golden.git.push(await runGitCase(c));

    fs.writeFileSync(out, `${JSON.stringify(golden, null, 1)}\n`);
    console.log(Object.entries(golden).filter(([, v]) => Array.isArray(v)).map(([k, v]) => `${k}: ${v.length}`).join(', '));
}

main().catch(error => {
    console.error(error);
    process.exit(1);
});
