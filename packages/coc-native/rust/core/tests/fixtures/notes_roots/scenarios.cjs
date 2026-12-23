// Real-filesystem scenarios for the `host` section of golden.json, with the
// helpers both generate-golden.cjs and the coc-native boundary replay use.
// Paths are written `<root>/a/b` (forward slashes) and materialized with the
// host's separator under a fresh temp directory.
const fs = require('fs');
const path = require('path');

const ROOT = '<root>';

function hostPath(root, value) {
    if (value === ROOT) return root;
    if (value.startsWith(`${ROOT}/`)) return path.join(root, ...value.slice(ROOT.length + 1).split('/'));
    return value;
}

/** Create `setup.dirs`, `setup.files` and (where the host allows) `setup.symlinks`. */
function materialize(root, setup) {
    for (const d of setup.dirs ?? []) fs.mkdirSync(hostPath(root, d), { recursive: true });
    for (const [f, content] of Object.entries(setup.files ?? {})) {
        fs.mkdirSync(path.dirname(hostPath(root, f)), { recursive: true });
        fs.writeFileSync(hostPath(root, f), content);
    }
    for (const [link, target] of Object.entries(setup.symlinks ?? {})) {
        fs.symlinkSync(hostPath(root, target), hostPath(root, link), 'dir');
    }
}

/** Replace `<root>/…` strings (deeply) with host paths. */
function resolveArgs(value, root) {
    if (typeof value === 'string') return hostPath(root, value);
    if (Array.isArray(value)) return value.map(v => resolveArgs(v, root));
    if (value && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolveArgs(v, root)]));
    }
    return value;
}

/**
 * Write the temp root as `<root>`, separators as `/`, and every
 * task-derived id as `task:<n>` in order of first appearance (`ids`).
 */
function normalize(value, root, ids) {
    if (typeof value === 'string') {
        let s = value.split(root).join(ROOT);
        if (s.startsWith(ROOT)) s = s.replace(/\\/g, '/');
        return s.replace(/task:[0-9a-f]{64}/g, id => {
            if (!ids.includes(id)) ids.push(id);
            return `task:<${ids.indexOf(id)}>`;
        });
    }
    if (Array.isArray(value)) return value.map(v => normalize(v, root, ids));
    if (value && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, normalize(v, root, ids)]));
    }
    return value;
}

const opts = { dataDir: `${ROOT}/data`, rootPath: `${ROOT}/repo`, workspaceId: 'ws' };

const hostScenarios = [
    {
        name: 'task-roots',
        setup: {
            dirs: ['<root>/data/repos/ws/tasks', '<root>/repo/.vscode/tasks', '<root>/repo/plans', '<root>/outside'],
            files: { '<root>/repo/file.md': 'x' },
        },
        workspaces: [{ id: 'ws', rootPath: '<root>/repo' }],
        calls: [
            { fn: 'resolveExistingTaskRoots', args: [opts, ['plans', 'missing', 'file.md', '../outside', '<root>/outside', 'plans/.', '.vscode/tasks']] },
            { fn: 'resolveExistingTaskRoots', args: [opts, []] },
            { fn: 'canonicalizeExistingNotesDirectory', args: ['<root>/repo/plans'] },
            { fn: 'canonicalizeExistingNotesDirectory', args: ['<root>/repo/file.md'] },
            { fn: 'canonicalizeExistingNotesDirectory', args: ['<root>/repo/missing'] },
        ],
    },
    {
        name: 'notes-roots',
        setup: {
            dirs: ['<root>/data/repos/ws/tasks', '<root>/repo/shared', '<root>/repo/docs/notes', '<root>/other'],
            files: { '<root>/data/repos/ws/tasks-settings.json': JSON.stringify({ folderPaths: ['shared', 'gone'] }) },
        },
        workspaces: [{ id: 'ws', rootPath: '<root>/repo' }, { id: 'other', rootPath: '<root>/other' }],
        calls: [
            { fn: 'discoverTaskDerivedNotesRoots', args: ['ws', '<root>/repo'] },
            { fn: 'discoverTaskDerivedNotesRoots', args: ['other', '<root>/other'] },
            { fn: 'discoverTaskDerivedNotesRoots', args: ['ws', '<root>/repo'] },
            { fn: 'resolveNotesRoot', args: ['ws', '<root>/repo', null, []] },
            { fn: 'resolveNotesRoot', args: ['ws', '<root>/repo', { $taskId: 0 }, []] },
            { fn: 'resolveNotesRoot', args: ['ws', '<root>/repo', { $taskId: 1 }, []] },
            { fn: 'resolveNotesRoot', args: ['other', '<root>/other', { $taskId: 0 }, []] },
            { fn: 'resolveNotesRoot', args: ['ws', '<root>/repo', 'shared', ['shared']] },
            { fn: 'resolveNotesRoot', args: ['ws', '<root>/repo', 'docs/notes', ['docs/notes']] },
            { fn: 'resolveNotesRoot', args: ['ws', '<root>/repo', 'docs/notes/', ['docs/notes']] },
            { fn: 'resolveNotesRoot', args: ['ws', '<root>/repo', 'missing', ['missing']] },
            { fn: 'resolveNotesRoot', args: ['ws', '<root>/repo', '../other', ['../other']] },
            { fn: 'resolveNotesRoot', args: ['ws', '<root>/repo', 'unconfigured', ['docs/notes']] },
            { fn: 'list', args: ['ws'] },
            { fn: 'add', args: ['ws', 'docs/notes'] },
            { fn: 'add', args: ['ws', 'shared'] },
            { fn: 'add', args: ['ws', '../x'] },
            { fn: 'add', args: ['ws', 'docs/notes/'] },
            { fn: 'list', args: ['ws'] },
            { fn: 'remove', args: ['ws', { $taskId: 1 }] },
            { fn: 'remove', args: ['ws', 'default'] },
            { fn: 'remove', args: ['ws', 'missing'] },
            { fn: 'remove', args: ['ws', 'docs/notes'] },
            { fn: 'list', args: ['ws'] },
            { fn: 'list', args: ['other'] },
        ],
    },
    {
        name: 'symlinks',
        needsSymlinks: true,
        setup: {
            dirs: ['<root>/data/repos/ws/tasks', '<root>/repo/real'],
            symlinks: { '<root>/repo/link': '<root>/repo/real', '<root>/repo/tasks-link': '<root>/data/repos/ws/tasks' },
            files: { '<root>/data/repos/ws/tasks-settings.json': JSON.stringify({ folderPaths: ['real', 'link', 'tasks-link'] }) },
        },
        workspaces: [{ id: 'ws', rootPath: '<root>/repo' }],
        calls: [
            { fn: 'resolveExistingTaskRoots', args: [opts, ['link', 'real', 'tasks-link']] },
            { fn: 'discoverTaskDerivedNotesRoots', args: ['ws', '<root>/repo'] },
            { fn: 'canonicalizeExistingNotesDirectory', args: ['<root>/repo/link'] },
            { fn: 'resolveNotesRoot', args: ['ws', '<root>/repo', 'link', ['link']] },
            { fn: 'resolveNotesRoot', args: ['ws', '<root>/repo', 'tasks-link', ['tasks-link']] },
            { fn: 'setPrefs', args: ['ws', { additionalNotesRoots: ['link', 'tasks-link', 'other'] }] },
            { fn: 'list', args: ['ws'] },
        ],
    },
];

