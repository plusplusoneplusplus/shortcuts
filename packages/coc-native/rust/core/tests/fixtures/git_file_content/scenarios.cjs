// Scripted repositories and queries shared by generate-golden.cjs and the
// boundary replay. `build` makes every commit hash reproducible (fixed author,
// committer and dates, an empty global config, `core.autocrlf false`).
'use strict';
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const MAX = 10 * 1024 * 1024;
const BASE_TIME = 1704103200;

/** A file body: a string, `{ b64 }` or `{ repeat, count }`. */
function bytesOf(spec) {
    if (typeof spec === 'string') return Buffer.from(spec, 'utf8');
    if (spec.b64 !== undefined) return Buffer.from(spec.b64, 'base64');
    return Buffer.alloc(spec.count, spec.repeat);
}

const b64 = (text) => ({ b64: Buffer.from(text, 'latin1').toString('base64') });
const write = (file, content) => ({ write: file, content });
const rm = (file) => ({ rm: file });
const git = (...args) => ({ git: args });
const commit = (message) => ({ commit: message });
const commitIndex = (message) => ({ commitIndex: message });

const scenarios = [
    {
        name: 'worktree',
        steps: [
            write('a.txt', 'one\n'), write('crlf.txt', 'a\r\nb\r\n'), write('gone.txt', 'g\n'),
            write('old/name.ts', 'export const x = 1;\n'), write('keep.txt', 'k\n'), write('bin.dat', b64('a\0b')),
            write('ws.txt', 'x\n'), write('[g] a b.ts', 'glob\n'), write('ünï/ç 😀.md', 'ünï 😀\n'), write('mixed.dat', 'text\n'),
            write('no-newline.txt', 'no newline'),
            commit('init'),
            write('a.txt', 'two\n'), git('add', 'a.txt'), write('a.txt', 'three\n'),
            write('crlf.txt', 'a\r\nB\r\n'),
            git('rm', '-q', 'gone.txt'),
            git('mv', 'old/name.ts', 'new-name.ts'), write('new-name.ts', 'export const x = 2;\n'),
            write('added.ts', 'new\n'), git('add', 'added.ts'), write('added.ts', 'new2\n'),
            write('untracked.md', 'u\n'),
            write('bin.dat', b64('a\0c')),
            write('mixed.dat', b64('te\0xt')),
            write('ws.txt', '\n\t leading and trailing \t\n\n'), git('add', 'ws.txt'),
            write('[g] a b.ts', 'glob2\n'),
            write('ünï/ç 😀.md', 'ünï 😀 2\n'),
            write('no-newline.txt', '\n\n  padded  \n\n'),
            write('untracked-dir/inner.txt', 'i\n'),
            write('big-untracked.txt', { repeat: 'a', count: MAX + 1 }),
            write('exact.txt', { repeat: 'b', count: MAX }),
            write('big-staged.txt', { repeat: 'c', count: MAX + 1 }), git('add', 'big-staged.txt'),
            git('update-index', '--add', '--cacheinfo', '160000,@rev:HEAD@,vendor/sub'),
            git('update-index', '--add', '--cacheinfo', '120000,@blob:keep.txt@,link.txt'),
            rm('keep.txt'),
            write('invalid-utf8.txt', b64('ok \xff\xfe end\n')),
        ],
        wt: [
            { path: 'a.txt', stage: 'staged' },
            { path: 'a.txt', stage: 'unstaged' },
            { path: 'a.txt', stage: 'untracked' },
            { abs: 'a.txt', stage: 'unstaged' },
            { path: 'crlf.txt', stage: 'unstaged' },
            { path: 'gone.txt', stage: 'staged' },
            { path: 'gone.txt', stage: 'unstaged' },
            { path: 'new-name.ts', stage: 'staged', base: 'old/name.ts' },
            { path: 'new-name.ts', stage: 'unstaged' },
            { path: 'added.ts', stage: 'staged' },
            { path: 'added.ts', stage: 'unstaged' },
            { path: 'untracked.md', stage: 'untracked' },
            { path: 'bin.dat', stage: 'unstaged' },
            { path: 'mixed.dat', stage: 'unstaged' },
            { path: 'ws.txt', stage: 'staged' },
            { path: '[g] a b.ts', stage: 'unstaged' },
            { path: 'ünï/ç 😀.md', stage: 'unstaged' },
            { path: 'no-newline.txt', stage: 'unstaged' },
            { path: 'untracked-dir', stage: 'untracked' },
            { path: 'big-untracked.txt', stage: 'untracked' },
            { path: 'exact.txt', stage: 'untracked' },
            { path: 'big-staged.txt', stage: 'staged' },
            { path: 'big-staged.txt', stage: 'unstaged' },
            { path: 'vendor/sub', stage: 'staged' },
            { path: 'link.txt', stage: 'staged' },
            { path: 'keep.txt', stage: 'unstaged' },
            { path: 'missing.txt', stage: 'unstaged' },
            { path: 'missing.txt', stage: 'staged' },
            { path: 'invalid-utf8.txt', stage: 'untracked' },
        ],
        commit: [], range: [], pr: [],
    },
    {
        name: 'unborn',
        steps: [write('first.txt', 'first\n'), git('add', 'first.txt'), write('first.txt', 'second\n')],
        wt: [
            { path: 'first.txt', stage: 'staged' },
            { path: 'first.txt', stage: 'unstaged' },
        ],
        commit: [{ hash: 'abcdef12', path: 'first.txt' }],
        range: [{ baseRev: 'main', path: 'first.txt' }],
        pr: [],
    },
    {
        name: 'refs',
        steps: [
            write('modified.txt', 'before\r\n'), write('deleted.txt', 'd\n'), write('old.txt', 'rename me\nline2\nline3\nline4\n'),
            write('unchanged.txt', 'u\n'), write('bin.dat', b64('x\0y')), write('big.txt', 'small\n'),
            commit('root'),
            git('branch', 'base'),
            write('modified.txt', 'after\r\n'), rm('deleted.txt'), git('mv', 'old.txt', 'new.txt'),
            write('added.ts', 'no newline'), write('[g] a b.ts', 'glob\n'), write('bin.dat', b64('x\0z')),
            write('big.txt', { repeat: 'd', count: MAX + 1 }),
            commit('changes'),
            git('update-index', '--add', '--cacheinfo', '120000,@blob:unchanged.txt@,link.txt'),
            git('update-index', '--add', '--cacheinfo', '160000,@rev:HEAD@,vendor/sub'),
            commitIndex('links'),
            git('checkout', '-q', '-b', 'side', 'base'), write('side.txt', 'side\n'), commit('side'),
            git('checkout', '-q', 'main'), git('merge', '-q', '--no-ff', '--no-edit', 'side', '-m', 'merge side'),
            write('added.ts', 'dirty'),
        ],
        wt: [],
        commit: [
            { rev: ':/^changes', path: 'modified.txt' },
            { rev: ':/^changes', path: 'deleted.txt' },
            { rev: ':/^changes', path: 'new.txt' },
            { rev: ':/^changes', path: 'added.ts' },
            { rev: ':/^changes', path: '[g] a b.ts' },
            { rev: ':/^changes', path: 'bin.dat' },
            { rev: ':/^changes', path: 'big.txt' },
            { rev: ':/^changes', path: 'unchanged.txt' },
            { rev: ':/^changes', abs: 'modified.txt' },
            { rev: ':/^changes', path: '../x.txt' },
            { rev: ':/^changes', path: '.' },
            { rev: ':/^root', path: 'modified.txt' },
            { rev: ':/^root', path: 'unchanged.txt' },
            { rev: ':/^links', path: 'link.txt' },
            { rev: ':/^links', path: 'vendor/sub' },
            { rev: 'HEAD', path: 'side.txt' },
            { hash: 'zz12', path: 'modified.txt' },
            { hash: 'abc', path: 'modified.txt' },
            { hash: 'deadbeef', path: 'modified.txt' },
        ],
        range: [
            { baseRev: 'base', path: 'modified.txt' },
            { baseRev: 'base', path: 'new.txt' },
            { baseRev: 'base', path: 'added.ts' },
            { baseRev: 'base', path: 'bin.dat' },
            { baseRev: 'base', path: 'big.txt' },
            { baseRev: 'base', path: 'side.txt' },
            { baseRev: 'base', path: 'unchanged.txt' },
            { baseRev: 'base', path: '../x.txt' },
            { baseRev: 'no-such-branch', path: 'modified.txt' },
        ],
        pr: [
            { baseRev: ':/^root', headRev: ':/^changes', path: 'new.txt' },
            { baseRev: ':/^root', headRev: ':/^changes', path: 'modified.txt' },
            { baseRev: ':/^root', headRev: ':/^changes', path: 'unchanged.txt' },
            { baseRev: ':/^root', headRev: ':/^changes', path: '../x.txt' },
            { baseSha: '1'.repeat(40), headSha: '2'.repeat(40), path: 'src/file.ts', provider: { status: 'modified', base: 'base\r\n', head: 'head\r\n' } },
            { baseSha: '1'.repeat(40), headSha: '2'.repeat(40), path: 'src/New.TS', provider: { status: 'added', head: 'added\n' } },
            { baseSha: '1'.repeat(40), headSha: '2'.repeat(40), path: 'src/gone.md', provider: { status: 'deleted', base: 'gone\n' } },
            { baseSha: '1'.repeat(40), headSha: '2'.repeat(40), path: 'src/renamed.ts', provider: { status: 'renamed', originalPath: 'src/orig.ts', base: 'orig\n', head: 'renamed\n' } },
            { baseSha: '1'.repeat(40), headSha: '2'.repeat(40), path: 'img.png', provider: { status: 'modified', base: b64('\x89PNG\0'), head: 'text' } },
            { baseSha: '1'.repeat(40), headSha: '2'.repeat(40), path: 'huge.bin', provider: { status: 'modified', base: { repeat: 'a', count: MAX + 1 }, head: b64('\0') } },
            { baseSha: '1'.repeat(40), headSha: '2'.repeat(40), path: 'utf.txt', provider: { status: 'modified', base: b64('a\xff'), head: 'ünï 😀' } },
            { baseSha: '1'.repeat(40), headSha: '2'.repeat(40), path: 'Makefile', provider: { status: 'modified', base: '', head: 'x' } },
            { baseSha: '1'.repeat(40), headSha: '2'.repeat(40), path: 'src/file.ts', provider: { status: 'modified', noReader: true } },
            { baseSha: '', headSha: '2'.repeat(40), path: 'src/file.ts' },
        ],
    },
    {
        name: 'not-a-repo',
        noRepo: true,
        steps: [write('a.txt', 'a\n')],
        wt: [{ path: 'a.txt', stage: 'staged' }, { path: 'a.txt', stage: 'unstaged' }, { path: 'a.txt', stage: 'untracked' }],
        commit: [{ hash: 'deadbeef', path: 'a.txt' }],
        range: [{ baseRev: 'main', path: 'a.txt' }],
        pr: [],
    },
];

