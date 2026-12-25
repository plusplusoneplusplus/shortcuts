#!/usr/bin/env node
// Records what forge's pre-port `WorkingTreeService`, `GitRangeService` and
// local patch loaders (`loadRangePatch`, `loadWorkingTreePatch`, ...)
// answered for the scenario in this file, as golden.json. Run with the
// pre-port forge build:
//   node generate-golden.cjs <path to packages/forge/dist>
//
// The scenario is a list of steps run in order against real temporary
// repositories: `git` and `write`/`mkdir`/`rm` steps set the repositories
// up, `op` steps call one method and record its (normalised) answer and the
// error/warn lines it logged. Both replays —
// `rust/core/tests/forge_git_services.rs` and
// `packages/coc-native/test/forge-git-services-boundary.test.ts` — interpret
// the same steps with the same normalisation.
//
// Op names: `wt.<method>` is a `WorkingTreeService` method, `range.<method>`
// a `GitRangeService` method (`input.config` is the constructor argument),
// `patch.<loader>` a local patch loader whose answer is recorded as
// `{ files, contentByPath, content, summary }` (the Map as an object).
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

const W = (rel) => `{{path:work}}/${rel}`;
const row = (rel, stage, status, originalRel) => ({
    filePath: W(rel), stage, status, ...(originalRel ? { originalPath: W(originalRel) } : {}),
});

