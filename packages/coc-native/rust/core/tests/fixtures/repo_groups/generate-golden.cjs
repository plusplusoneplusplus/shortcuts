#!/usr/bin/env node
// Records what coc's pre-port repo-group TypeScript did
// (server/workspaces/repo-group-workspace.ts, repo-group-access-policy.ts,
// repo-group-exclusive-writer.ts, project-order-store.ts) as golden.json.
// Check out the commit before the port, bundle an entry that re-exports the
// four files, then run:
//   esbuild entry.ts --bundle --platform=node --format=cjs \
//     --external:@plusplusoneplusplus/coc-native --outfile=<dir>/old.js
//   NODE_PATH=<repo>/node_modules node generate-golden.cjs <dir>/old.js
//
// Each scenario seeds a data dir with `files` (text, or a directory for a
// path ending in `/`) and `links`, then runs `ops` in order against a registry
// that starts as `workspaces`. Per op it records the result or error and every
// file under the data dir that changed. `<DATA>` stands for the data dir. The
// clock stands at the last `now` an op gave.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createStore, drive } = require('./drive.cjs');

const api = require(path.resolve(process.argv[2]));

let clock = '2026-03-04T05:06:07.089Z';
const RealDate = Date;
global.Date = class extends RealDate {
    constructor(...args) {
        if (args.length === 0) super(clock);
        else super(...args);
    }
};

const G = 'group-app';
const group = (extra = {}, name = 'App', members = ['a', 'b']) => JSON.stringify({ name, members, ...extra }, null, 2) + '\n';
const at = id => `repos/${id}/group.json`;
const REPOS = [
    { id: 'a', name: 'Repo A', rootPath: '<DATA>/ws/a' },
    { id: 'b', name: 'Repo B', rootPath: '<DATA>/ws/b' },
    { id: 'c', name: 'Repo C', rootPath: '<DATA>/ws/c' },
    { id: 'inner', name: 'Inside A', rootPath: '<DATA>/ws/a/inner' },
    { id: 'gone', name: 'Missing folder', rootPath: '<DATA>/ws/gone' },
    { id: 'my-work', name: 'My Work', rootPath: '<DATA>/ws/my', virtual: true },
];
const asGroup = (id, name) => ({ id, name, rootPath: `<DATA>/repos/${id}`, virtual: true });
const DIRS = { 'ws/a/inner/': '', 'ws/b/': '', 'ws/c/': '' };
const T = n => `2026-02-0${n}T00:00:00.000Z`;

const FULL = {
    descriptions: { a: 'The app', b: '', c: 'not a member', d: 4 },
    readOnlyMembers: ['b', 'c', 7, 'b'],
    runOn: { serverId: '  local ' },
    orchestratorProcessId: 'queue_1',
    adoptedAt: T(1),
    threadMarks: {
        t1: { resolved: true, at: T(2), remindAt: T(3) },
        t2: { resolved: false, at: T(2), remindAt: T(3), extra: 1 },
        t3: { resolved: 'yes', at: T(2) }, t4: null, 7: { resolved: false, at: 'whenever' },
    },
    pinnedThreads: { t1: T(4), t2: 'not a date', '': T(4), t3: 9, t4: '2026-02-05', t5: '2026-02-05T10:00:00+02:00' },
    sandboxSetup: {
        a: { command: `  ${'x'.repeat(2005)}`, copy: [' .env ', '.env', '', 5, 'keys/'] },
        b: { command: '  ', copy: [] }, c: { command: 'npm ci' },
    },
    icon: 'code', color: 'Blue', archivedAt: T(5), pinnedAt: 'junk',
    instructions: `${'i'.repeat(15999)}éé`,
    pinnedFiles: ['a/b.md', './a//b.md', '..\\x', 'C:\\y', 'dir\\c.md', 3, '/abs/d.md'],
    models: {
        orchestrator: { provider: 'claude', model: 'claude-opus:1', reasoningEffort: 'high', effortTier: '!bad' },
        threads: { autoProviderRouting: true, provider: 'codex', effortTier: 'fast' }, other: { provider: 'x' },
    },
    usageLimitAutoRetry: false,
    pausedAt: T(6), pausedChats: ['p1', '', 4, 'p2'],
    notifications: { needsInput: false, projectChat: 'no', threads: true },
    memberChatsInRepos: true, environmentId: 'env_0123abcd',
    remoteRepos: [
        { url: ' https://github.com/o/one ', branch: 'main', readOnly: true, note: ` ${'n'.repeat(300)} ` },
        { url: 'https://github.com/o/one', branch: 'dup' },
        { url: 'https://github.com/o/two', workspaceId: 'a', readOnly: true, note: 'moved' },
        { url: 'https://github.com/o/three', workspaceId: 'c' },
        { url: 'https://org@dev.azure.com/org/p/_git/r', branch: '-x', workspaceId: '' },
        null, 'x', { url: 5 },
    ],
    repoPins: { 'github.com/o/one': ['x.ts', '../y'], '': ['z'], 'ws:c': [], 'ws:a': Array.from({ length: 60 }, (_, i) => `f${i}`), late: ['w'] },
    unknownField: { kept: false },
};

