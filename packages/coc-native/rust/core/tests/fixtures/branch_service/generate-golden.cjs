#!/usr/bin/env node
// Records what forge's pre-port `BranchService` answered for the scenario in
// this file, as golden.json. Run with the pre-port forge build:
//   node generate-golden.cjs <path to packages/forge/dist>
//
// The scenario is a list of steps run in order against real temporary
// repositories: `git` and `write` steps set the repositories up, `op` steps
// call one `BranchService` method and record its (normalised) answer. Both
// replays — `rust/core/tests/branch_service.rs` and
// `packages/coc-native/test/branch-service-boundary.test.ts` — interpret the
// same steps with the same normalisation, so this file is the only place the
// scenario is spelled out.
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

const F = (n) => `{{rev:${n}}}`;

/** The scenario. `repo` defaults to `work`. */
const STEPS = [
    { git: ['init', '--bare', '-b', 'main', '.'], repo: 'origin' },
    { git: ['init', '-b', 'main', '.'] },
    { git: ['init', '-b', 'main', '.'], repo: 'empty' },
    { write: 'a.txt', content: 'one\n' },
    { git: ['add', '.'] },
    { git: ['commit', '-m', 'initial'] },
    { git: ['remote', 'add', 'origin', '{{path:origin}}'] },
    { git: ['push', '-u', 'origin', 'main'] },

    // Pure parse of foreign status output.
    { op: 'parsePorcelainV2BranchStatus', input: { output: '# branch.oid abc\n# branch.head main\n# branch.upstream origin/main\n# branch.ab +2 -1\n' } },
    { op: 'parsePorcelainV2BranchStatus', input: { output: '# branch.oid (initial)\n# branch.head main\n? new.txt\n' } },
    { op: 'parsePorcelainV2BranchStatus', input: { output: '# branch.oid abc\n# branch.head (detached)\n1 .M N... 100644 100644 100644 a a a.txt\n' } },
    { op: 'parsePorcelainV2BranchStatus', input: { output: '' } },

    // Clean reads.
    { op: 'getRepositoryStatus' },
    { op: 'getBranchStatus', input: { hasUncommittedChanges: false } },
    { op: 'getBranchStatus', input: { hasUncommittedChanges: true } },
    { op: 'hasUncommittedChanges' },
    { op: 'getRepoState' },

    // Unborn and non-repositories.
    { op: 'getRepositoryStatus', repo: 'empty' },
    { op: 'getBranchStatus', repo: 'empty', input: { hasUncommittedChanges: false } },
    { op: 'getLocalBranches', repo: 'empty' },
    { op: 'getRepoState', repo: 'empty' },
    { op: 'getRepositoryStatus', repo: 'plain' },
    { op: 'getBranchStatus', repo: 'plain', input: { hasUncommittedChanges: false } },
    { op: 'getLocalBranches', repo: 'plain' },
    { op: 'getLocalBranchCount', repo: 'plain', input: {} },
    { op: 'hasUncommittedChanges', repo: 'plain' },
    { op: 'getRepoState', repo: 'plain' },
    { op: 'switchBranch', repo: 'plain', input: { branchName: 'main' } },
    // Decided in Rust on purpose: the Node text here said "HEAD is detached"; golden.json says "<plain> is not a Git repository".
    { op: 'fetchCurrentBranch', repo: 'plain' },
    { op: 'amendCommitMessage', repo: 'plain', input: { title: '' } },

    // Branch create / switch / rename / delete.
    { op: 'createBranch', input: { branchName: 'feature' } },
    { write: 'b.txt', content: 'bee\n' },
    { git: ['add', '.'] },
    { git: ['commit', '-m', 'feature work'] },
    { op: 'createBranch', input: { branchName: 'feature' } },
    { op: 'createBranch', input: { branchName: 'other', checkout: false } },
    { op: 'getLocalBranches' },
    { op: 'getLocalBranchCount', input: {} },
    { op: 'getLocalBranchCount', input: { searchPattern: 'FEAT' } },
    { op: 'getLocalBranchesPaginated', input: { options: { limit: 1, offset: 1 } } },
    { op: 'getLocalBranchesPaginated', input: { options: { limit: 0 } } },
    { op: 'getLocalBranchesPaginated', input: {} },
    { op: 'searchBranches', input: { searchPattern: 'e', limit: 1 } },
    { op: 'searchBranches', input: { searchPattern: 'zzz' } },
    { op: 'switchBranch', input: { branchName: 'main' } },
    { op: 'switchBranch', input: { branchName: 'nope' } },
    { op: 'switchBranch', input: { branchName: 'new-one', options: { create: true } } },
    { op: 'switchBranch', input: { branchName: 'main', options: { force: true } } },
    { op: 'renameBranch', input: { oldName: 'new-one', newName: 'renamed' } },
    { op: 'renameBranch', input: { oldName: 'missing', newName: 'x' } },
    { op: 'deleteBranch', input: { branchName: 'renamed' } },
    { op: 'deleteBranch', input: { branchName: 'feature' } },
    { op: 'deleteBranch', input: { branchName: 'missing', force: true } },

    // Push, upstreams, fetch, pull.
    { write: 'c.txt', content: 'see\n' },
    { git: ['add', '.'] },
    { git: ['commit', '-m', 'main two'] },
    { op: 'getBranchStatus', input: { hasUncommittedChanges: false } },
    { op: 'push', input: {} },
    { op: 'getRemoteBranches' },
    { op: 'getRemoteBranchCount', input: {} },
    { op: 'getRemoteBranchCount', input: { searchPattern: 'MAIN' } },
    { op: 'getRemoteBranchesPaginated', input: { options: { limit: 5 } } },
    { op: 'getAllBranches' },
    { op: 'switchBranch', input: { branchName: 'feature' } },
    { op: 'push', input: { setUpstream: true } },
    { op: 'getBranchStatus', input: { hasUncommittedChanges: false } },
    { write: 'd.txt', content: 'dee\n' },
    { git: ['add', '.'] },
    { git: ['commit', '-m', 'feature two'] },
    { write: 'e.txt', content: 'eee\n' },
    { git: ['add', '.'] },
    { git: ['commit', '-m', 'feature three'] },
    { op: 'pushUpTo', input: { commitHash: F('HEAD~1') } },
    { op: 'getBranchStatus', input: { hasUncommittedChanges: false } },
    { op: 'getRepositoryStatus' },
    { op: 'fetch', input: {} },
    { op: 'fetch', input: { remote: 'origin' } },
    { op: 'fetch', input: { remote: 'nowhere' } },
    { op: 'fetchCurrentBranch' },
    { op: 'pull', input: {} },
    { op: 'pull', input: { rebase: true } },
    { op: 'pullCurrentBranch', input: {} },
    { op: 'pullCurrentBranch', input: { rebase: true } },
    { op: 'push', input: {} },
    { op: 'switchBranch', input: { branchName: 'other' } },
    { op: 'fetchCurrentBranch' },
    { op: 'pullCurrentBranch', input: {} },
    { git: ['config', '--add', 'branch.other.remote', 'origin'] },
    { git: ['config', '--add', 'branch.other.merge', 'refs/heads/main'] },
    { git: ['config', '--add', 'branch.other.merge', 'refs/heads/feature'] },
    { op: 'fetchCurrentBranch' },
    { git: ['config', '--unset-all', 'branch.other.merge'] },
    { git: ['config', '--add', 'branch.other.merge', 'main'] },
    { op: 'pullCurrentBranch', input: {} },
    { git: ['config', '--unset-all', 'branch.other.merge'] },
    { git: ['config', '--add', 'branch.other.merge', 'refs/heads/bad..name'] },
    { op: 'fetchCurrentBranch' },
    { git: ['config', '--unset-all', 'branch.other.merge'] },
    { git: ['config', '--add', 'branch.other.merge', 'refs/heads/main'] },
    { op: 'fetchCurrentBranch' },
    { op: 'getBranchStatus', input: { hasUncommittedChanges: false } },
    { op: 'pullCurrentBranch', input: {} },

    // Detached HEAD.
    { git: ['checkout', '--detach', 'main'] },
    { op: 'getBranchStatus', input: { hasUncommittedChanges: false } },
    { op: 'getRepositoryStatus' },
    { op: 'getLocalBranches' },
    { op: 'fetchCurrentBranch' },
    { op: 'pullCurrentBranch', input: { rebase: true } },
    { op: 'pushUpTo', input: { commitHash: F('HEAD') } },
    { op: 'push', input: { setUpstream: true } },
    { op: 'switchBranch', input: { branchName: 'main' } },

    // Stash.
    { write: 'a.txt', content: 'one changed\n' },
    { op: 'hasUncommittedChanges' },
    { op: 'getRepositoryStatus' },
    { op: 'getBranchStatus', input: { hasUncommittedChanges: true } },
    { op: 'stashChanges', input: { message: 'saved work' } },
    { op: 'hasUncommittedChanges' },
    { op: 'popStash' },
    { op: 'stashChanges', input: {} },
    { op: 'popStash' },
    { op: 'popStash' },
    { git: ['checkout', '--', 'a.txt'] },

    // Merge and merge conflicts.
    { op: 'mergeBranch', input: { branchName: 'feature' } },
    { op: 'mergeBranch', input: { branchName: 'no-such-branch' } },
    { op: 'mergeContinue' },
    { op: 'mergeAbort' },
    { op: 'createBranch', input: { branchName: 'conflict-a' } },
    { write: 'a.txt', content: 'A side\n' },
    { git: ['commit', '-am', 'conflict a'] },
    { op: 'switchBranch', input: { branchName: 'main' } },
    { write: 'a.txt', content: 'B side\n' },
    { git: ['commit', '-am', 'conflict b'] },
    { op: 'mergeBranch', input: { branchName: 'conflict-a' } },
    { op: 'getRepoState' },
    { op: 'hasUncommittedChanges' },
    { op: 'mergeAbort' },
    { op: 'getRepoState' },
    { op: 'mergeBranch', input: { branchName: 'conflict-a' } },
    { write: 'a.txt', content: 'resolved\n' },
    { git: ['add', 'a.txt'] },
    { op: 'getRepoState' },
    { op: 'mergeContinue' },
    { op: 'getRepoState' },

    // Cherry-pick.
    { git: ['checkout', '-b', 'cp-src', 'main'] },
    { write: 'f.txt', content: 'eff\n' },
    { git: ['add', '.'] },
    { git: ['commit', '-m', 'cp one'] },
    { write: 'g.txt', content: 'gee\n' },
    { git: ['add', '.'] },
    { git: ['commit', '-m', 'cp two'] },
    { write: 'a.txt', content: 'cp conflicting\n' },
    { git: ['commit', '-am', 'cp conflict'] },
    { git: ['checkout', '-b', 'cp-target', 'main'] },
    { write: 'a.txt', content: 'target diverged\n' },
    { git: ['commit', '-am', 'target diverged'] },
    { git: ['checkout', 'main'] },
    { write: 'a.txt', content: 'main diverged\n' },
    { git: ['commit', '-am', 'main diverged'] },
    { op: 'cherryPick', input: { hash: F('cp-src~2') } },
    { op: 'cherryPick', input: { hash: F('cp-src') } },
    { op: 'getRepoState' },
    { git: ['cherry-pick', '--abort'] },
    { op: 'cherryPick', input: { hash: 'deadbeef' } },
    { op: 'cherryPick', input: { hash: F('cp-src~1'), options: {} } },
    { op: 'cherryPick', input: { hash: F('cp-src~1'), options: { targetBranch: 'cp-target' } } },
    { op: 'getBranchStatus', input: { hasUncommittedChanges: false } },
    { op: 'cherryPick', input: { hash: '', options: { targetBranch: 'cp-target', hashes: [F('cp-src~2'), F('cp-src')] } } },
    { op: 'getRepoState' },
    { op: 'cherryPick', input: { hash: '', options: { targetBranch: '  ', hashes: [F('cp-src~2'), F('cp-src~1')] } } },
    { git: ['reset', '--hard', 'HEAD~1'] },
    { op: 'cherryPick', input: { hash: '', options: { targetBranch: 'missing-target', hashes: [F('cp-src~1')] } } },
    { write: 'a.txt', content: 'dirty\n' },
    { op: 'cherryPick', input: { hash: '', options: { targetBranch: 'cp-target', hashes: [F('cp-src~1')] } } },
    { git: ['checkout', '--', 'a.txt'] },
    { git: ['checkout', '--detach', 'HEAD'] },
    { op: 'cherryPick', input: { hash: '', options: { targetBranch: 'cp-target', hashes: [F('cp-src~1')] } } },
    { git: ['checkout', 'main'] },

    // Patch export and apply.
    { op: 'exportCommitPatch', input: { hash: 'zz' } },
    { op: 'exportCommitPatch', input: { hash: '  ' + F('cp-src~2') + ' ' } },
    { op: 'exportCommitPatch', input: { hash: 'abcdef0' } },
    { op: 'exportCommitPatches', input: { hashes: [] } },
    { op: 'exportCommitPatches', input: { hashes: [' ', ''] } },
    { op: 'exportCommitPatches', input: { hashes: [F('cp-src~2'), F('cp-src~1')] } },
    { op: 'exportCommitPatches', input: { hashes: [F('cp-src~2'), 'xyz'] } },
    { git: ['checkout', '-b', 'apply-target', 'main'] },
    { op: 'applyCommitPatch', input: { patchBody: '   ' } },
    { op: 'applyCommitPatch', input: { patchBody: '{{patches:cp-src~2,cp-src~1}}' } },
    { op: 'getRepoState' },
    { op: 'applyCommitPatch', input: { patchBody: '{{patches:cp-src}}' } },
    { op: 'getRepoState' },
    { op: 'applyCommitPatch', input: { patchBody: '{{patches:cp-src}}' } },
    { git: ['am', '--abort'] },
    { git: ['reset', '--hard', 'main'] },
    { write: 'a.txt', content: 'dirty before apply\n' },
    { op: 'applyCommitPatch', input: { patchBody: '{{patches:cp-src~2}}' } },
    { op: 'applyCommitPatch', input: { patchBody: '{{patches:cp-src~2}}', options: { stashAndContinue: true } } },
    { op: 'applyCommitPatch', input: { patchBody: 'not a patch at all', options: { stashAndContinue: true, stashMessage: 'custom' } } },
    { git: ['am', '--abort'], allowFail: true },
    { git: ['stash', 'clear'] },

    // History rewriting.
    { git: ['checkout', '-b', 'rewrite', 'main'] },
    { write: 'h.txt', content: 'aitch\n' },
    { git: ['add', '.'] },
    { git: ['commit', '-m', 'rewrite one'] },
    { write: 'i.txt', content: 'eye\n' },
    { git: ['add', '.'] },
    { git: ['commit', '-m', 'rewrite two'] },
    { write: 'j.txt', content: 'jay\n' },
    { git: ['add', '.'] },
    { git: ['commit', '-m', 'rewrite three'] },
    { op: 'amendCommitMessage', input: { title: '   ' } },
    { op: 'amendCommitMessage', input: { title: 'Amended title' } },
    { op: 'amendCommitMessage', input: { title: 'Amended title', body: 'With a body\nand two lines' } },
    { op: 'rewordCommit', input: { hash: '', title: 'x' } },
    { op: 'rewordCommit', input: { hash: 'HEAD~1', title: '  ' } },
    { op: 'rewordCommit', input: { hash: 'HEAD~1', title: '  Reworded middle  ' } },
    { op: 'rewordCommit', input: { hash: 'no-such-rev', title: 'x' } },
    { op: 'dropCommit', input: { hash: ' ' } },
    { op: 'dropCommit', input: { hash: 'HEAD~1' } },
    { op: 'dropCommit', input: { hash: 'no-such-rev' } },
    { op: 'getRepoState' },
    { op: 'getBranchStatus', input: { hasUncommittedChanges: false } },

    // Autosquash against an upstream.
    { git: ['branch', '--set-upstream-to=main'] },
    { write: 'h.txt', content: 'aitch fixed\n' },
    { git: ['commit', '-am', 'fixup! rewrite one'] },
    { op: 'rebaseAutosquash' },
    { op: 'getBranchStatus', input: { hasUncommittedChanges: false } },
    { git: ['branch', '--unset-upstream'] },
    { op: 'rebaseAutosquash' },

    // Rebase state.
    { op: 'rebaseContinue' },
    { op: 'rebaseAbort' },
    { git: ['checkout', '-b', 'rebase-base', 'main'] },
    { write: 'a.txt', content: 'base side\n' },
    { git: ['commit', '-am', 'rebase base'] },
    { git: ['checkout', '-b', 'rebase-me', 'main'] },
    { write: 'a.txt', content: 'rebase side\n' },
    { git: ['commit', '-am', 'rebase me'] },
    { git: ['rebase', 'rebase-base'], allowFail: true },
    { op: 'getRepoState' },
    { op: 'rebaseContinue' },
    { op: 'rebaseAbort' },
    { op: 'getRepoState' },
    { git: ['rebase', 'rebase-base'], allowFail: true },
    { write: 'a.txt', content: 'rebase resolved\n' },
    { git: ['add', 'a.txt'] },
    { op: 'rebaseContinue' },
    { op: 'getRepoState' },
    { op: 'getLocalBranches' },
];

