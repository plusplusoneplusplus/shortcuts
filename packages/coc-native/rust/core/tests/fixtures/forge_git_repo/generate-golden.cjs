#!/usr/bin/env node
// Records what forge's pre-port `git/exec`, `remote`, `git-history`,
// `worktrees`, `pull-request-git` and `git-ops-store` answered for the
// scenario in this file, as golden.json. Run with the pre-port forge build:
//   node generate-golden.cjs <path to packages/forge/dist>
//
// The scenario is a list of steps run in order against real temporary
// repositories: `git` and `write` steps set them up, `op` steps call one
// function and record its (normalised) answer. Both replays —
// `rust/core/tests/forge_git_repo.rs` and
// `packages/coc-native/test/forge-git-repo-boundary.test.ts` — interpret the
// same steps with the same normalisation.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const dist = process.argv[2];
if (!dist) throw new Error('usage: generate-golden.cjs <forge dist dir>');

// Fixed identity, dates and config isolation, so hashes are reproducible.
const ENV = {
    GIT_AUTHOR_NAME: 'Golden Tester',
    GIT_AUTHOR_EMAIL: 'golden@example.com',
    GIT_COMMITTER_NAME: 'Golden Tester',
    GIT_COMMITTER_EMAIL: 'golden@example.com',
    GIT_AUTHOR_DATE: '2020-01-01T00:00:00Z',
    GIT_COMMITTER_DATE: '2020-01-01T00:00:00Z',
    GIT_CONFIG_NOSYSTEM: '1',
    LC_ALL: 'C',
    LANG: 'C',
};

/** The global config every replay writes: no CRLF conversion on Windows. */
const GLOBAL_CONFIG = '[core]\n\tautocrlf = false\n[init]\n\tdefaultBranch = main\n';

const ROOTS = ['work', 'origin', 'empty', 'plain', 'other', 'data', 'wt1', 'wt2'];

