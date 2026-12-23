#!/usr/bin/env node
// Records what coc's pre-port file history, file blame and working-tree path
// helpers answered, as golden.json: `parseFileHistory`, `loadFileHistory`,
// `loadRenamedCommitFilePatch` (`packages/coc/src/server/git/file-history.ts`),
// `parseFileBlame`, `loadFileBlame` (`file-blame.ts`) and
// `resolveWorkingTreePath`, `toRepoRelative` (`working-tree-file-content.ts`)
// at commit c9316c7090, before the Rust port. Run from inside the repository:
//   node generate-golden.cjs golden.json [commit]
// The sources are read with `git show <commit>:…`, transpiled with the repo's
// esbuild and run unmodified. The path helpers run once with `path.posix` and
// once with `path.win32`. `execGitAsync` is the plain `git <args>` in the
// repository it always was (one trailing line ending removed, failures read
// `git <args> failed: <stderr>`), and the IO scenarios are scripted repos
// (`steps`) that the Rust and boundary replays rebuild the same way: fixed
// author, committer and dates make every commit hash reproducible.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const out = path.resolve(process.argv[2] || 'golden.json');
const COMMIT = process.argv[3] || 'c9316c7090';
const repoRoot = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: __dirname, encoding: 'utf8' }).trim();
const esbuild = require(require.resolve('esbuild', { paths: [repoRoot] }));

function load(file, modules) {
    const source = execFileSync('git', ['show', `${COMMIT}:packages/coc/src/server/git/${file}`], { cwd: repoRoot, encoding: 'utf8' });
    const { code } = esbuild.transformSync(source, { loader: 'ts', format: 'cjs', target: 'node20' });
    const mod = { exports: {} };
    const req = (name) => (name in modules ? modules[name] : require(name));
    new Function('require', 'module', 'exports', code)(req, mod, mod.exports);
    return mod.exports;
}

class BadRequest extends Error {}
class NativeAddonLoadError extends Error {}
const errors = { badRequest: (message) => new BadRequest(message), notFound: (what) => new Error(`${what} not found`) };

function execGitAsync(args, cwd) {
    const result = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 50 * 1024 * 1024 });
    if (result.status !== 0) return Promise.reject(new Error(`git ${args.join(' ')} failed: ${(result.stderr || '').trim()}`));
    return Promise.resolve(result.stdout.replace(/\r?\n$/, ''));
}
const native = { execGitAsync, readGitBlob: () => { throw new Error('unused'); }, NativeAddonLoadError };

const wtFor = (flavour) => load('working-tree-file-content.ts', { path: flavour, '@plusplusoneplusplus/coc-native': native });
const posixWt = wtFor(path.posix);
const win32Wt = wtFor(path.win32);
const hostWt = path === path.win32 ? win32Wt : posixWt;
const deps = { '@plusplusoneplusplus/coc-native': native, '../errors': errors, './working-tree-file-content': hostWt };
const history = load('file-history.ts', deps);
const blame = load('file-blame.ts', deps);

// ── Path helpers ─────────────────────────────────────────────────────────────

const posixPaths = {
    roots: ['/repo', '/repo/', '/r/a b', '/'],
    requests: ['src/a.ts', './src/a.ts', 'src//a.ts', 'src/../a.ts', '../outside.ts', 'src/../../outside.ts', '.', '', 'a/./b/', '..',
        '..foo', '..foo/bar', '/repo/src/a.ts', '/repo', '/repo/', '/repo2/a', '/elsewhere/a.ts', '/repo/../repo/x', 'dir\\file.ts',
        'nul\0.ts', 'ünï/ç.ts', 'a b/c d.ts', '//repo/a'],
    relatives: [['/repo', '/repo/a/b/c.ts'], ['/repo', '/repo'], ['/repo', '/other/x'], ['/repo/', '/repo/a'], ['/r/a b', '/r/a b/c d/e'], ['/', '/x/y']],
};
const win32Paths = {
    roots: ['C:\\repo', 'C:\\repo\\', 'c:/repo', 'D:\\r\\a b', '\\\\server\\share\\repo', 'C:\\'],
    requests: ['src\\a.ts', 'src/a.ts', '.\\src\\a.ts', 'src\\..\\a.ts', '..\\outside.ts', '../outside.ts', 'src\\..\\..\\x', '.', '', '..',
        '..foo', 'C:\\repo\\src\\a.ts', 'c:\\REPO\\src\\a.ts', 'C:/repo/src/a.ts', 'C:\\repo', 'C:\\repo2\\a', 'D:\\repo\\a.ts', 'E:\\x',
        '\\\\server\\share\\repo\\a.ts', '\\\\other\\share\\a', '\\abs\\a.ts', '/abs/a.ts', 'C:rel.ts', 'nul\0.ts', 'a b\\c d.ts', 'ünï\\ç.ts'],
    relatives: [['C:\\repo', 'C:\\repo\\a\\b\\c.ts'], ['C:\\repo', 'c:\\REPO\\A\\b.ts'], ['C:\\repo', 'C:\\repo'], ['C:\\repo', 'D:\\repo\\a'],
        ['\\\\server\\share\\repo', '\\\\server\\share\\repo\\x\\y'], ['C:\\', 'C:\\a\\b'], ['C:\\repo', 'C:\\other\\x']],
};
// `path.win32.resolve` reads `process.cwd()`: pin a drive-letter cwd for the
// win32 flavour (and `/cwd` for posix) so the answers are a Windows host's.
function pathCases(wt, spec, cwd) {
    const realCwd = process.cwd;
    process.cwd = () => cwd;
    try {
        return pathCasesIn(wt, spec);
    } finally {
        process.cwd = realCwd;
    }
}
function pathCasesIn(wt, spec) {
    const resolve = [];
    for (const root of spec.roots) {
        for (const request of spec.requests) resolve.push({ root, request, result: wt.resolveWorkingTreePath(root, request) });
    }
    const relative = spec.relatives.map(([root, abs]) => ({ root, abs, result: wt.toRepoRelative(root, abs) }));
    return { resolve, relative };
}