/** The scenario. `repo` defaults to `work`. */
const STEPS = [
    { git: ['init', '--bare', '-b', 'main', '.'], repo: 'origin' },
    { git: ['init', '-b', 'main', '.'] },
    { git: ['config', 'core.autocrlf', 'false'] },
    { git: ['init', '-b', 'main', '.'], repo: 'empty' },
    { git: ['config', 'core.autocrlf', 'false'], repo: 'empty' },
    { write: 'a.txt', content: 'one\ntwo\nthree\n' },
    { write: 'b.txt', content: 'bee\n' },
    { mkdir: 'src' },
    { write: 'src/c.txt', content: 'see\n' },
    { git: ['add', '.'] },
    { git: ['commit', '-m', 'initial'] },
    { git: ['remote', 'add', 'origin', '{{path:origin}}'] },
    { git: ['push', '-u', 'origin', 'main'] },

    // Non-repositories and an unborn repository.
    { op: 'wt.getAllChanges', repo: 'plain', input: {} },
    { op: 'wt.getAllChanges', repo: 'plain', input: { options: { throwOnError: true } } },
    { op: 'wt.getAllChanges', repo: 'empty', input: {} },
    { write: 'new.txt', content: 'fresh\n', repo: 'empty' },
    { op: 'wt.stageFile', repo: 'empty', input: { filePath: '{{path:empty}}/new.txt' } },
    { op: 'wt.getAllChanges', repo: 'empty', input: { options: { includeStats: true } } },
    { op: 'wt.unstageFile', repo: 'empty', input: { filePath: '{{path:empty}}/new.txt' } },
    { op: 'wt.stageFiles', repo: 'empty', input: { filePaths: ['{{path:empty}}/new.txt'] } },
    { op: 'wt.unstageFiles', repo: 'empty', input: { filePaths: ['{{path:empty}}/new.txt', '{{path:empty}}/nope.txt'] } },
    { op: 'wt.getCommitContext', repo: 'empty', input: {} },
    { op: 'wt.commitChanges', repo: 'empty', input: { message: 'first in empty' } },
    { op: 'wt.getAllChanges', repo: 'empty', input: {} },
    { op: 'wt.commitChanges', repo: 'empty', input: { message: 'again' } },
    { op: 'wt.getCommitContext', repo: 'plain', input: {} },
    { op: 'wt.commitChanges', repo: 'plain', input: { message: 'x' } },
    { op: 'wt.getFileDiff', repo: 'plain', input: { filePath: '{{path:plain}}/x', staged: false } },
    // Rust deliberately reports this failed status read instead of the old success.
    { op: 'wt.discardAll', repo: 'plain', input: {} },
    { op: 'wt.stageFile', repo: 'plain', input: { filePath: '{{path:plain}}/x' } },

    // Clean, then every kind of change.
    { op: 'wt.getAllChanges', input: {} },
    { op: 'wt.getCommitContext', input: {} },
    { op: 'wt.commitChanges', input: { message: 'nothing here' } },
    { op: 'wt.commitChanges', input: { message: '  \r\n ' } },
    { write: 'a.txt', content: 'one\nTWO\nthree\nfour\n' },
    { write: 'b.txt', content: 'bee staged\n' },
    { git: ['add', 'b.txt'] },
    { write: 'b.txt', content: 'bee staged then edited\n' },
    { write: 'added.txt', content: 'added\nfile\n' },
    { git: ['add', 'added.txt'] },
    { git: ['rm', '-q', 'src/c.txt'] },
    { write: 'untracked.txt', content: 'u1\r\nu2\r\n' },
    { mkdir: 'udir' },
    { write: 'udir/inner.txt', content: 'inner\n' },
    { write: 'bin.dat', content: 'bin\u0000ary' },
    { op: 'wt.getAllChanges', input: {} },
    { op: 'wt.getAllChanges', input: { options: { includeStats: true } } },
    { op: 'wt.getFileDiff', input: { filePath: W('a.txt'), staged: false } },
    { op: 'wt.getFileDiff', input: { filePath: W('b.txt'), staged: true } },
    { op: 'wt.getFileDiff', input: { filePath: W('b.txt'), staged: false } },
    { op: 'wt.getFileDiff', input: { filePath: W('missing.txt'), staged: false } },
    { op: 'wt.getCommitContext', input: {} },
    { op: 'patch.loadWorkingTreePatch', input: { scope: 'all' } },
    { op: 'patch.loadWorkingTreePatch', input: { scope: 'staged', options: { maxLines: 3 } } },
    { op: 'patch.loadWorkingTreePatch', input: { scope: 'unstaged', filePath: W('a.txt'), options: { contextLines: 0 } } },
    { op: 'patch.loadWorkingTreePatch', input: { scope: 'unstaged', filePath: 'a.txt', options: { contextLines: 1.7, maxLines: 0 } } },
    { op: 'patch.loadWorkingTreePatch', input: { scope: 'bogus' } },
    { op: 'patch.loadWorkingTreePatch', repo: 'plain', input: { scope: 'all' } },

    // Staging and unstaging.
    { op: 'wt.stageFile', input: { filePath: W('a.txt') } },
    { op: 'wt.stageFile', input: { filePath: W('missing.txt') } },
    { op: 'wt.stageFiles', input: { filePaths: [] } },
    { op: 'wt.stageFiles', input: { filePaths: [W('untracked.txt'), W('missing.txt'), W('bin.dat')] } },
    { op: 'wt.getAllChanges', input: {} },
    { op: 'wt.unstageFile', input: { filePath: W('a.txt') } },
    { op: 'wt.unstageFiles', input: { filePaths: [] } },
    { op: 'wt.unstageFiles', input: { filePaths: [W('untracked.txt'), W('bin.dat')] } },
    { op: 'wt.unstageFiles', input: { filePaths: [W('b.txt'), '{{path:plain}}/outside.txt'] } },
    { op: 'wt.getAllChanges', input: {} },
    { git: ['add', 'b.txt'] },

    // Reverting one row.
    { op: 'wt.revertChange', input: { request: { filePath: W('a.txt'), stage: 'unstaged', expected: [row('a.txt', 'unstaged', 'modified')] } } },
    { op: 'wt.revertChange', input: { request: { filePath: W('a.txt'), stage: 'unstaged', expected: [] } } },
    { write: 'a.txt', content: 'one\nchanged again\n' },
    { op: 'wt.revertChange', input: { request: { filePath: W('a.txt'), stage: 'unstaged', expected: [] } } },
    { op: 'wt.revertChange', input: { request: { filePath: W('a.txt'), stage: 'unstaged', expected: [row('a.txt', 'unstaged', 'modified')] } } },
    { op: 'wt.revertChange', input: { request: { filePath: W('b.txt'), stage: 'staged', expected: [row('b.txt', 'staged', 'modified')] } } },
    { op: 'wt.revertChange', input: { request: { filePath: W('added.txt'), stage: 'staged', expected: [row('added.txt', 'staged', 'added')] } } },
    { op: 'wt.revertChange', input: { request: { filePath: W('src/c.txt'), stage: 'staged', expected: [row('src/c.txt', 'staged', 'deleted')] } } },
    { op: 'wt.revertChange', input: { request: { filePath: W('bin.dat'), stage: 'untracked', expected: [row('bin.dat', 'untracked', 'untracked')] } } },
    { op: 'wt.revertChange', input: { request: { filePath: W('gone.txt'), stage: 'untracked', expected: [] } } },
    { op: 'wt.getAllChanges', input: {} },
    { git: ['mv', 'b.txt', 'renamed-b.txt'] },
    { op: 'wt.getAllChanges', input: {} },
    { op: 'wt.revertChange', input: { request: { filePath: W('renamed-b.txt'), stage: 'staged', expected: [row('renamed-b.txt', 'staged', 'renamed', 'b.txt')] } } },
    { op: 'wt.getAllChanges', input: {} },
    { write: 'ita.txt', content: 'intent\n' },
    { git: ['add', '-N', 'ita.txt'] },
    { op: 'wt.getAllChanges', input: {} },
    { op: 'wt.revertChange', input: { request: { filePath: W('ita.txt'), stage: 'unstaged', expected: [row('ita.txt', 'unstaged', 'added')] } } },
    { op: 'wt.getAllChanges', input: {} },

    // Deleting untracked paths and discarding.
    { op: 'wt.deleteUntrackedFile', input: { filePath: W('ita.txt') } },
    { op: 'wt.deleteUntrackedFile', input: { filePath: W('udir') } },
    { op: 'wt.deleteUntrackedFile', input: { filePath: W('nothing.txt') } },
    { write: 'a.txt', content: 'discard me\n' },
    { op: 'wt.discardChanges', input: { filePath: W('a.txt') } },
    { op: 'wt.discardChanges', input: { filePath: W('missing.txt') } },
    { op: 'wt.getAllChanges', input: {} },
    { write: 'a.txt', content: 'all one\n' },
    { write: 'b.txt', content: 'all two\n' },
    { git: ['add', 'b.txt'] },
    { write: 'staged-new.txt', content: 'staged new\n' },
    { git: ['add', 'staged-new.txt'] },
    { write: 'loose.txt', content: 'loose\n' },
    { mkdir: 'ldir' },
    { write: 'ldir/deep.txt', content: 'deep\n' },
    { op: 'wt.discardAll', input: {} },
    { op: 'wt.getAllChanges', input: {} },
    { op: 'wt.discardAll', input: {} },

    // Commits: staged only, then everything.
    { write: 'a.txt', content: 'commit one\n' },
    { write: 'b.txt', content: 'not staged\n' },
    { git: ['add', 'a.txt'] },
    { op: 'wt.getCommitContext', input: {} },
    { op: 'wt.commitChanges', input: { message: '  Staged only\r\n\r\nbody line\r\n' } },
    { write: 'n1.txt', content: 'n1\n' },
    { op: 'wt.getCommitContext', input: {} },
    { op: 'wt.commitChanges', input: { message: 'Everything' } },
    { op: 'wt.getAllChanges', input: {} },

    // Untracked previews: cut at 8 KiB each, 64 KiB in all.
    { write: 'big/f1.txt', content: 'a'.repeat(9000) },
    { write: 'big/f2.txt', content: 'b'.repeat(8192) },
    { write: 'big/f3.txt', content: 'c'.repeat(8192) },
    { write: 'big/f4.txt', content: 'd'.repeat(8192) },
    { write: 'big/f5.txt', content: 'e'.repeat(8192) },
    { write: 'big/f6.txt', content: 'f'.repeat(8192) },
    { write: 'big/f7.txt', content: 'g'.repeat(8192) },
    { write: 'big/f8.txt', content: 'h'.repeat(8192) },
    { write: 'big/f9.txt', content: 'tail\n' },
    { write: 'big/g0.txt', content: 'after\n' },
    { op: 'wt.getCommitContext', input: {} },
    { rm: 'big' },

    // Merge conflicts.
    { git: ['checkout', '-q', '-b', 'side'] },
    { write: 'a.txt', content: 'side\n' },
    { git: ['commit', '-qam', 'side'] },
    { git: ['checkout', '-q', 'main'] },
    { write: 'a.txt', content: 'main\n' },
    { git: ['commit', '-qam', 'main change'] },
    { git: ['merge', 'side'], allowFail: true },
    { op: 'wt.getAllChanges', input: { options: { includeStats: true } } },
    { op: 'wt.revertChange', input: { request: { filePath: W('a.txt'), stage: 'unstaged', expected: [row('a.txt', 'unstaged', 'conflict')] } } },
    { git: ['merge', '--abort'] },
    { git: ['branch', '-D', 'side'] },

    // Ranges: main is two commits ahead of origin/main.
    { op: 'range.getCurrentBranch', input: {} },
    { op: 'range.getDefaultRemoteBranch', input: {} },
    { op: 'range.getUpstreamBranch', input: {} },
    { op: 'range.resolveBaseRef', input: {} },
    { op: 'range.resolveBaseRef', input: { baseMode: 'upstream' } },
    { op: 'range.detectCommitRange', input: {} },
    { op: 'range.detectCommitRange', input: { options: { baseMode: 'upstream' } } },
    { git: ['push', 'origin', 'main'] },
    { op: 'range.detectCommitRange', input: {} },
    { op: 'range.detectCommitRange', input: { options: { baseMode: 'upstream' } } },
    { git: ['checkout', '-q', '-b', 'feature'] },
    { op: 'range.detectCommitRange', input: { options: { baseMode: 'upstream' } } },
    { write: 'a.txt', content: 'feature a\n' },
    { write: 'zeta.txt', content: 'zeta\n' },
    { write: 'Beta.txt', content: 'beta\n' },
    { write: '_under.txt', content: 'under\n' },
    { write: 'img.bin', content: 'x\u0000y' },
    { git: ['add', '.'] },
    { git: ['commit', '-qm', 'feature one'] },
    { git: ['mv', 'zeta.txt', 'src/zeta-moved.txt'] },
    { git: ['rm', '-q', 'b.txt'] },
    { git: ['commit', '-qm', 'feature two'] },
    { op: 'range.getCurrentBranch', input: {} },
    { op: 'range.getUpstreamBranch', input: {} },
    { op: 'range.getMergeBase', input: { ref1: 'HEAD', ref2: 'origin/main' } },
    { op: 'range.getMergeBase', input: { ref1: 'HEAD', ref2: 'nope' } },
    { op: 'range.countCommitsAhead', input: { baseRef: 'origin/main', headRef: 'HEAD' } },
    { op: 'range.countCommitsAhead', input: { baseRef: 'nope', headRef: 'HEAD' } },
    { op: 'range.getChangedFiles', input: { baseRef: 'origin/main', headRef: 'HEAD' } },
    { op: 'range.getChangedFiles', input: { baseRef: 'nope', headRef: 'HEAD' } },
    { op: 'range.getDiffStats', input: { baseRef: 'origin/main', headRef: 'HEAD' } },
    { op: 'range.resolveBaseRef', input: { baseMode: 'upstream' } },
    { op: 'range.detectCommitRange', input: {} },
    { op: 'range.detectCommitRange', input: { options: { baseMode: 'upstream' } } },
    { op: 'range.detectCommitRange', input: { config: { maxFiles: 2 } } },
    { op: 'range.getFileDiff', input: { baseRef: 'origin/main', headRef: 'HEAD', filePath: 'a.txt' } },
    { op: 'range.getFileDiff', input: { baseRef: 'origin/main', headRef: 'HEAD', filePath: 'src\\zeta-moved.txt' } },
    { op: 'range.getFileDiff', input: { baseRef: 'nope', headRef: 'HEAD', filePath: 'a.txt' } },
    { op: 'range.getFileAtRef', input: { ref: 'origin/main', filePath: 'a.txt' } },
    { op: 'range.getFileAtRef', input: { ref: 'HEAD', filePath: 'src\\zeta-moved.txt' } },
    { op: 'range.getFileAtRef', input: { ref: 'HEAD', filePath: 'missing.txt' } },
    { op: 'range.getFileAtRef', input: { ref: 'nope', filePath: 'a.txt' } },
    { op: 'range.getRangeDiff', input: { baseRef: 'origin/main', headRef: 'HEAD' } },
    { op: 'range.getRangeDiff', input: { baseRef: 'nope', headRef: 'HEAD' } },
    { git: ['push', '-q', '-u', 'origin', 'feature'] },
    { op: 'range.getUpstreamBranch', input: {} },
    { op: 'range.detectCommitRange', input: { options: { baseMode: 'upstream' } } },
    { op: 'range.detectCommitRange', input: { config: { showOnDefaultBranch: true, maxFiles: 0 } } },
    { git: ['checkout', '-q', '--detach', 'HEAD~1'] },
    { op: 'range.getCurrentBranch', input: {} },
    { op: 'range.detectCommitRange', input: {} },
    { op: 'range.detectCommitRange', input: { options: { baseMode: 'upstream' } } },
    { git: ['checkout', '-q', 'feature'] },
    { op: 'range.getCurrentBranch', repo: 'plain', input: {} },
    { op: 'range.getDefaultRemoteBranch', repo: 'plain', input: {} },
    { op: 'range.getUpstreamBranch', repo: 'plain', input: {} },
    { op: 'range.resolveBaseRef', repo: 'plain', input: { baseMode: 'upstream' } },
    { op: 'range.resolveBaseRef', repo: 'plain', input: {} },
    { op: 'range.detectCommitRange', repo: 'plain', input: {} },
    { op: 'range.getCurrentBranch', repo: 'empty', input: {} },
    { op: 'range.getDefaultRemoteBranch', repo: 'empty', input: {} },
    { op: 'range.resolveBaseRef', repo: 'empty', input: { baseMode: 'upstream' } },
    { op: 'range.detectCommitRange', repo: 'empty', input: {} },
    { op: 'range.getDefaultRemoteBranch', repo: 'missing', input: {} },
    { op: 'range.getUpstreamBranch', repo: 'missing', input: {} },
    { op: 'range.detectCommitRange', repo: 'missing', input: {} },

    // Revision patches.
    { op: 'patch.loadRangePatch', input: { base: 'origin/main', head: 'HEAD' } },
    { op: 'patch.loadRangePatch', input: { base: 'origin/main', head: 'HEAD', filePath: 'a.txt', options: { contextLines: 0, maxLines: 4 } } },
    { op: 'patch.loadRangePatch', input: { base: 'nope', head: 'HEAD' } },
    { op: 'patch.loadComparisonPatch', input: { base: 'origin/main', head: 'feature' } },
    { op: 'patch.loadComparisonPatch', input: { base: 'feature', head: 'origin/main', filePath: 'a.txt' } },
    { op: 'patch.loadComparisonPatch', input: { base: 'nope', head: 'feature' } },
    { op: 'patch.loadCommitPatch', input: { commit: 'HEAD' } },
    { op: 'patch.loadCommitPatch', input: { commit: 'HEAD~1', filePath: 'a.txt', options: { maxLines: 2 } } },
    { op: 'patch.loadCommitShowPatch', input: { commit: 'HEAD' } },
    { op: 'patch.loadCommitShowPatch', input: { commit: 'HEAD~1', filePath: '_under.txt' } },
    { op: 'patch.loadCommitShowPatch', input: { commit: 'nope' } },
    { op: 'patch.loadCommitFiles', input: { commit: 'HEAD' } },
    { op: 'patch.loadCommitFiles', input: { commit: 'HEAD~1' } },
    { op: 'patch.loadCommitFiles', input: { commit: 'nope' } },
    { op: 'patch.loadCommitFiles', repo: 'empty', input: { commit: 'HEAD' } },
    { op: 'patch.parseFullDiffAsync', input: { raw: '{{diff:origin/main...HEAD}}' } },
    { op: 'patch.parseFullDiffAsync', input: { raw: '' } },
];