function build(root, scenario) {
    const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(root, '..', 'gitconfig-none') };
    const run = (args, extra = {}) => execFileSync('git', args, { cwd: root, env: { ...env, ...extra }, stdio: 'pipe', encoding: 'utf8' });
    if (!scenario.noRepo) {
        run(['init', '-q', '-b', 'main']);
        for (const [k, v] of [['core.autocrlf', 'false'], ['user.name', 'Dev Tester'], ['user.email', 'dev@example.com'], ['commit.gpgsign', 'false']]) run(['config', k, v]);
    }
    let n = 0;
    const dated = () => {
        const date = `${BASE_TIME + n * 3600} +0200`;
        n++;
        return { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date };
    };
    for (const step of scenario.steps) {
        if (step.write !== undefined) {
            fs.mkdirSync(path.dirname(path.join(root, step.write)), { recursive: true });
            fs.writeFileSync(path.join(root, step.write), bytesOf(step.content));
        } else if (step.rm !== undefined) {
            fs.rmSync(path.join(root, step.rm));
        } else if (step.git) {
            const args = step.git.map((arg) => arg
                .replace(/@rev:([^@]+)@/g, (_, rev) => run(['rev-parse', rev]).trim())
                .replace(/@blob:([^@]+)@/g, (_, file) => run(['hash-object', '-w', file]).trim()));
            run(args, dated());
        } else if (step.commit !== undefined) {
            run(['add', '-A']);
            run(['commit', '-q', '-m', step.commit], dated());
        } else if (step.commitIndex !== undefined) {
            run(['commit', '-q', '-m', step.commitIndex], dated());
        }
    }
    return (args) => run(args).replace(/\r?\n$/, '');
}

/**
 * Replace the temp root in every string (abs paths read `<ROOT>/a/b`) and
 * long strings with `sha256:<hex>:<UTF-16 length>`.
 */
function scrub(value, root) {
    if (typeof value === 'string' && value.length > 4096) {
        return `sha256:${require('crypto').createHash('sha256').update(value, 'utf8').digest('hex')}:${value.length}`;
    }
    if (typeof value === 'string') {
        if (!value.includes(root)) return value;
        return value.split(root).join('<ROOT>').replace(/<ROOT>[^\s'"]*/g, (m) => m.replace(/\\/g, '/'));
    }
    if (Array.isArray(value)) return value.map((v) => scrub(v, root));
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, scrub(v, root)]));
    return value;
}

module.exports = { MAX, BASE_TIME, bytesOf, scenarios, build, scrub };