// ── Parsers ──────────────────────────────────────────────────────────────────

const H1 = 'a'.repeat(40);
const H2 = 'b'.repeat(40);
const H64 = 'c'.repeat(64);
const rec = (fields, changes) => '\x1e' + fields.join('\0') + (changes.length ? '\0' + changes.join('\0') : '');
const historyOutputs = [
    ['', 'a.txt'],
    ['garbage without separator', 'a.txt'],
    [rec([H1, 'aaaaaaa', 'Ann', 'ann@example.com', '2024-01-01T00:00:00+02:00', 'subject'], ['\nM', 'a.txt', '']), 'a.txt'],
    [rec([H1, 'aaaaaaa', 'A', 'a@e', 'd', 'rename'], ['\nR100', 'old.txt', 'new.txt', '']) + rec([H2, 'bbbbbbb', 'B', 'b@e', 'd2', 'create'], ['\nA', 'old.txt', '']), 'new.txt'],
    [rec([H1, 'aaaaaaa', 'A', 'a@e', 'd', 'merge'], []) + rec([H2, 'bbbbbbb', 'B', 'b@e', 'd2', 'copy'], ['\nC75', 'src.txt', 'dst.txt', '']), 'dst.txt'],
    [rec([H1, 'aaaaaaa', 'A', 'a@e', 'd', 'partial rename'], ['\nR090', 'only-old', '']), 'x'],
    [rec([H1, 'aaaaaaa', 'A', 'a@e', 'd', 'status only'], ['\nD']), 'x'],
    [rec([H1, 'aaaaaaa'], []), 'short'],
    [rec([H1, 'aaaaaaa', 'A', 'a@e', 'd', 'ws status'], ['\u00a0\u3000 M\t', 'p']), 'x'],
    [rec([H1, 'aaaaaaa', 'Ünï', 'ü@e', 'd', '😀 emoji\u2028line'], ['\nM', 'dir/sp ace.txt', '']), 'x'],
    [rec([H1, 'aaaaaaa', 'A', 'a@e', 'd', 'trailing'], ['\n', 'p']) + '\x1e', 'x'],
    ['\x1e\x1e\x1e', 'x'],
];
const blameOutputs = [
    ['', 'f'],
    [`${H1} 1 1 1\nsummary S\n\tx`, 'f'],
    [`${H1} 1 1 2\nauthor Ann Lee\nauthor-mail <ann@example.com>\nauthor-time 1704067200\nauthor-tz +0200\nsummary First line\nfilename old.ts\n\tline one\r\n${H2} 2 2 1\nauthor Bob\nauthor-mail <>\nauthor-time 0\nsummary\nprevious ${H1} old.ts\nfilename new.ts\n\tline two\n${H1} 2 3\n\t\tindented\n${H1} 3 4\n\t`, 'new.ts'],
    [`${H64} 1 1 1\nauthor X\nauthor-time 1.5\nsummary sha256\n\tline`, 'f'],
    [`${H1}d 1 1 1\nsummary not a header\n\tdropped`, 'f'],
    [`${'A'.repeat(40)} 1 1 1\nsummary upper\n\tdropped`, 'f'],
    [`${H1} 1\nsummary no second number\n\tdropped`, 'f'],
    [`${H1} 1 1 1 extra\nsummary   spaced  summary \nauthor-mail no-brackets\nauthor-mail <<double>>\nunknown key\nkeyonly\nfilename\n\tx`, 'f'],
    ['\torphan line\nsummary orphan\n', 'f'],
    [`${H1} 1 1 1\nauthor-time   1704067200  \n\tx`, 'f'],
    [`${H1} 1 1 1\nauthor-time -1\n\tx`, 'f'],
    [`${H1} 1 1 1\nauthor-time 8640000000000\n\tx`, 'f'],
    [`${H1} 1 1 1\nauthor-time 253402300800\n\tx`, 'f'],
    [`${H1} 1 1 1\nauthor-time -62198755200\n\tx`, 'f'],
    [`${H1} 1 1 1\nauthor-time 0x10\n\tx`, 'f'],
    [`${H1} 1 1 1\nauthor-time 1e3\n\tx`, 'f'],
    [`${H1} 1 1 1\nauthor-time \n\tx`, 'f'],
    [`${H1} 1 1 1\nauthor-time abc\n\tx`, 'f'],
    [`${H1} 1 1 1\nauthor-time 8640000000001\n\tx`, 'f'],
    [`${H1} 1 1 1\nsummary ünï 😀\n\tünï 😀\r\r`, 'f'],
    [`${'1'.repeat(40)} 1 1 1\nsummary digits\n\td\n${'0'.repeat(40)} 1 1 1\nsummary zeros\n\tz`, 'f'],
];
const parse = (fn) => (output, file) => {
    try {
        return { output, file, result: fn(output, file) };
    } catch (err) {
        return { output, file, error: err.message };
    }
};