const read = (groupId = G, strict) => ({ op: 'read', groupId, ...(strict ? { strict } : {}) });
const update = (updates, extra = {}) => ({ op: 'update', groupId: G, updates, ...extra });
const exclusive = { exclusiveWriter: true };

const scenarios = [
    {
        name: 'reads tolerate junk and rewrites drop it',
        files: { ...DIRS, [at(G)]: group(FULL) },
        ops: [read(), read(G, true), { op: 'resolveMembers', groupId: G }, update({}), read(), update({ name: ' Renamed ' }), read()],
    },
    {
        name: 'files that are not groups',
        files: {
            [at('group-bad')]: '{', [at('group-list')]: '[]', [at('group-null')]: 'null', [at('group-noname')]: '{"members":[]}',
            [at('group-nomembers')]: '{"name":"x","members":{}}', [at('group-mixed')]: '{"name":"","members":["a",1,null,"a"]}',
            [at('Group-Case')]: group(), [at('group-odd')]: group({ descriptions: [], readOnlyMembers: {}, runOn: 'x', threadMarks: [], pinnedThreads: 'x', sandboxSetup: null, models: [], notifications: [], remoteRepos: {}, repoPins: [], pausedChats: ['p'], pinnedFiles: {}, adoptedAt: 5, instructions: ' \n' }),
        },
        ops: [
            ...['group-bad', 'group-list', 'group-null', 'group-noname', 'group-nomembers', 'group-mixed', 'group-odd', 'group-none', 'Group-Case', '../x'].map(id => read(id)),
            read('group-mixed', true),
            { op: 'resolveMembers', groupId: 'group-mixed', strict: true },
            { op: 'resolveMembers', groupId: 'group-none' },
            ...['pinnedFiles', 'threads', 'threadPins', 'clearDueReminders', 'setPaused', 'update', 'claimOrchestrator'].map(op => ({
                op, groupId: 'group-none', change: { removed: 'x' }, input: null, pins: {}, updates: {}, processId: 'p',
                ...(op === 'threads' ? { input: { adopt: true } } : {}),
            })),
        ],
    },
    {
        name: 'credentials leave the disk on read',
        files: {
            [at(G)]: group({ remoteRepos: [{ url: 'https://u:p@github.com/o/r' }, { url: 'https://github.com/o/r', odd: 1 }], odd: [1] }),
            [at('group-only')]: group({ remoteRepos: [{ url: 'https://token@github.com/o/r' }], z: 1 }),
        },
        ops: [read(), read('group-only')],
    },
    {
        name: 'create validates and mints ids',
        files: { ...DIRS, 'repos/group-taken-dir/': '' },
        ops: [
            { op: 'create', input: { name: '  My App! ', members: ['a', 'b', 'a'], descriptions: { a: ' note ', b: '  ' }, readOnly: { b: true, a: false }, runOn: { serverId: 'srv' } } },
            { op: 'create', input: { name: 'my app', members: [] } },
            { op: 'create', input: { name: 'Taken Dir', members: ['c'], runOn: null } },
            { op: 'create', input: { name: '项目', members: ['c'] } },
            { op: 'create', input: { name: `${'Long name '.repeat(5)}x-`, members: ['c'], runOn: { serverId: ' ' } } },
            { op: 'create', input: { name: '😀'.repeat(100), members: ['c'] } },
            { op: 'create', input: { name: '😀'.repeat(101), members: ['c'] } },
            { op: 'create', input: { name: ' \t', members: ['c'] } },
            { op: 'create', input: { name: 'x', members: ['nope'] } },
            { op: 'create', input: { name: 'x', members: ['my-work'] } },
            { op: 'create', input: { name: 'x', members: ['group-my-app'] } },
            { op: 'create', input: { name: 'x', members: ['a'], descriptions: { b: 'x' } } },
            { op: 'create', input: { name: 'x', members: ['a'], descriptions: { a: 5 } } },
            { op: 'create', input: { name: 'x', members: ['a'], descriptions: { a: 'é'.repeat(281) } } },
            { op: 'create', input: { name: 'x', members: ['a'], readOnly: { a: 'yes' } } },
            { op: 'create', input: { name: 'x', members: ['a'], readOnly: { b: true } } },
            { op: 'resolveMembers', groupId: 'group-my-app' },
        ],
    },
    {
        name: 'updates patch settings',
        files: { ...DIRS, [at(G)]: group({ descriptions: { a: 'one', b: 'two' }, readOnlyMembers: ['a'] }) },
        ops: [
            update({ descriptions: { a: '', b: ' three ' } }),
            update({ descriptions: { a: 'back' }, readOnly: { b: true } }),
            update({ members: ['c', 'b', 'b'], readOnly: { c: true } }),
            update({ members: ['nope'] }), update({ members: ['a'], descriptions: { b: 'x' } }),
            update({ readOnly: { a: true } }),
            update({ runOn: { serverId: ' local ' } }), update({ runOn: { serverId: '' } }), update({ runOn: { serverId: 's' } }), update({ runOn: null }),
            update({ icon: 'code', color: 'blue', archived: true, pinned: true }),
            { ...update({ icon: null, archived: true, pinned: false }), now: T(1) },
            update({ archived: false }), update({ icon: 'Bad Key' }), update({ color: '' }),
            update({ instructions: 'x'.repeat(16001) }), update({ instructions: '  keep spaces\n' }), update({ instructions: ' ' }),
            update({ models: { orchestrator: { provider: 'claude', model: 'm' }, threads: { provider: 'codex' } } }),
            update({ models: { orchestrator: null } }), update({ models: { threads: { model: 'only' } } }),
            update({ usageLimitAutoRetry: true }), update({ usageLimitAutoRetry: false }), update({ usageLimitAutoRetry: null }),
            update({ memberChatsInRepos: true }), update({ memberChatsInRepos: false }),
            update({ environmentId: 'env_abcdef' }), update({ environmentId: 'env_XYZ' }), update({ environmentId: '' }),
            update({ notifications: { threads: false } }), update({ notifications: null }),
            update({ sandboxSetup: { b: { command: 'npm ci' }, a: { copy: ['.env'] } } }),
            update({ sandboxSetup: { b: null } }), update({ sandboxSetup: { a: {} } }),
            update({ name: '' }), update({ name: 'New name', instructions: null }),
        ],
    },
    {
        name: 'writes keep only what a group may hold',
        files: { ...DIRS, [at(G)]: group() },
        ops: [
            { op: 'write', groupId: G, file: { name: 'X', members: ['a'], ...FULL } },
            read(),
            { op: 'write', groupId: G, file: { name: 'X', members: ['a'], pausedChats: ['p'], pinnedFiles: [], threadMarks: {}, pinnedThreads: {}, memberChatsInRepos: false } },
        ],
    },
    {
        name: 'orchestrator, threads, pins and reminders',
        files: { [at(G)]: group() },
        ops: [
            { op: 'threads', groupId: G, input: {} }, { op: 'threads', groupId: G, input: { adopt: true } },
            { op: 'threads', groupId: G, input: { adopt: true }, now: T(1) },
            { op: 'claimOrchestrator', groupId: G, processId: 'p1' },
            { op: 'threads', groupId: G, input: { mark: { threadId: 't1', resolved: true, remindAt: T(9) } } },
            { op: 'threads', groupId: G, input: { mark: { threadId: 't2', resolved: false, remindAt: T(3) } } },
            { op: 'threads', groupId: G, input: { mark: { threadId: '12', resolved: false, remindAt: T(5) } } },
            { op: 'threads', groupId: G, input: { mark: { threadId: 't4', resolved: false, remindAt: 'soon' } } },
            { op: 'clearDueReminders', groupId: G, now: T(2) }, { op: 'clearDueReminders', groupId: G, now: T(3) },
            { op: 'clearDueReminders', groupId: G },
            { op: 'threadPins', groupId: G, pins: { t1: true, '': true } },
            { op: 'threadPins', groupId: G, pins: { t2: true, t1: true, 5: true }, now: T(7) },
            { op: 'threadPins', groupId: G, pins: { t9: false } },
            { op: 'threadPins', groupId: G, pins: { t1: false }, now: T(6) },
            { op: 'threadPins', groupId: G, pins: Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`n${i}`, true])), now: T(8) },
            { op: 'threadPins', groupId: G, pins: Object.fromEntries(Array.from({ length: 499 }, (_, i) => [`n${i}`, false])) },
        ],
    },
    {
        name: 'claims stamp the adoption',
        files: { [at(G)]: group() },
        ops: [{ op: 'claimOrchestrator', groupId: G, processId: 'p1' }, { op: 'claimOrchestrator', groupId: G, processId: 'p1', now: T(1) }],
    },
    {
        name: 'pinned files follow moves and deletes',
        files: { [at(G)]: group(), [at('group-full')]: group({ pinnedFiles: Array.from({ length: 50 }, (_, i) => `f${i}`) }) },
        ops: [
            { pin: 'docs/a.md', pinned: true }, { pin: 'docs/b.md', pinned: true }, { pin: 'docs2/c.md', pinned: true }, { pin: 'docs/a.md', pinned: true },
            { from: 'docs', to: 'notes' }, { from: 'notes/a.md', to: 'notes/b.md' }, { from: 'none', to: 'x' },
            { removed: 'notes' }, { pin: 'nothing', pinned: false }, { pin: 'docs2/c.md', pinned: false },
        ].map(change => ({ op: 'pinnedFiles', groupId: G, change })).concat(
            { op: 'pinnedFiles', groupId: 'group-full', change: { pin: 'f3', pinned: true } },
            { op: 'pinnedFiles', groupId: 'group-full', change: { pin: 'more', pinned: true } },
        ),
    },
    {
        name: 'pause and resume',
        files: { [at(G)]: group() },
        ops: [
            null, { pausedAt: T(1), pausedChats: [] }, { pausedAt: T(2), pausedChats: ['p1', 'p1'] }, { pausedAt: T(3), pausedChats: ['p2', 'p1'] }, null, null,
        ].map(input => ({ op: 'setPaused', groupId: G, input })),
    },
    {
        name: 'project order',
        files: {},
        ops: [{ op: 'readOrder' }, { op: 'writeOrder', ids: ['b', 'a'] }, { op: 'readOrder' }, { op: 'writeOrder', ids: [] }, { op: 'readOrder' }],
    },
    { name: 'broken project order', files: { 'project-order.json': '{"order":["x",1,null,"y"]}' }, ops: [{ op: 'readOrder' }] },
    { name: 'unreadable project order', files: { 'project-order.json': 'null' }, ops: [{ op: 'readOrder' }] },
    {
        name: 'exclusive writers across groups',
        files: { ...DIRS, [at(G)]: group({}, 'App', ['a']), [at('group-reader')]: group({ readOnlyMembers: ['a', 'c'] }, 'Reader', ['a', 'c']) },
        workspaces: [...REPOS, asGroup(G, 'App'), asGroup('group-reader', 'Reader')],
        ops: [
            { op: 'access' }, { op: 'access', groupId: G }, { op: 'access', groupId: 'group-reader' },
            { op: 'create', input: { name: 'Second', members: ['a', 'b'] }, ...exclusive },
            { op: 'create', input: { name: 'Third', members: ['a'], readOnly: { a: false } }, ...exclusive },
            { op: 'create', input: { name: 'Third', members: ['inner'], readOnly: { inner: false } }, ...exclusive },
            { op: 'create', input: { name: 'Third', members: ['inner', 'a'] }, ...exclusive },
            { op: 'create', input: { name: 'Fourth', members: ['gone'] }, ...exclusive },
            { op: 'create', input: { name: 'Fourth', members: ['gone'], readOnly: { gone: true } }, ...exclusive },
            { op: 'create', input: { name: 'Fifth', members: ['c'], readOnly: { c: false } }, ...exclusive },
            update({ readOnly: { a: true } }, exclusive),
            { op: 'update', groupId: 'group-reader', updates: { readOnly: { a: false } }, ...exclusive },
            { op: 'update', groupId: 'group-reader', updates: { readOnly: { c: false } }, ...exclusive },
            update({ readOnly: { a: false } }, exclusive),
            update({ members: ['a', 'b', 'c'] }, exclusive),
            { op: 'access', groupId: G },
        ],
    },
    {
        name: 'overlapping members of one group',
        files: { ...DIRS, [at(G)]: group({}, 'App', ['a', 'inner']), [at('group-half')]: group({ readOnlyMembers: ['b'] }, 'Half', ['b']) },
        workspaces: [...REPOS, asGroup(G, 'App'), asGroup('group-half', 'Half')],
        ops: [
            { op: 'create', input: { name: 'Mixed', members: ['a', 'inner'], readOnly: { a: true, inner: false } }, ...exclusive },
            update({ readOnly: { a: true } }, exclusive),
            { op: 'update', groupId: 'group-half', updates: { members: ['b', 'inner'] }, ...exclusive },
            { op: 'policy', members: [{ workspaceId: 'a', stale: false, rootPath: '<DATA>/ws/a', readOnly: true }, { workspaceId: 'inner', stale: false, rootPath: '<DATA>/ws/a/inner', readOnly: false }] },
            { op: 'policy', members: [{ workspaceId: 'a', stale: false, name: 'A', rootPath: '<DATA>/ws/a/../a', readOnly: true, description: 'd' }, { workspaceId: 'b', stale: false, rootPath: '<DATA>/ws/b', readOnly: false }, { workspaceId: 'c', stale: true, readOnly: false }, { workspaceId: 'gone', stale: false, rootPath: '<DATA>/ws/gone', readOnly: false }, { workspaceId: 'e', stale: false, rootPath: '', readOnly: false }] },
        ],
    },
    {
        name: 'new members beside a mixed overlap',
        files: { ...DIRS, [at('group-half')]: group({}, 'Half', ['b']) },
        workspaces: [...REPOS, asGroup('group-half', 'Half')],
        ops: [
            { op: 'update', groupId: 'group-half', updates: { members: ['b', 'a', 'inner'], readOnly: { a: true, inner: false } }, ...exclusive },
            { op: 'update', groupId: 'group-half', updates: { members: ['b', 'a', 'inner'], readOnly: { a: true } }, ...exclusive },
            { op: 'update', groupId: 'group-half', updates: { members: ['b', 'removed'] }, ...exclusive },
        ],
    },
    {
        name: 'unreadable memberships and removed repos block writers',
        files: { ...DIRS, [at('group-broken')]: '{', [at('group-old')]: group({}, 'Old', ['removed', 'gone']) },
        workspaces: [...REPOS, asGroup('group-broken', 'Broken'), asGroup('group-old', 'Old')],
        ops: [
            { op: 'access' },
            { op: 'create', input: { name: 'New', members: ['b'], readOnly: { b: false } }, ...exclusive },
            { op: 'create', input: { name: 'New', members: ['b'] }, ...exclusive },
            { op: 'update', groupId: 'group-old', updates: { members: ['removed', 'gone', 'b'] }, ...exclusive },
            { op: 'update', groupId: 'group-old', updates: { members: ['removed'] } },
            { op: 'update', groupId: 'group-old', updates: { members: ['removed'] }, ...exclusive },
        ],
    },
    {
        name: 'a first writer needs a real folder',
        files: DIRS,
        ops: [
            { op: 'create', input: { name: 'New', members: ['b', 'gone'] }, ...exclusive },
            { op: 'create', input: { name: 'New', members: ['b', 'gone'], readOnly: { gone: true } }, ...exclusive },
        ],
    },
    {
        name: 'linked roots are the same repo',
        links: { 'ws/link': 'ws/a' },
        files: { ...DIRS, [at(G)]: group({}, 'App', ['a']) },
        workspaces: [...REPOS, { id: 'link', name: 'Link', rootPath: '<DATA>/ws/link' }, asGroup(G, 'App')],
        ops: [
            { op: 'create', input: { name: 'Linked', members: ['link'], readOnly: { link: false } }, ...exclusive },
            { op: 'create', input: { name: 'Linked', members: ['link'] }, ...exclusive },
            { op: 'policy', members: [{ workspaceId: 'link', stale: false, rootPath: '<DATA>/ws/link', readOnly: true }] },
        ],
    },
];