const STEPS = [
    { git: ['init', '--bare', '-b', 'main', '.'], repo: 'origin' },
    { git: ['init', '-b', 'main', '.'] },
    { git: ['init', '-b', 'main', '.'], repo: 'empty' },
    { git: ['init', '-b', 'main', '.'], repo: 'other' },
    { git: ['remote', 'add', 'upstream', 'https://example.com/acme/other.git'], repo: 'other' },
    { write: 'a.txt', content: 'one\n' },
    { git: ['add', '.'] },
    { git: ['commit', '-m', 'initial'] },
    { git: ['remote', 'add', 'origin', '{{path:origin}}'] },
    { git: ['push', '-u', 'origin', 'main'] },
    { git: ['remote', 'set-head', 'origin', 'main'] },

    // execGitAsync
    { op: 'exec', input: { args: ['rev-parse', 'HEAD'] } },
    { op: 'exec', input: { args: ['log', '-1', '--format=%s%n%an'] } },
    { op: 'exec', input: { args: ['rev-parse', 'no-such-ref'] } },
    { op: 'exec', repo: 'plain', input: { args: ['status'] } },
    { op: 'exec', input: { args: ['var', 'GIT_AUTHOR_IDENT'], options: { env: { GIT_AUTHOR_NAME: 'Env Override', GIT_AUTHOR_DATE: '2021-02-03T04:05:06Z' } } } },
    { op: 'exec', input: { args: ['cat-file', '-p', 'HEAD'], options: { maxBuffer: 10 } } },
    { op: 'exec', input: { args: ['rev-parse', '--show-toplevel'], options: { cwd: '{{path:plain}}' } } },
    { op: 'exec', input: { args: ['ls-files'], options: { timeout: 20000.7, maxBuffer: -1 } } },
    { write: 'b.txt', content: 'bee\n' },
    { op: 'exec', input: { args: ['status', '--porcelain'] } },

    // readGitBlob
    { op: 'readBlob', input: { sha: '{{blob:HEAD:a.txt}}', maxBytes: 100 } },
    { op: 'readBlob', input: { sha: '{{blob:HEAD:a.txt}}', maxBytes: 4 } },
    { op: 'readBlob', input: { sha: '{{blob:HEAD:a.txt}}', maxBytes: 3 } },
    { op: 'readBlob', input: { sha: '{{blob:HEAD:a.txt}}', maxBytes: 100, timeout: 0 } },
    { op: 'readBlob', input: { sha: '0123456789012345678901234567890123456789', maxBytes: 100 } },
    { op: 'readBlob', input: { sha: '{{blob:HEAD:a.txt}}', maxBytes: 1.5 } },
    { op: 'readBlob', input: { sha: '{{blob:HEAD:a.txt}}', maxBytes: 10, timeout: -1 } },

    // Remotes
    { op: 'getRemoteUrl' },
    { op: 'getRemoteUrl', input: { remote: 'nope' } },
    { op: 'getRemoteUrl', repo: 'plain' },
    { op: 'getRemoteUrl', repo: 'other', input: { remote: 'upstream' } },
    { op: 'detectRemoteUrl' },
    { op: 'detectRemoteUrl', repo: 'other' },
    { op: 'detectRemoteUrl', repo: 'empty' },
    { op: 'detectRemoteUrl', repo: 'plain' },

    // History
    { write: 'c.txt', content: 'see\n' },
    { git: ['add', 'c.txt'] },
    { git: ['commit', '-m', 'second (with parens)', '-m', 'body line'] },
    { op: 'loadGitHistory', input: { options: { maxCount: 10, skip: 0 } } },
    { op: 'loadGitHistory', input: { options: { maxCount: 1, skip: 1, includeDetails: true } } },
    { op: 'loadGitHistory', input: { options: { maxCount: 10, skip: 0, search: '(with' }, fixedSearch: true } },
    { op: 'loadGitHistory', input: { options: { maxCount: 1, skip: 0, includeDetails: true }, rev: '{{rev:HEAD}}' } },
    { op: 'loadGitHistory', input: { options: { maxCount: 1, skip: 0 }, rev: '0123456789012345678901234567890123456789' } },
    { op: 'loadGitHistory', repo: 'empty', input: { options: { maxCount: 5, skip: 0 } } },
    { op: 'loadGitHistory', repo: 'plain', input: { options: { maxCount: 5, skip: 0 } } },

    // Worktrees and submodules
    { op: 'worktreeExecutionPath', input: { path: '{{path:wt1}}/tree' } },
    { op: 'addWorktree', input: { path: '{{path:wt1}}/tree', base: 'main', branch: 'wt-branch' } },
    { op: 'exec', input: { args: ['worktree', 'list', '--porcelain'] } },
    { op: 'addWorktree', input: { path: '{{path:wt2}}/tree', base: 'HEAD~1', detach: true } },
    { op: 'addWorktree', input: { path: '{{path:wt1}}/tree', base: 'main', branch: 'again' } },
    { write: '../wt1/tree/dirty.txt', content: 'x\n' },
    { op: 'removeWorktree', input: { path: '{{path:wt1}}/tree' } },
    { op: 'removeWorktree', input: { path: '{{path:wt1}}/tree', force: true } },
    { op: 'removeWorktree', input: { path: '{{path:wt2}}/tree', force: true } },
    { op: 'updateSubmodules' },
    { write: '.gitmodules', content: '' },
    { op: 'updateSubmodules' },
    { write: '.gitmodules', content: '[submodule "missing"]\n\tpath = missing\n\turl = {{path:plain}}/none\n' },
    { git: ['update-index', '--add', '--cacheinfo', '160000,0123456789012345678901234567890123456789,missing'] },
    { op: 'updateSubmodules' },
    { git: ['rm', '--cached', '-q', 'missing'] },
    { git: ['clean', '-fdq'] },
    { git: ['checkout', '--', '.'] },

    // Pull request git
    { op: 'pr.remoteUrl' },
    { op: 'pr.remoteUrl', repo: 'other' },
    { op: 'pr.defaultBranch' },
    { op: 'pr.defaultBranch', repo: 'other' },
    { op: 'pr.commitsInRange', input: { args: ['origin/main..HEAD'] } },
    { op: 'pr.commitsInRange', input: { args: ['nope..HEAD'] } },
    { op: 'pr.resolveCommit', input: { args: ['HEAD~1'] } },
    { op: 'pr.resolveCommit', input: { args: ['nope'] } },
    { op: 'pr.orderCommits', input: { args: [['{{rev:HEAD}}', '{{rev:HEAD~1}}']] } },
    { op: 'pr.refExists', input: { args: ['main'] } },
    { op: 'pr.refExists', input: { args: ['nope'] } },
    { op: 'pr.fetchBranch', input: { args: ['main'] } },
    { op: 'pr.fetchBranch', input: { args: ['nope'] } },
    { op: 'pr.shortSha', input: { args: ['{{rev:HEAD}}'] } },
    { op: 'pr.commitSubject', input: { args: ['HEAD'] } },
    { op: 'pr.currentBranch' },
    { op: 'pr.headSha' },
    { op: 'pr.status' },
    { op: 'pr.remoteBranchSha', input: { args: ['main'] } },
    { op: 'pr.remoteBranchSha', input: { args: ['nope'] } },
    { op: 'pr.pushBranch', input: { args: ['main'] } },
    { op: 'pr.pushBranch', input: { args: ['main'] } },
    { op: 'pr.remoteBranchSha', input: { args: ['main'] } },
    { op: 'pr.createBranch', input: { args: ['side', 'HEAD~1'] } },
    { op: 'pr.createBranch', input: { args: ['side', 'HEAD'] } },
    { op: 'pr.pickCommitsInMemory', input: { args: ['main', []] } },
    { git: ['checkout', '-q', 'side'] },
    { write: 'd.txt', content: 'dee\n' },
    { git: ['add', 'd.txt'] },
    { git: ['commit', '-m', 'side work'] },
    { write: 'a.txt', content: 'side change\n' },
    { git: ['commit', '-am', 'side conflict'] },
    { git: ['checkout', '-q', 'main'] },
    { write: 'a.txt', content: 'main change\n' },
    { git: ['commit', '-am', 'main conflict'] },
    { git: ['push', '-q', 'origin', 'main'] },
    { op: 'pr.pickCommitsInMemory', input: { args: ['main', ['{{rev:side~1}}']] } },
    { op: 'pr.pickCommitsInMemory', input: { args: ['main', ['{{rev:side~1}}', '{{rev:side}}']] } },
    { op: 'pr.pickCommitsInMemory', input: { args: ['main', ['{{rev:main}}']] } },
    { op: 'pr.pickCommitsInMemory', input: { args: ['main', ['nope']] } },
    { op: 'pr.addWorktree', input: { args: ['pr-branch', '{{path:wt1}}/pr', 'main'] } },
    { op: 'pr.addWorktree', input: { args: ['pr-branch', '{{path:wt2}}/pr', 'main'] } },
    { op: 'pr.cherryPick', repo: 'wt1', sub: 'pr', input: { args: ['{{rev:side~1}}'] } },
    { op: 'pr.cherryPick', repo: 'wt1', sub: 'pr', input: { args: ['{{rev:side}}'] } },
    { op: 'pr.status', repo: 'wt1', sub: 'pr' },
    { op: 'pr.skipCherryPick', repo: 'wt1', sub: 'pr' },
    { op: 'pr.abortCherryPick', repo: 'wt1', sub: 'pr' },
    { op: 'pr.rebase', repo: 'wt1', sub: 'pr', input: { args: ['main'] } },
    { op: 'pr.abortRebase', repo: 'wt1', sub: 'pr' },
    { op: 'pr.removeWorktree', input: { args: ['{{path:wt1}}/pr'] } },
    { op: 'pr.deleteBranch', input: { args: ['pr-branch'] } },
    { op: 'pr.deleteBranch', input: { args: ['pr-branch'] } },
    { git: ['reset', '-q', '--hard', 'HEAD~1'] },
    { op: 'pr.pushBranch', input: { args: ['main'] } },
    { op: 'pr.pushBranch', repo: 'plain', input: { args: ['main'] } },

    // Git ops store
    { op: 'ops.getLatest', input: { args: ['ws1'] } },
    { op: 'ops.create', input: { args: [{ id: 'j1', workspaceId: 'ws1', op: 'pull', status: 'running', startedAt: '2024-01-01T00:00:00.000Z', pid: 42 }] } },
    { op: 'ops.create', input: { args: [{ id: 'j2', workspaceId: 'ws1', op: 'push', status: 'success', startedAt: '2024-01-01T00:00:01.000Z', output: 'done', metadata: { kind: 'patch-transfer', targetWorkspace: { id: 'ws1' }, targetBranch: null } }] } },
    { op: 'ops.update', input: { args: ['ws1', 'j2', { error: 'late', status: 'failed' }], undefinedKeys: ['output'] } },
    { op: 'ops.update', input: { args: ['ws1', 'missing', { status: 'failed' }] } },
    { op: 'ops.getById', input: { args: ['ws1', 'j1'] } },
    { op: 'ops.getById', input: { args: ['ws1', 'nope'] } },
    { op: 'ops.getLatest', input: { args: ['ws1'] } },
    { op: 'ops.getLatest', input: { args: ['ws1', 'pull'] } },
    { op: 'ops.getLatest', input: { args: ['ws1', ''] } },
    { op: 'ops.getRunning', input: { args: ['ws1'] } },
    { op: 'ops.getRunning', input: { args: ['ws1', 'push'] } },
    { op: 'opsFile', input: { workspace: 'ws1' } },
    { op: 'ops.create', input: { args: [{ id: 'k1', workspaceId: 'ws2', op: 'fetch', status: 'success', startedAt: 't1' }] } },
    { op: 'ops.create', input: { args: [{ id: 'k2', workspaceId: 'ws2', op: 'fetch', status: 'running', startedAt: 't2' }] } },
    { op: 'ops.create', input: { args: [{ id: 'k3', workspaceId: 'ws2', op: 'fetch', status: 'failed', startedAt: 't3' }] } },
    { op: 'ops.create', input: { args: [{ id: 'k4', workspaceId: 'ws2', op: 'fetch', status: 'running', startedAt: 't4' }] } },
    { op: 'ops.create', input: { args: [{ id: 'k5', workspaceId: 'ws2', op: 'fetch', status: 'success', startedAt: 't5' }] } },
    { op: 'opsFile', input: { workspace: 'ws2' } },
    { write: '../data/repos/ws3/git-ops.json', content: 'not json' },
    { op: 'ops.getRunning', input: { args: ['ws3'] } },
    { op: 'ops.markStaleRunningJobs' },
    { op: 'opsFile', input: { workspace: 'ws1' } },
    { op: 'opsFile', input: { workspace: 'ws2' } },
    { op: 'ops.markStaleRunningJobs' },
];

