// Generates golden.json from the TypeScript this module replaced:
// `notes-root-resolver.ts` and `notes-roots-ops.ts` (packages/coc/src/server/
// notes) and `task-root-resolver.ts` (packages/coc/src/server/tasks), at
// commit 36e1c2ad50, before the Rust port. Run from anywhere inside the
// repository:
//   node generate-golden.cjs golden.json [commit]
// It reads the files with `git show <commit>:…`, transpiles them with the
// repo's esbuild and runs the original code with an explicit `path` flavour
// (`path.posix` or `path.win32`), so Windows rules (drive letters,
// backslashes, case-insensitive comparison keys) are recorded on any host.
//
// Three sections:
// - `pure`: path-only functions, per flavour.
// - `fakeFs`: scenarios against an in-memory file system (exact path → is a
//   directory / realpath / file content), per flavour. Only Rust replays
//   these (tests/notes_roots.rs), through the same fake.
// - `host`: scenarios against real temp directories with this host's `path`;
//   the temp root is written `<root>` and task-derived ids `task:<n>` in
//   order of appearance. Rust and coc-native's
//   test/notes-roots-boundary.test.ts replay them.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const out = path.resolve(process.argv[2] || 'golden.json');
const COMMIT = process.argv[3] || '36e1c2ad50';
const repoRoot = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: __dirname, encoding: 'utf8' }).trim();
const esbuild = require(require.resolve('esbuild', { paths: [repoRoot] }));
const { hostScenarios, materialize, normalize, resolveArgs, runCalls } = require('./scenarios.cjs');

function loadOriginal(file, requires, platform = process.platform) {
    const source = execFileSync('git', ['show', `${COMMIT}:packages/coc/src/server/${file}`], { cwd: repoRoot, encoding: 'utf8' });
    const { code } = esbuild.transformSync(source, { loader: 'ts', format: 'cjs', target: 'node20' });
    const module = { exports: {} };
    // `process.platform` follows the flavour (comparison keys lowercase on win32).
    const proc = new Proxy(process, { get: (t, k) => (k === 'platform' ? platform : Reflect.get(t, k)) });
    new Function('require', 'module', 'exports', 'process', code)(id => {
        if (id in requires) return requires[id];
        if (id.startsWith('.')) throw new Error(`unmapped import ${id} in ${file}`);
        return require(id);
    }, module, module.exports, proc);
    return module.exports;
}

/** The three modules, wired to one `path` flavour and one `fs`. */
function load(pathImpl, fsImpl, prefs) {
    const platform = pathImpl === path.win32 ? 'win32' : pathImpl === path.posix ? 'linux' : process.platform;
    const paths = { getRepoDataPath: (d, w, f) => pathImpl.join(d, 'repos', w, f) };
    const base = { path: pathImpl, fs: fsImpl };
    const taskRoots = loadOriginal('tasks/task-root-resolver.ts', base, platform);
    const utils = loadOriginal('tasks/tasks-handler-utils.ts', {
        ...base,
        '@plusplusoneplusplus/coc-native': {},
        '../paths': paths,
        '../workspaces/repo-group-workspace': {},
    });
    const notesPaths = loadOriginal('notes/notes-paths.ts', { '../paths': paths });
    const resolver = loadOriginal('notes/notes-root-resolver.ts', {
        ...base,
        './notes-paths': notesPaths,
        '../tasks/task-root-resolver': taskRoots,
        '../tasks/tasks-handler-utils': utils,
    });
    const ops = loadOriginal('notes/notes-roots-ops.ts', {
        ...base,
        '../preferences-handler': {
            readRepoPreferences: (_d, ws) => JSON.parse(JSON.stringify(prefs[ws] ?? {})),
            writeRepoPreferences: (_d, ws, p) => { prefs[ws] = JSON.parse(JSON.stringify(p)); },
        },
        './notes-root-resolver': resolver,
        '../tasks/task-root-resolver': taskRoots,
    });
    return { taskRoots, resolver, ops };
}

// ── In-memory fs ────────────────────────────────────────────────────────────
function fakeFs(entries) {
    const missing = p => Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
    const get = p => (Object.prototype.hasOwnProperty.call(entries, p) ? entries[p] : undefined);
    const realpath = p => {
        const e = get(p);
        if (!e) throw missing(p);
        return e.real ?? p;
    };
    realpath.native = realpath;
    return {
        statSync(p) {
            const e = get(p);
            if (!e) throw missing(p);
            return { isDirectory: () => e.kind === 'dir' };
        },
        realpathSync: realpath,
        readFileSync(p) {
            const e = get(p);
            if (!e || e.kind !== 'file') throw missing(p);
            return e.content;
        },
    };
}