function snapshot(root) {
    const out = {};
    const walk = rel => {
        for (const name of fs.readdirSync(path.join(root, rel)).sort()) {
            const next = rel ? `${rel}/${name}` : name;
            const stat = fs.lstatSync(path.join(root, next));
            if (stat.isDirectory()) walk(next);
            else if (stat.isFile()) out[next] = fs.readFileSync(path.join(root, next), 'utf-8');
        }
    };
    walk('');
    return out;
}

async function record(scenario) {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'repo-groups-')));
    const fill = value => JSON.parse(JSON.stringify(value).replaceAll('<DATA>', root));
    const mask = value => JSON.parse(JSON.stringify(value).replaceAll(root, '<DATA>'));
    for (const [name, text] of Object.entries(scenario.files)) {
        const target = path.join(root, name);
        fs.mkdirSync(name.endsWith('/') ? target : path.dirname(target), { recursive: true });
        if (!name.endsWith('/')) fs.writeFileSync(target, text);
    }
    for (const [name, target] of Object.entries(scenario.links ?? {})) fs.symlinkSync(path.join(root, target), path.join(root, name));
    const workspaces = scenario.workspaces ?? REPOS;
    const store = createStore(fill(workspaces));
    const ops = [];
    let before = snapshot(root);
    for (const op of scenario.ops) {
        if (op.now) clock = op.now;
        const step = { op, now: clock };
        try {
            const result = await drive(api, root, store, fill(op));
            if (result !== undefined) step.result = mask(result);
        } catch (error) {
            const { statusCode, code, details } = error;
            step.error = mask({ name: error.name, message: error.message, statusCode, code, details });
        }
        const after = snapshot(root);
        const changed = Object.fromEntries(Object.entries(after).filter(([k, v]) => before[k] !== v));
        if (Object.keys(changed).length > 0) step.changed = changed;
        before = after;
        ops.push(step);
    }
    fs.rmSync(root, { recursive: true, force: true });
    return { name: scenario.name, files: scenario.files, links: scenario.links, workspaces, ops };
}