const plain = (v) => JSON.parse(JSON.stringify(v === undefined ? null : v));

function makeRoots() {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'git-services-golden-')));
    const roots = {};
    for (const name of ['work', 'origin', 'empty', 'plain']) {
        roots[name] = path.join(base, name);
        fs.mkdirSync(roots[name]);
    }
    roots.missing = path.join(base, 'missing');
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
            .replace(/\{\{diff:([^}]+)\}\}/g, (_, range) => git(roots[repo], ['diff', '--no-color', range]));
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
        if (key === 'filePath' || key === 'originalPath' || key === 'repositoryRoot') text = text.replace(/\\/g, '/');
        if (key === 'error' || key === 'message' || key === 'errors') {
            text = text.split('\n')[0].replace(/\\/g, '/');
        }
        return text;
    }
    if (Array.isArray(value)) return value.map(v => normalize(v, roots, key));
    if (value && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, normalize(v, roots, k)]));
    }
    return value;
}

function patchAnswer(result) {
    return {
        files: result.files,
        contentByPath: Object.fromEntries(result.contentByPath),
        content: result.content,
        summary: result.summary,
    };
}

async function callOp(forge, op, repoRoot, input) {
    const i = input ?? {};
    const [family, method] = op.split('.');
    if (family === 'wt') {
        const service = new forge.WorkingTreeService();
        switch (method) {
            case 'getAllChanges': return service.getAllChanges(repoRoot, i.options);
            case 'stageFile': return service.stageFile(repoRoot, i.filePath);
            case 'stageFiles': return service.stageFiles(repoRoot, i.filePaths);
            case 'unstageFile': return service.unstageFile(repoRoot, i.filePath);
            case 'unstageFiles': return service.unstageFiles(repoRoot, i.filePaths);
            case 'discardChanges': return service.discardChanges(repoRoot, i.filePath);
            case 'discardAll': return service.discardAll(repoRoot);
            case 'getFileDiff': return service.getFileDiff(repoRoot, i.filePath, i.staged);
            case 'deleteUntrackedFile': return service.deleteUntrackedFile(repoRoot, i.filePath);
            case 'revertChange': return service.revertChange(repoRoot, i.request);
            case 'getCommitContext': return service.getCommitContext(repoRoot);
            case 'commitChanges': return service.commitChanges(repoRoot, i.message);
        }
    }
    if (family === 'range') {
        const service = new forge.GitRangeService(i.config);
        switch (method) {
            case 'getCurrentBranch': return service.getCurrentBranch(repoRoot);
            case 'getDefaultRemoteBranch': return service.getDefaultRemoteBranch(repoRoot);
            case 'getUpstreamBranch': return service.getUpstreamBranch(repoRoot);
            case 'getMergeBase': return service.getMergeBase(repoRoot, i.ref1, i.ref2);
            case 'countCommitsAhead': return service.countCommitsAhead(repoRoot, i.baseRef, i.headRef);
            case 'getChangedFiles': return service.getChangedFiles(repoRoot, i.baseRef, i.headRef);
            case 'getDiffStats': return service.getDiffStats(repoRoot, i.baseRef, i.headRef);
            case 'resolveBaseRef': return service.resolveBaseRef(repoRoot, i.baseMode);
            case 'detectCommitRange': return service.detectCommitRange(repoRoot, i.options);
            case 'getFileDiff': return service.getFileDiff(repoRoot, i.baseRef, i.headRef, i.filePath);
            case 'getFileAtRef': return service.getFileAtRef(repoRoot, i.ref, i.filePath);
            case 'getRangeDiff': return service.getRangeDiff(repoRoot, i.baseRef, i.headRef);
        }
    }
    if (family === 'patch') {
        switch (method) {
            case 'loadRangePatch': return patchAnswer(await forge.loadRangePatch(repoRoot, i.base, i.head, i.filePath, i.options));
            case 'loadComparisonPatch': return patchAnswer(await forge.loadComparisonPatch(repoRoot, i.base, i.head, i.filePath, i.options));
            case 'loadCommitPatch': return patchAnswer(await require(path.resolve(dist, 'diff/local-patch.js')).loadCommitPatch(repoRoot, i.commit, i.filePath, i.options));
            case 'loadCommitShowPatch': return patchAnswer(await forge.loadCommitShowPatch(repoRoot, i.commit, i.filePath, i.options));
            case 'loadWorkingTreePatch': return patchAnswer(await forge.loadWorkingTreePatch(repoRoot, i.scope, i.filePath, i.options));
            case 'loadCommitFiles': return forge.loadCommitFiles(repoRoot, i.commit);
            case 'parseFullDiffAsync': {
                const parsed = await forge.parseFullDiffAsync(i.raw);
                return { files: parsed.files, contentByPath: Object.fromEntries(parsed.contentByPath) };
            }
        }
    }
    throw new Error(`unknown op ${op}`);
}