// ── Call driver (shared by the generator and the coc-native replay) ──────────

function capture(fn) {
    try {
        const v = fn();
        return { ok: v === undefined ? null : v };
    } catch (err) {
        return { err: { kind: err.kind ?? null, message: err.message } };
    }
}

async function captureAsync(fn) {
    try {
        const v = await fn();
        return { ok: v === undefined ? null : v };
    } catch (err) {
        return { err: { kind: err.kind ?? null, message: err.message } };
    }
}

/**
 * Run `calls` against `mod` (`{ taskRoots, resolver, ops }`), recording
 * `{ fn, args, ok | err, prefs? }` per call.
 */
async function runCalls(mod, prefs, dataDir, workspaces, calls, mapArgs = a => a, mapResult = r => r) {
    const records = [];
    const store = { getWorkspaces: async () => workspaces };
    let discovered = [];
    // `{ "$taskId": k }` stands for the id of the k-th root the latest
    // `discoverTaskDerivedNotesRoots` call returned.
    const taskIds = v => (Array.isArray(v) ? v.map(taskIds)
        : v && typeof v === 'object' && '$taskId' in v ? discovered[v.$taskId].rootId : v);
    for (const call of calls) {
        const args = mapArgs(taskIds(call.args));
        let rec;
        switch (call.fn) {
            case 'resolveExistingTaskRoots':
                rec = capture(() => mod.taskRoots.resolveExistingTaskRoots(args[0], args[1]));
                break;
            case 'discoverTaskDerivedNotesRoots':
                rec = capture(() => mod.resolver.discoverTaskDerivedNotesRoots(dataDir, args[0], args[1] ?? undefined));
                break;
            case 'canonicalizeExistingNotesDirectory':
                rec = capture(() => mod.resolver.canonicalizeExistingNotesDirectory(args[0]));
                break;
            case 'resolveNotesRoot':
                rec = capture(() => mod.resolver.resolveNotesRoot(
                    dataDir, args[0], args[1] ?? undefined, args[2] ?? undefined, args[3] ?? undefined));
                break;
            case 'setPrefs':
                prefs[args[0]] = JSON.parse(JSON.stringify(args[1]));
                rec = { ok: null };
                break;
            case 'list':
            case 'add':
            case 'remove': {
                // The third argument is the coc-native wrapper's preference
                // access; the original module read the same map through its
                // stubbed preferences-handler.
                const ops = mod.ops.createNotesRootOps(store, dataDir, {
                    readRepoPreferences: (_d, ws) => JSON.parse(JSON.stringify(prefs[ws] ?? {})),
                    updateRepoPreferences: async (_d, ws, change) => { prefs[ws] = JSON.parse(JSON.stringify(change(JSON.parse(JSON.stringify(prefs[ws] ?? {}))))); },
                });
                rec = await captureAsync(() => ops[call.fn](...args));
                rec.prefs = JSON.parse(JSON.stringify(prefs[args[0]] ?? {}));
                break;
            }
            default:
                throw new Error(`unknown call ${call.fn}`);
        }
        if (call.fn === 'discoverTaskDerivedNotesRoots' && rec.ok) discovered = rec.ok;
        records.push(mapResult({ fn: call.fn, args: call.args, ...rec }));
    }
    return records;
}

module.exports = { hostScenarios, materialize, normalize, resolveArgs, hostPath, runCalls };