const plain = (v) => JSON.parse(JSON.stringify(v === undefined ? null : v));

function git(cwd, args, allowFail) {
    try {
        return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
        if (allowFail) return '';
        throw new Error(`setup git ${args.join(' ')} failed: ${error.stderr}`);
    }
}

function substitute(value, roots, cwd) {
    if (typeof value === 'string') {
        return value
            .replace(/\{\{path:([a-z0-9]+)\}\}/g, (_, name) => roots[name])
            .replace(/\{\{rev:([^}]+)\}\}/g, (_, rev) => git(cwd, ['rev-parse', rev]).trim())
            .replace(/\{\{blob:([^}]+)\}\}/g, (_, spec) => git(cwd, ['rev-parse', spec]).trim());
    }
    if (Array.isArray(value)) return value.map(v => substitute(v, roots, cwd));
    if (value && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, substitute(v, roots, cwd)]));
    }
    return value;
}

/** Shared with both replays: see `normalize` there. */
function normalize(value, roots, key) {
    if (typeof value === 'string') {
        let text = value;
        for (const [name, root] of Object.entries(roots)) {
            for (const spelling of [root, root.replace(/\\/g, '/')]) {
                text = text.split(spelling).join(`<${name}>`);
            }
        }
        if (key === 'error') text = text.split('\n')[0].replace(/\\/g, '/');
        if (key === 'relativeDate') text = '<date>';
        if (key === 'date' && text.endsWith('+00:00')) text = `${text.slice(0, -6)}Z`;
        return text;
    }
    if (Array.isArray(value)) return value.map(v => normalize(v, roots, key));
    if (value && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, normalize(v, roots, k)]));
    }
    return value;
}