// ── IO scenarios ─────────────────────────────────────────────────────────────

const commit = (message) => ({ commit: message });
const write = (file, content) => ({ write: file, content });
const git = (...args) => ({ git: args });
const scenarios = [
    {
        name: 'renames',
        steps: [
            write('src/old name.ts', 'a\nb\n'), commit('add old'),
            write('src/old name.ts', 'a\nb\nc\n'), commit('edit old'),
            git('mv', 'src/old name.ts', 'src/new name.ts'), commit('rename'),
            write('src/new name.ts', 'a\nB\nc\nd\n'), commit('edit new ünïcode'),
            write('other.txt', 'other\n'), commit('unrelated'),
            git('checkout', '-q', '-b', 'side'), write('other.txt', 'side\n'), commit('side change'),
            write('src/new name.ts', 'a\nB\nc\nd\nside\n'), commit('side edit new'),
            git('checkout', '-q', 'main'), write('src/new name.ts', 'main\na\nB\nc\nd\n'), commit('main edit new'),
            git('merge', '-q', '--no-ff', '--no-edit', 'side', '-m', 'merge side'),
            write('crlf.txt', 'x\r\ny  \r\n  z\r\n'), commit('crlf'),
            write('copy src.txt', 'line 1\nline 2\nline 3\nline 4\nline 5\nline 6\n'), write('dir/keep.txt', 'k\n'), commit('copy source'),
            git('mv', 'copy src.txt', 'dir/moved.txt'), write('dir/moved.txt', 'line 1\nline 2\nline 3\nline 4\nline 5\nline 6\nline 7\n'), commit('move and edit'),
            write('docs/readme.md', '# t\n'), commit('docs'),
            git('rm', '-q', 'docs/readme.md'), commit('delete docs'),
        ],
        history: [
            { path: 'src/new name.ts', limit: 50, skip: 0 },
            { path: 'src/new name.ts', limit: 2, skip: 0 },
            { path: 'src/new name.ts', limit: 2, skip: 2 },
            { path: 'src/new name.ts', limit: 3, skip: 6 },
            { path: 'src/new name.ts', limit: 5, skip: 100 },
            { abs: 'src/new name.ts', limit: 10, skip: 0 },
            { path: 'src/../src/new name.ts', limit: 1, skip: 0 },
            { path: 'dir/moved.txt', limit: 10, skip: 0 },
            { path: 'docs/readme.md', limit: 10, skip: 0 },
            { path: 'crlf.txt', limit: 10, skip: 0 },
            { path: 'missing.txt', limit: 10, skip: 0 },
            { path: 'src', limit: 10, skip: 0 },
            { path: '*.ts', limit: 10, skip: 0 },
            { path: '../outside.txt', limit: 10, skip: 0 },
            { path: '.', limit: 10, skip: 0 },
            { path: 'nul\0.txt', limit: 10, skip: 0 },
        ],
        blame: [
            { path: 'src/new name.ts' },
            { abs: 'src/new name.ts' },
            { path: 'crlf.txt' },
            { path: 'dir/moved.txt' },
            { path: 'other.txt' },
            { path: 'missing.txt' },
            { path: 'docs/readme.md' },
            { path: 'src' },
            { path: '../outside.txt' },
            { path: '.' },
        ],
        renamedPatch: [
            { rev: ':/^rename', oldPath: 'src/old name.ts', path: 'src/new name.ts' },
            { rev: 'HEAD~2', oldPath: 'copy src.txt', path: 'dir/moved.txt' },
            { rev: 'HEAD~2', oldPath: 'src/old name.ts', path: 'dir/moved.txt' },
            { hash: 'deadbeef', oldPath: 'a', path: 'b' },
            { rev: 'HEAD', oldPath: '../x', path: 'b' },
            { rev: 'HEAD', oldPath: 'a', path: '.' },
        ],
    },
    {
        name: 'empty',
        steps: [],
        history: [{ path: 'a.txt', limit: 10, skip: 0 }, { path: '../a', limit: 10, skip: 0 }],
        blame: [{ path: 'a.txt' }],
        renamedPatch: [],
    },
    {
        name: 'not-a-repo',
        noRepo: true,
        steps: [],
        history: [{ path: 'a.txt', limit: 10, skip: 0 }],
        blame: [{ path: 'a.txt' }],
        renamedPatch: [],
    },
];