const plain = (v) => JSON.parse(JSON.stringify(v === undefined ? null : v));

function makeRoots() {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'branch-golden-')));
    const roots = {};
    for (const name of ['work', 'origin', 'empty', 'plain']) {
        roots[name] = path.join(base, name);
        fs.mkdirSync(roots[name]);
    }
    const globalConfig = path.join(base, 'gitconfig');
    fs.writeFileSync(globalConfig, '');
    return { base, roots, globalConfig };
}

function git(cwd, args, allowFail) {
    try {
        return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
        if (allowFail) return '';
        throw new Error(`setup git ${args.join(' ')} failed: ${error.stderr}`);
    }
}

function substitute(value, roots, repo) {
    if (typeof value === 'string') {
        return value
            .replace(/\{\{path:([a-z]+)\}\}/g, (_, name) => roots[name])
            .replace(/\{\{rev:([^}]+)\}\}/g, (_, rev) => git(roots[repo], ['rev-parse', rev]).trim())
            .replace(/\{\{patches:([^}]+)\}\}/g, (_, revs) => revs.split(',').map(rev =>
                git(roots[repo], ['format-patch', '-1', '--stdout', '--no-stat', rev])).join('\n'));
    }
    if (Array.isArray(value)) return value.map(v => substitute(v, roots, repo));
    if (value && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, substitute(v, roots, repo)]));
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
        if (key === 'error' || key === 'message') {
            text = text.split('\n')[0].replace(/\\/g, '/').replace(/(tmp-[a-z-]+-)[A-Za-z0-9]{6}/g, '$1XXXXXX');
        }
        if (key === 'lastCommitDate') text = '<date>';
        if (key === 'patch') text = text.replace(/\n-- \n[^\n]*\n+(?=From |$)/g, '\n-- \n<version>\n');
        return text;
    }
    if (Array.isArray(value)) return value.map(v => normalize(v, roots, key));
    if (value && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, normalize(v, roots, k)]));
    }
    return value;
}