async function main() {
    const { base, roots, globalConfig } = makeRoots();
    Object.assign(process.env, ENV, { GIT_CONFIG_GLOBAL: globalConfig });
    const core = require(require.resolve('@plusplusoneplusplus/coc-core', { paths: [dist] }));
    let logs = [];
    const record = (level) => (category, message, error) => {
        logs.push(error ? [level, category, message, error.message] : [level, category, message]);
    };
    core.setLogger({ debug() {}, info() {}, warn: record('warn'), error: record('error') });
    const forge = require(path.resolve(dist, 'index.js'));
    const steps = [];
    try {
        for (const step of STEPS) {
            const repo = step.repo ?? 'work';
            const at = (rel) => path.join(roots[repo], rel);
            if (step.git) {
                git(roots[repo], substitute(step.git, roots, repo), step.allowFail);
                steps.push(step);
            } else if (step.write) {
                fs.mkdirSync(path.dirname(at(step.write)), { recursive: true });
                fs.writeFileSync(at(step.write), step.content);
                steps.push(step);
            } else if (step.mkdir) {
                fs.mkdirSync(at(step.mkdir), { recursive: true });
                steps.push(step);
            } else if (step.rm) {
                fs.rmSync(at(step.rm), { recursive: true, force: true });
                steps.push(step);
            } else {
                const input = substitute(step.input, roots, repo);
                let expected;
                logs = [];
                try {
                    expected = { ok: normalize(plain(await callOp(forge, step.op, roots[repo], input)), roots) };
                } catch (error) {
                    expected = { throws: normalize(String(error.message), roots, 'error') };
                }
                expected.logs = normalize(logs, roots, 'message');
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
