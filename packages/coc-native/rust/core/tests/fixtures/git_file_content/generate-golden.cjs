#!/usr/bin/env node
// Records what coc's pre-port full-text diff content answered, as golden.json:
// `loadWorkingTreeFileContent` (`packages/coc/src/server/git/working-tree-file-content.ts`),
// `loadCommitFileDiffContent`, `loadBranchRangeFileDiffContent`
// (`ref-file-content.ts`) and `loadPullRequestFileContent`
// (`pull-request-file-content.ts`) at commit 580e969f3a, before the Rust port.
// Run from inside the repository:
//   node generate-golden.cjs golden.json [commit]
// The sources are read with `git show <commit>:…`, transpiled with the repo's
// esbuild and run unmodified over the scripted repositories of scenarios.cjs.
// `execGitAsync` is the plain `git <args>` it always was (one trailing line
// ending removed, failures `git <args> failed: <stderr>`), `readGitBlob` is
// `git cat-file blob`, and the path helpers are the `path`-module rules they
// were before git_file_history took them over.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { scenarios, build, scrub, bytesOf, BASE_TIME } = require('./scenarios.cjs');

const out = path.resolve(process.argv[2] || 'golden.json');
const COMMIT = process.argv[3] || '580e969f3a';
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
class NotFound extends Error {}
class NativeAddonLoadError extends Error {}
const errors = {
    badRequest: (message) => new BadRequest(message),
    notFound: (resource) => Object.assign(new NotFound(`${resource} not found`), { resource }),
};

function execGitAsync(args, cwd) {
    const result = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 50 * 1024 * 1024 });
    if (result.status !== 0) return Promise.reject(new Error(`git ${args.join(' ')} failed: ${(result.stderr || '').trim()}`));
    return Promise.resolve(result.stdout.replace(/\r?\n$/, ''));
}
function readGitBlob(cwd, sha, options) {
    const result = spawnSync('git', ['cat-file', 'blob', sha], { cwd, maxBuffer: 64 * 1024 * 1024 });
    if (result.status !== 0) return Promise.reject(new Error(`git cat-file blob ${sha} failed: ${String(result.stderr).trim()}`));
    if (result.stdout.length > options.maxBytes) return Promise.reject(Object.assign(new Error(`Git blob exceeds ${options.maxBytes} bytes`), { code: 'GIT_BLOB_TOO_LARGE' }));
    return Promise.resolve(result.stdout);
}
function toRepoRelative(root, abs) {
    return path.relative(root, abs).split(path.sep).join('/');
}
function resolveWorkingTreePath(root, filePath) {
    const abs = path.isAbsolute(filePath) ? path.normalize(filePath) : path.join(root, filePath);
    const rel = path.relative(root, abs);
    return !rel || rel.startsWith('..') || path.isAbsolute(rel) ? null : abs;
}
let providerFiles = [];
const native = {
    execGitAsync, readGitBlob, toRepoRelative, resolveWorkingTreePath, NativeAddonLoadError,
    parseFullDiffAsync: async () => ({ files: providerFiles }),
};

const deps = { '@plusplusoneplusplus/coc-native': native, '../errors': errors };
const cacheMod = load('git-cache.ts', deps);
const wt = load('working-tree-file-content.ts', { ...deps, './git-cache': cacheMod });
const ref = load('ref-file-content.ts', { ...deps, './git-cache': cacheMod, './working-tree-file-content': wt });
const pr = load('pull-request-file-content.ts', { ...deps, './ref-file-content': ref, './working-tree-file-content': wt });

const outcome = async (fn) => {
    try {
        return { result: await fn() };
    } catch (err) {
        if (err instanceof BadRequest) return { badRequest: err.message };
        if (err instanceof NotFound) return { notFound: err.resource };
        if (err instanceof pr.PullRequestFileContentError) return { prError: err.code };
        return { error: err.message };
    }
};

async function main() {
    const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'git-file-content-golden-')));
    const records = [];
    try {
        for (const scenario of scenarios) {
            const root = path.join(tmp, scenario.name);
            fs.mkdirSync(root);
            const run = build(root, scenario);
            const request = (q) => (q.abs !== undefined ? path.join(root, q.abs) : q.path);
            const record = { name: scenario.name, wt: [], commit: [], range: [], pr: [] };
            for (const q of scenario.wt) {
                const rel = q.abs ?? q.path;
                const req = {
                    requestPath: request(q), absPath: path.join(root, rel), baseAbsPath: path.join(root, q.base ?? rel),
                    repoRoot: root, stage: q.stage,
                };
                record.wt.push({ ...q, ...scrub(await outcome(() => wt.loadWorkingTreeFileContent(wt.createWorkingTreeContentIO(root), req)), root) });
            }
            for (const q of scenario.commit) {
                const hash = q.hash ?? run(['rev-parse', q.rev]);
                record.commit.push({ ...q, ...scrub(await outcome(() => ref.loadCommitFileDiffContent(root, 'ws', hash, request(q), new cacheMod.GitCacheService())), root) });
            }
            for (const q of scenario.range) {
                record.range.push({ ...q, ...scrub(await outcome(() => ref.loadBranchRangeFileDiffContent(root, 'ws', 'upstream', q.baseRev, request(q), new cacheMod.GitCacheService())), root) });
            }
            for (const q of scenario.pr) {
                pr.clearPullRequestFileContentCache();
                const baseSha = q.baseSha ?? run(['rev-parse', q.baseRev]);
                const headSha = q.headSha ?? run(['rev-parse', q.headRev]);
                const p = q.provider;
                providerFiles = p ? [{ path: q.path, status: p.status, ...(p.originalPath ? { originalPath: p.originalPath } : {}) }] : [];
                let providerCalled = false;
                const reads = [];
                const readFile = p && !p.noReader ? async (file, sha) => {
                    reads.push([file, sha]);
                    return bytesOf(sha === baseSha ? p.base : p.head);
                } : undefined;
                const res = await outcome(() => pr.loadPullRequestFileContent({
                    repoRoot: root, originId: 'o', prId: '1', filePath: request(q),
                    pullRequest: { baseSha, headSha },
                    getProviderDiff: async () => { providerCalled = true; return 'diff'; },
                    readFile,
                }));
                record.pr.push({ ...q, ...scrub(res, root), providerCalled, reads });
            }
            records.push(record);
        }
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
    const golden = {
        commit: COMMIT,
        gitVersion: execFileSync('git', ['--version'], { encoding: 'utf8' }).trim(),
        baseTime: BASE_TIME,
        scenarios: records.map((record, i) => ({ ...scenarios[i], ...record })),
    };
    fs.writeFileSync(out, JSON.stringify(golden, null, 1) + '\n');
}
main().catch((err) => { console.error(err); process.exit(1); });
