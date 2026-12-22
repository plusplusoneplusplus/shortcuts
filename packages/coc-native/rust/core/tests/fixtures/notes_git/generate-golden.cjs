// Generates golden.json from the TypeScript notes git layer this module
// replaced: `NotesGitService` (`notes-git-service.ts`) and the request checks
// of `notesGitOps` (`notes-git-ops.ts`), both under
// packages/coc/src/server/notes/git at commit 257d12d5ac, before the Rust
// port. Run from anywhere inside the repository, with packages/coc-native
// built (`execGitAsync` was already native):
//   node generate-golden.cjs golden.json [commit]
// It reads the files with `git show <commit>:…`, transpiles them with the
// repo's esbuild, and runs the original code unmodified against real git
// repositories in temp directories (a bare `origin` stands in for the remote).
//
// Each scenario is a list of steps; `call` and `snapshot` steps record what
// happened. Git runs with an isolated global config and fixed commit dates;
// results are normalized (temp root, commit hashes in order of appearance,
// `new Date().toISOString()` stamps, mtimes, git's own error words) so the
// replays on any host compare equal.
//
// Rust's tests/notes_git.rs replays every scenario against the core;
// coc-native's test/notes-git-boundary.test.ts replays them through the
// TypeScript wrapper. Both use ./replay-env.json for the git environment.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const out = path.resolve(process.argv[2] || 'golden.json');
const COMMIT = process.argv[3] || '257d12d5ac';
const repoRoot = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: __dirname, encoding: 'utf8' }).trim();
const esbuild = require(require.resolve('esbuild', { paths: [repoRoot] }));

const scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'notes-git-golden-')));
const gitConfig = path.join(scratch, 'gitconfig');
const ENV = JSON.parse(fs.readFileSync(path.join(__dirname, 'replay-env.json'), 'utf8'));
fs.writeFileSync(gitConfig, ENV.globalConfig);
Object.assign(process.env, ENV.env, { GIT_CONFIG_GLOBAL: gitConfig });

const native = require(path.join(repoRoot, 'packages', 'coc-native'));

function loadOriginal(file, requires) {
    const source = execFileSync('git', ['show', `${COMMIT}:packages/coc/src/server/${file}`], { cwd: repoRoot, encoding: 'utf8' });
    const { code } = esbuild.transformSync(source, { loader: 'ts', format: 'cjs', target: 'node20' });
    const module = { exports: {} };
    new Function('require', 'module', 'exports', code)(id => {
        if (id in requires) return requires[id];
        if (id.startsWith('.')) throw new Error(`unmapped import ${id} in ${file}`);
        return require(id);
    }, module, module.exports);
    return module.exports;
}

const gitClone = loadOriginal('git/git-clone.ts', {
    '@plusplusoneplusplus/coc-native': native,
    '../routes/api-shared': { GIT_MAX_BUFFER: 50 * 1024 * 1024 },
});
const serviceModule = loadOriginal('notes/git/notes-git-service.ts', {
    '@plusplusoneplusplus/coc-native': native,
    '../../git/git-clone': gitClone,
});
let prefsStore = {};
const opsModule = loadOriginal('notes/git/notes-git-ops.ts', {
    '@plusplusoneplusplus/coc-native': native,
    '../notes-paths': { getNotesRoot: (dataDir, ws) => path.join(dataDir, 'repos', ws, 'notes') },
    './notes-git-service': serviceModule,
    '../../preferences-handler': {
        readRepoPreferences: () => JSON.parse(JSON.stringify(prefsStore)),
        writeRepoPreferences: (_d, _w, prefs) => { prefsStore = prefs; },
    },
    './notes-git-timer-manager': { DEFAULT_AUTOCOMMIT_INTERVAL_MS: 30 * 60 * 1000 },
});

const scenarios = require('./scenarios.cjs');
const { normalize, snapshot, runSetup, resolveArg } = require('./replay-helpers.cjs');

async function call(root, fn, args, hashes) {
    const dataDir = path.join(root, 'data');
    const ops = opsModule.notesGitOps(dataDir, 'ws');
    const service = new serviceModule.NotesGitService(path.join(dataDir, 'repos', 'ws', 'notes'));
    const a = args.map(v => (typeof v === 'string' ? resolveArg(v, root, hashes) : v));
    switch (fn) {
        case 'status': return ops.status();
        case 'log': return ops.log(a[0], a[1]);
        case 'fileLog': return ops.fileLog(a[0], a[1]);
        case 'diff': return ops.diff(a[0] ?? undefined);
        case 'readRevision': return ops.readRevision(a[0], a[1]);
        case 'init': return ops.init();
        case 'deinit': return ops.deinit();
        case 'commit': return ops.commit(a[0] ?? undefined, a[1] ?? undefined);
        case 'restoreFile': return ops.restoreFile(a[0], a[1]);
        case 'sync':
            // Blank origins never reach the native layer through the ops (the
            // preference check refuses first); the service's own check is
            // recorded directly.
            if (!a[0].trim()) return service.sync(a[0], a[1]);
            prefsStore = { notesGit: { enabled: true, remoteUrl: a[0], branch: a[1] } };
            return ops.sync();
        case 'resetFromOrigin':
            if (!a[0].trim()) return service.resetFromOrigin(a[0], a[1]);
            prefsStore = { notesGit: { enabled: true, remoteUrl: a[0], branch: a[1] } };
            return ops.resetFromOrigin();
        default: throw new Error(`unknown call ${fn}`);
    }
}

async function main() {
    const results = [];
    for (const scenario of scenarios) {
        const root = path.join(scratch, scenario.name);
        fs.mkdirSync(root, { recursive: true });
        const hashes = [];
        const records = [];
        for (const step of scenario.steps) {
            if (step.do === 'call') {
                let rec;
                try {
                    rec = { ok: (await call(root, step.fn, step.args, hashes)) ?? null };
                } catch (err) {
                    rec = { err: { status: err instanceof opsModule.NotesGitError ? err.status : null, message: err.message } };
                }
                records.push(normalize(rec, root, hashes));
            } else if (step.do === 'snapshot') {
                records.push(normalize(snapshot(root), root, hashes));
            } else {
                runSetup(root, step);
            }
        }
        results.push({ name: scenario.name, steps: scenario.steps, records });
    }
    fs.writeFileSync(out, JSON.stringify({ commit: COMMIT, scenarios: results }, null, 2) + '\n');
    fs.rmSync(scratch, { recursive: true, force: true });
}

main().catch(err => { console.error(err); process.exit(1); });