async function callOp(service, branch, op, repoRoot, input) {
    const i = input ?? {};
    switch (op) {
        case 'parsePorcelainV2BranchStatus': return branch.parsePorcelainV2BranchStatus(i.output);
        case 'getRepositoryStatus': return service.getRepositoryStatus(repoRoot);
        case 'getBranchStatus': return service.getBranchStatus(repoRoot, i.hasUncommittedChanges);
        case 'getLocalBranches': return service.getLocalBranches(repoRoot);
        case 'getRemoteBranches': return service.getRemoteBranches(repoRoot);
        case 'getAllBranches': return service.getAllBranches(repoRoot);
        case 'getLocalBranchCount': return service.getLocalBranchCount(repoRoot, i.searchPattern);
        case 'getRemoteBranchCount': return service.getRemoteBranchCount(repoRoot, i.searchPattern);
        case 'getLocalBranchesPaginated': return service.getLocalBranchesPaginated(repoRoot, i.options);
        case 'getRemoteBranchesPaginated': return service.getRemoteBranchesPaginated(repoRoot, i.options);
        case 'searchBranches': return service.searchBranches(repoRoot, i.searchPattern, i.limit);
        case 'switchBranch': return service.switchBranch(repoRoot, i.branchName, i.options);
        case 'createBranch': return service.createBranch(repoRoot, i.branchName, i.checkout);
        case 'deleteBranch': return service.deleteBranch(repoRoot, i.branchName, i.force);
        case 'renameBranch': return service.renameBranch(repoRoot, i.oldName, i.newName);
        case 'mergeBranch': return service.mergeBranch(repoRoot, i.branchName);
        case 'push': return service.push(repoRoot, i.setUpstream);
        case 'pushUpTo': return service.pushUpTo(repoRoot, i.commitHash);
        case 'pull': return service.pull(repoRoot, i.rebase);
        case 'pullCurrentBranch': return service.pullCurrentBranch(repoRoot, i.rebase);
        case 'rebaseAutosquash': return service.rebaseAutosquash(repoRoot);
        case 'fetch': return service.fetch(repoRoot, i.remote);
        case 'fetchCurrentBranch': return service.fetchCurrentBranch(repoRoot);
        case 'stashChanges': return service.stashChanges(repoRoot, i.message);
        case 'cherryPick': return service.cherryPick(repoRoot, i.hash, i.options);
        case 'exportCommitPatch': return service.exportCommitPatch(repoRoot, i.hash);
        case 'exportCommitPatches': return service.exportCommitPatches(repoRoot, i.hashes);
        case 'applyCommitPatch': return service.applyCommitPatch(repoRoot, i.patchBody, i.options);
        case 'popStash': return service.popStash(repoRoot);
        case 'amendCommitMessage': return service.amendCommitMessage(repoRoot, i.title, i.body);
        case 'hasUncommittedChanges': return service.hasUncommittedChanges(repoRoot);
        case 'getRepoState': return service.getRepoState(repoRoot);
        case 'rebaseContinue': return service.rebaseContinue(repoRoot);
        case 'rebaseAbort': return service.rebaseAbort(repoRoot);
        case 'mergeContinue': return service.mergeContinue(repoRoot);
        case 'mergeAbort': return service.mergeAbort(repoRoot);
        case 'rewordCommit': return service.rewordCommit(repoRoot, i.hash, i.title);
        case 'dropCommit': return service.dropCommit(repoRoot, i.hash);
        default: throw new Error(`unknown op ${op}`);
    }
}