async function callOp(m, op, repoRoot, roots, input) {
    const i = input ?? {};
    const args = i.args ?? [];
    if (op.startsWith('pr.')) return m.pr.pullRequestGit[op.slice(3)](repoRoot, ...args);
    if (op.startsWith('ops.')) {
        const store = new m.ops.GitOpsStore({ dataDir: roots.data, maxJobsPerWorkspace: 3 });
        // A patch key set to `undefined` (JSON cannot spell it in the step).
        for (const key of i.undefinedKeys ?? []) args[2] = { [key]: undefined, ...args[2] };
        return store[op.slice(4)](...args);
    }
    switch (op) {
        case 'exec': return m.exec.execGitAsync(i.args, repoRoot, i.options);
        case 'readBlob': return (await m.exec.readGitBlob(repoRoot, i.sha, { maxBytes: i.maxBytes, timeout: i.timeout })).toString('utf8');
        case 'getRemoteUrl': return i.remote === undefined ? m.remote.getRemoteUrl(repoRoot) : m.remote.getRemoteUrl(repoRoot, i.remote);
        case 'detectRemoteUrl': return m.remote.detectRemoteUrl(repoRoot);
        case 'loadGitHistory': return m.history.loadGitHistory(repoRoot, i.options, i.rev, i.fixedSearch);
        case 'worktreeExecutionPath': return m.worktrees.worktreeExecutionPath(repoRoot, i.path);
        case 'addWorktree': return m.worktrees.addWorktree(repoRoot, i.detach ? { path: i.path, base: i.base, detach: true } : { path: i.path, base: i.base, branch: i.branch });
        case 'removeWorktree': return m.worktrees.removeWorktree(repoRoot, i.path, { force: i.force });
        case 'updateSubmodules': return m.worktrees.updateSubmodules(repoRoot);
        case 'opsFile': return fs.readFileSync(path.join(roots.data, 'repos', i.workspace, 'git-ops.json'), 'utf8')
            // `markStaleRunningJobs` stamps the current time.
            .replace(/"finishedAt": "[^"]*"/g, '"finishedAt": "<now>"');
        default: throw new Error(`unknown op ${op}`);
    }
}