const BASE_TIME = 1704103200;
function build(root, scenario) {
    const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(root, '..', 'gitconfig-none') };
    const run = (args, extra = {}) => execFileSync('git', args, { cwd: root, env: { ...env, ...extra }, stdio: 'pipe' });
    if (scenario.noRepo) return;
    run(['init', '-q', '-b', 'main']);
    for (const [k, v] of [['core.autocrlf', 'false'], ['user.name', 'Dev Tester'], ['user.email', 'dev@example.com'], ['commit.gpgsign', 'false']]) run(['config', k, v]);
    let n = 0;
    for (const step of scenario.steps) {
        if (step.write) {
            fs.mkdirSync(path.dirname(path.join(root, step.write)), { recursive: true });
            fs.writeFileSync(path.join(root, step.write), step.content);
        } else if (step.git) {
            const date = `${BASE_TIME + n * 3600} +0200`;
            n++;
            run(step.git, { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });
        } else if (step.commit) {
            const date = `${BASE_TIME + n * 3600} +0200`;
            n++;
            run(['add', '-A']);
            run(['commit', '-q', '-m', step.commit], { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });
        }
    }
}

const outcome = async (fn) => {
    try {
        return { result: await fn() };
    } catch (err) {
        return err instanceof BadRequest ? { badRequest: err.message } : { error: err.message };
    }
};

async function main() {
    const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'git-file-history-golden-')));
    const results = [];
    try {
        for (const scenario of scenarios) {
            const root = path.join(tmp, scenario.name);
            fs.mkdirSync(root);
            build(root, scenario);
            const request = (q) => (q.abs !== undefined ? path.join(root, q.abs) : q.path);
            const rev = async (q) => q.hash ?? (await execGitAsync(['rev-parse', q.rev], root));
            const record = { name: scenario.name, history: [], blame: [], renamedPatch: [] };
            for (const q of scenario.history) {
                record.history.push({ ...q, ...(await outcome(() => history.loadFileHistory(root, request(q), { limit: q.limit, skip: q.skip }))) });
            }
            for (const q of scenario.blame) {
                record.blame.push({ ...q, ...(await outcome(() => blame.loadFileBlame(root, request(q)))) });
            }
            for (const q of scenario.renamedPatch) {
                const hash = await rev(q);
                record.renamedPatch.push({ ...q, ...(await outcome(() => history.loadRenamedCommitFilePatch(root, hash, q.oldPath, q.path))) });
            }
            results.push(record);
        }
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
    const gitVersion = execFileSync('git', ['--version'], { encoding: 'utf8' }).trim();
    const golden = {
        commit: COMMIT,
        gitVersion,
        baseTime: BASE_TIME,
        paths: { posix: pathCases(posixWt, posixPaths, '/cwd'), win32: pathCases(win32Wt, win32Paths, 'C:\\cwd') },
        parseHistory: historyOutputs.map(([o, f]) => parse(history.parseFileHistory)(o, f)),
        parseBlame: blameOutputs.map(([o, f]) => parse(blame.parseFileBlame)(o, f)),
        scenarios: scenarios.map((s, i) => ({ ...s, ...results[i] })),
    };
    fs.writeFileSync(out, JSON.stringify(golden, null, 1) + '\n');
}
main().catch((err) => { console.error(err); process.exit(1); });