async function main() {
    const { base, roots, globalConfig } = makeRoots();
    Object.assign(process.env, ENV, { GIT_CONFIG_GLOBAL: globalConfig });
    const { setLogger, nullLogger } = require(require.resolve('@plusplusoneplusplus/coc-core', { paths: [dist] }));
    setLogger(nullLogger);
    const branch = require(path.resolve(dist, 'git/branch-service.js'));
    const service = new branch.BranchService();
    const steps = [];
    try {
        for (const step of STEPS) {
            const repo = step.repo ?? 'work';
            if (step.git) {
                git(roots[repo], substitute(step.git, roots, repo), step.allowFail);
                steps.push(step);
            } else if (step.write) {
                fs.writeFileSync(path.join(roots[repo], step.write), step.content);
                steps.push(step);
            } else {
                const input = substitute(step.input, roots, repo);
                let expected;
                try {
                    expected = { ok: normalize(plain(await callOp(service, branch, step.op, roots[repo], input)), roots) };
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
    const out = { gitVersion, env: ENV, steps };
    fs.writeFileSync(path.join(__dirname, 'golden.json'), `${JSON.stringify(out, null, 1)}\n`);
    console.log(`wrote ${steps.filter(s => s.op).length} op results`);
}

main().catch((error) => { console.error(error); process.exit(1); });