async function main() {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'repo-golden-')));
    const roots = {};
    for (const name of ROOTS) {
        roots[name] = path.join(base, name);
        fs.mkdirSync(roots[name]);
    }
    const globalConfig = path.join(base, 'gitconfig');
    fs.writeFileSync(globalConfig, GLOBAL_CONFIG);
    Object.assign(process.env, ENV, { GIT_CONFIG_GLOBAL: globalConfig });
    const { setLogger, nullLogger } = require(require.resolve('@plusplusoneplusplus/coc-core', { paths: [dist] }));
    setLogger(nullLogger);
    const m = {
        exec: require(path.resolve(dist, 'git/exec.js')),
        remote: require(path.resolve(dist, 'git/remote.js')),
        history: require(path.resolve(dist, 'git/git-history.js')),
        worktrees: require(path.resolve(dist, 'git/worktrees.js')),
        pr: require(path.resolve(dist, 'git/pull-request-git.js')),
        ops: require(path.resolve(dist, 'git/git-ops-store.js')),
    };
    const steps = [];
    try {
        for (const step of STEPS) {
            const repo = step.repo ?? 'work';
            const cwd = step.sub ? path.join(roots[repo], step.sub) : roots[repo];
            if (step.git) {
                git(cwd, substitute(step.git, roots, cwd), step.allowFail);
                steps.push(step);
            } else if (step.write) {
                const file = path.join(cwd, step.write);
                fs.mkdirSync(path.dirname(file), { recursive: true });
                fs.writeFileSync(file, substitute(step.content, roots, cwd));
                steps.push(step);
            } else {
                const input = substitute(step.input, roots, cwd);
                let expected;
                try {
                    expected = { ok: normalize(plain(await callOp(m, step.op, cwd, roots, input)), roots) };
                } catch (error) {
                    expected = { throws: normalize(String(error.message), roots, 'error') };
                }
                steps.push({ ...step, expected });
            }
        }
    } finally {
        fs.rmSync(base, { recursive: true, force: true });
    }
    const gitVersion = git(os.tmpdir(), ['--version']).trim();
    const out = { gitVersion, env: ENV, globalConfig: GLOBAL_CONFIG, roots: ROOTS, steps };
    fs.writeFileSync(path.join(__dirname, 'golden.json'), `${JSON.stringify(out, null, 1)}\n`);
    console.log(`wrote ${steps.filter(s => s.op).length} op results`);
}

main().catch((error) => { console.error(error); process.exit(1); });