const table = {
    isRepoGroupWorkspaceId: ['group-a', 'group-', 'group--a', 'group-A', 'group-a_b', 'x', 'group-a\n', 'group-0-'],
    isEnvironmentId: ['env_012345', 'env_01234', 'env_ABCDEF', `env_${'a'.repeat(64)}`, `env_${'a'.repeat(65)}`, 'env_', ''],
    isProjectAppearanceKey: ['a', 'code-2', '2a', 'A', '', 'x'.repeat(32), 'x'.repeat(33), 'a b'],
    isSafeBranchName: ['main', 'feat/x_1.2', '-x', 'a..b', '/a', 'a/', 'a.lock', '', 'é', 'a b', 'x'.repeat(200), 'x'.repeat(201)],
    repoUrlHasCredentials: [
        'https://github.com/o/r', 'https://tok@github.com/o/r', 'https://u:p@github.com/o/r', ' HTTPS://U:P@h/x', 'ssh://git@github.com/o/r', 'ssh://git:pw@github.com/o/r',
        'git@github.com:o/r.git', 'https://org@dev.azure.com/ORG/p/_git/r', 'https://me@dev.azure.com/org/p/_git/r', 'https://me@dev.azure.com', 'https://me@dev.azure.com/',
        'https://org@org.visualstudio.com/p/_git/r', 'https://me@org.visualstudio.com/p', 'https://org@DEV.azure.com:443/org/p', 'https://github.com/o/r@v1', 'https://a@b@github.com/o', 'x', '',
    ],
    redactUrlCredentials: ['clone https://u:p@h/x and git+ssh://git@h/y', 'none here a@b', 'https://a b@h', 'https://h/x?u=a@b', '//u@h', 'éhttps://t@h'],
    normalizeProjectFilePath: ['a/b', './a//b/', '/a', '..', 'a/../b', 'a\\b', 'C:\\x', 'c:', 'C:x', '', '.', 'a\0b', 'é/ü', 'x/C:'],
    parseModelChoice: [null, 5, [], {}, { provider: 'a' }, { provider: '-a' }, { model: 'm' }, { provider: 'a', model: 'x y', reasoningEffort: 'low', effortTier: 't', z: 1 }, { autoProviderRouting: true }, { autoProviderRouting: 'true', provider: 'p' }, { autoProviderRouting: true, provider: 'p', effortTier: 'max' }, { provider: 'x'.repeat(100) }, { provider: 'x'.repeat(101) }],
    parseSandboxSetupEntry: [null, 'x', [], {}, { command: ' go ' }, { command: 5, copy: 'x' }, { copy: [' a', 'a ', 'b'] }, { copy: Array.from({ length: 60 }, (_, i) => `c${i}`) }],
};
const overlaps = [
    ['/a', '/a/', 'linux'], ['/a', '/a/b', 'linux'], ['/a/b', '/a', 'linux'], ['/a', '/ab', 'linux'], ['/', '/x', 'linux'], ['/A', '/a', 'linux'], ['/A', '/a/x', 'darwin'], ['/a/./b/..', '/a', 'linux'],
    ['C:\\Repo', 'c:\\repo\\x', 'win32'], ['C:/Repo', 'c:\\repo', 'win32'], ['C:\\', 'C:\\x', 'win32'], ['C:\\a', 'D:\\a', 'win32'], ['\\\\srv\\share', '\\\\SRV\\share\\x', 'win32'], ['C:\\ab', 'C:\\a', 'win32'],
];

(async () => {
    const recorded = [];
    for (const scenario of scenarios) recorded.push(await record(scenario));
    const values = Object.entries(table).flatMap(([fn, inputs]) => inputs.map(input => ({ fn, args: [input], result: api[fn](input) ?? null })));
    values.push(...overlaps.map(args => ({ fn: 'repoGroupRootsOverlap', args, result: api.repoGroupRootsOverlap(...args) })));
    fs.writeFileSync(path.join(__dirname, 'golden.json'), JSON.stringify({ scenarios: recorded, values }, null, 1) + '\n');
})();