// ── Pure ────────────────────────────────────────────────────────────────────
const PURE = require('./pure-cases.cjs');

function pureSection() {
    const records = [];
    for (const flavour of ['posix', 'win32']) {
        const { taskRoots, resolver } = load(path[flavour], fakeFs({}), {});
        const c = PURE[flavour];
        for (const options of c.taskRootOptions) {
            records.push({ fn: 'resolveTaskRoot', flavour, args: [options], result: taskRoots.resolveTaskRoot(options) });
            for (const additional of c.additionalTaskPaths) {
                records.push({
                    fn: 'resolveAllTaskRoots', flavour, args: [options, additional],
                    result: taskRoots.resolveAllTaskRoots(options, additional),
                });
            }
        }
        for (const p of c.comparisonPaths) {
            for (const platform of ['linux', 'darwin', 'win32']) {
                records.push({
                    fn: 'taskRootPathComparisonKey', flavour, args: [p, platform],
                    result: taskRoots.taskRootPathComparisonKey(p, platform),
                });
            }
        }
        for (const p of PURE.rootPaths) {
            records.push({ fn: 'validateNotesRootPath', flavour, args: [p], result: resolver.validateNotesRootPath(p) ?? null });
            records.push({ fn: 'encodeRootPath', flavour, args: [p], result: resolver.encodeRootPath(p) });
        }
    }
    return records;
}

// ── Fake-fs scenarios ───────────────────────────────────────────────────────
const FAKE = require('./fake-scenarios.cjs');

async function fakeSection() {
    const results = [];
    for (const scenario of FAKE) {
        const prefs = {};
        const mod = load(path[scenario.flavour], fakeFs(scenario.fs), prefs);
        const records = await runCalls(mod, prefs, scenario.dataDir, scenario.workspaces, scenario.calls);
        results.push({ ...scenario, records });
        delete results[results.length - 1].calls;
    }
    return results;
}

// ── Host scenarios ──────────────────────────────────────────────────────────
async function hostSection() {
    const scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'notes-roots-golden-')));
    const results = [];
    try {
        for (const scenario of hostScenarios) {
            const root = path.join(scratch, scenario.name);
            fs.mkdirSync(root, { recursive: true });
            materialize(root, scenario.setup);
            const prefs = {};
            const mod = load(path, fs, prefs);
            const ids = [];
            const workspaces = scenario.workspaces.map(w => ({ ...w, rootPath: resolveArgs(w.rootPath, root, ids) }));
            const records = await runCalls(
                mod, prefs, path.join(root, 'data'), workspaces, scenario.calls,
                a => resolveArgs(a, root, ids),
                r => normalize(r, root, ids),
            );
            results.push({ ...scenario, records });
            delete results[results.length - 1].calls;
        }
    } finally {
        fs.rmSync(scratch, { recursive: true, force: true });
    }
    return results;
}

// Identity check: the opaque id is sha256(<workspaceId> NUL <comparison key>).
function idSection() {
    const { resolver } = load(path.posix, fakeFs({
        '/coc/repos/ws-a/tasks': { kind: 'dir' },
        '/coc/repos/ws-b/tasks': { kind: 'dir', real: '/Real/Tasks' },
    }), {});
    return ['ws-a', 'ws-b'].map(ws => {
        const [root] = resolver.discoverTaskDerivedNotesRoots('/coc', ws, '/repo');
        const expected = 'task:' + crypto.createHash('sha256').update(`${ws}\0${root.absolutePath}`).digest('hex');
        if (expected !== root.rootId) throw new Error('unexpected id scheme');
        return { workspaceId: ws, canonicalPath: root.absolutePath, rootId: root.rootId };
    });
}

async function main() {
    const golden = {
        commit: COMMIT,
        pure: pureSection(),
        ids: idSection(),
        fakeFs: await fakeSection(),
        host: await hostSection(),
    };
    fs.writeFileSync(out, JSON.stringify(golden, null, 2) + '\n');
}

main().catch(err => { console.error(err); process.exit(1); });
