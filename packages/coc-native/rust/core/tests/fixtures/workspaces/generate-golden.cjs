#!/usr/bin/env node
// Records what coc's pre-port TypeScript did (server/workspaces/project-files.ts,
// project-file-ops.ts, my-work-tasks.ts, my-work-ops.ts, my-work-workspace.ts,
// server-fs.ts and workspace-ops.ts) as golden.json. Check out the commit
// before the port, bundle an entry that re-exports those files, then run:
//   esbuild entry.ts --bundle --platform=node --format=cjs \
//     --external:@plusplusoneplusplus/coc-native --outfile=<dir>/old.js
//   NODE_PATH=<repo>/node_modules node generate-golden.cjs <dir>/old.js
//
// Each scenario seeds a folder with `files` (text, `{base64}`, or a directory
// for a path ending in `/`), `links` and file `times` (ms), then runs `ops` in
// order. Per op it records the result or error and the files that changed
// (null for a removed one, "" for a folder). `<ROOT>` stands for the folder,
// `<TIME>` for a modification time no scenario set, and `<FREE>` for free disk
// space. `posix` scenarios rest on POSIX error codes. The clock stands at
// `now`, whose local day is `today`.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { drive } = require('./drive.cjs');

const old = require(path.resolve(process.argv[2]));

let clock = 0;
const RealDate = Date;
global.Date = class extends RealDate {
    constructor(...args) {
        if (args.length === 0) super(clock);
        else super(...args);
    }
};

const LISTS = {
    actionItems: { parse: old.parseActionItems, patch: old.patchActionItem, add: op => old.addActionItem(op.content, op.text) },
    followUps: { parse: old.parseFollowUps, patch: old.patchFollowUp, add: op => old.addFollowUp(op.content, op.person, op.text) },
};
let root;
const api = {
    ...old,
    files(dir, op) {
        switch (op.op) {
            case 'resolve': return old.resolveProjectFilePath(dir, op.path);
            case 'list': return old.listProjectFiles(dir, op.path);
            case 'read': return old.projectFileForRead(dir, op.path);
            case 'storage': return old.projectFilesStorage(dir);
            case 'write': return old.writeProjectFile(dir, op.path, op.bytes ? Buffer.alloc(op.bytes) : Buffer.from(op.text));
            case 'createFolder': return old.createProjectFolder(dir, op.path);
            case 'move': return old.moveProjectFile(dir, op.from, op.to);
            case 'remove': return old.deleteProjectFile(dir, op.path);
            case 'contextSection': return old.projectFilesContextSection(dir, op.pinned);
            // These two lived inside createProjectFileOps, on a project's folder.
            case 'walk': case 'find': {
                const group = path.join(root, 'repos', 'group-g');
                fs.mkdirSync(group, { recursive: true });
                fs.writeFileSync(path.join(group, 'group.json'), '{"name":"g","members":[]}');
                fs.cpSync(dir, path.join(group, 'files'), { recursive: true, preserveTimestamps: true });
                try {
                    const ops = old.createProjectFileOps({ dataDir: root });
                    return op.op === 'walk' ? ops.walk('group-g', op.path).entries : ops.entry('group-g', op.path)?.entry;
                } finally {
                    fs.rmSync(path.join(root, 'repos'), { recursive: true });
                }
            }
            default: throw new Error(`unknown op ${op.op}`);
        }
    },
    text(op) {
        switch (op.op) {
            case 'parse': return LISTS[op.list].parse(op.content);
            case 'patch': return LISTS[op.list].patch(op.content, op.id, op.patch);
            case 'add': return LISTS[op.list].add(op);
            case 'archive': return old.archiveCheckedActionItems(op.content);
            case 'formatLine': return old.formatTaskLine(op.text, op.meta);
            default: throw new Error(`unknown op ${op.op}`);
        }
    },
    async browse(dir, showHidden) {
        const found = await old.browseDirectory(dir, showHidden);
        // What browseServerFolder made of a missing folder.
        if (!found) throw Object.assign(new Error('Directory not found'), { status: 404 });
        return found;
    },
    readFile: file => old.readTrustedServerFile(file, { dataDir: root }),
    discover: (dir, registered) => old.discoverRepos({ getWorkspaces: async () => registered.map(rootPath => ({ rootPath })) }, dir),
};

const files = (op, args) => ({ api: 'files', op, ...args });
const text = (op, args) => ({ api: 'text', op, ...args });
const notes = (op, args) => ({ api: 'notes', op, ...args });
const SMALL = { 'files/b.txt': 'bee', 'files/a.md': '# A', 'files/Notes/plan.md': 'plan', 'files/Notes/deep/x.json': '{}', 'files/empty/': '', 'files/é.txt': 'é', 'files/B2.txt': '', 'files/_x': 'u' };

const ACTIONS = [
    '# Action Items', '', 'Intro - [ ] not one', '- [ ] top item', '- [x] done  item', '  - [X] nested\tdone', '- [ ] top  item', '-[ ] no', '- [y] no', '- [ ]  leading',
    '## Synced Dec 20', '- [ ] ship @due(2026-08-14) #ops #ops #a/b.c-d [↗](https://x.test/a) now', '- [ ] #tag', '- [ ] @due( 2026-01-02 )', '- [ ] x@due(2026-01-02) a#b [↗](u v) [link](https://x.test) [↗](one) [↗](two)',
    '### synced jan 6, 2024', '- [ ] a', '## Synced Jan 7', '- [ ] b', '## Synced Jan 6', '- [ ] c', '## Synced sept. 31', '- [ ] d', '## Synced 2026-13-45', '- [ ] e', '## Synced 0050-02-03', '- [ ] f', '## Synced Foo 3', '- [ ] g', '## Synced Feb 0', '- [ ] h', '## Synced March 5 , 0099', '- [ ] i', '## Synced 9999-99-99', '- [ ] j',
    '  ## not a heading', '- [ ] 日本語　全角 #タグ #ok', '', '##  ARCHIVE ', '- [x] old', '## After', '- [x] still archived', '', '',
].join('\n');
const FOLLOW = [
    '# Follow Ups', '- [ ] nobody', '## Ann ', '- [ ] one', '- [ ] one', '### Synced Dec 31', '- [ ] orphan', '### Bob', '- [x] two @due(2026-02-02)', '#### Synced soon', '- [ ] under a person', '# Title again', '- [ ] none', '## Ann', '- [ ] second Ann', '',
].join('\n');
const crlf = value => value.replaceAll('\n', '\r\n');

/** Every parse, plus patches of the ids the old parser gave. */
function textOps(content, list) {
    clock = new RealDate(2026, 0, 5, 12).getTime();
    const items = LISTS[list].parse(content);
    const patches = [{ checked: true }, { checked: false }, { text: 'new text' }, { text: ' new  @due(2027-01-01)  text ' }, { text: '#z', checked: true }, { due: '2030-01-01' }, { due: null }, { due: '' }, {}, { text: '', due: null }];
    return [
        text('parse', { list, content }),
        ...items.slice(0, 16).flatMap((item, i) => [text('patch', { list, content, id: item.id, patch: patches[i % patches.length] }), text('patch', { list, content, id: item.id, patch: patches[(i * 3 + 5) % patches.length] })]),
        text('patch', { list, content, id: 'nope', patch: { checked: true } }),
        ...['new', 'multi\nline', '- [ ] odd', 'tail #t @due(2026-01-01)'].flatMap(value => list === 'followUps'
            ? ['Ann', ' Bob ', 'New Person'].map(person => text('add', { list, content, person, text: value }))
            : [text('add', { list, content, text: value })]),
        ...(list === 'actionItems' ? [text('archive', { content })] : []),
    ];
}

const scenarios = [
    {
        name: 'project files are listed', files: SMALL,
        times: { 'files/a.md': 1700000000123, 'files/b.txt': 1700000000999, 'files/Notes/plan.md': 86400000 },
        ops: [
            files('list', { path: '' }), files('list', { path: ' ' }), files('list', { path: 'Notes/' }), files('list', { path: 'nope' }), files('list', { path: '../x' }),
            files('walk', { path: '' }), files('walk', { path: './Notes' }), files('storage'),
            files('find', { path: 'Notes/plan.md' }), files('find', { path: 'Notes' }), files('find', { path: '' }), files('find', { path: 'Notes/none' }), files('find', { path: 'C:/x' }),
            files('read', { path: 'a.md' }), files('read', { path: 'Notes' }), files('read', { path: 'nope' }), files('read', { path: '/a.md' }),
            files('resolve', { path: 'a\\b/./c.md' }), files('resolve', { path: 'a/../b' }), files('resolve', { path: 'a\0b' }), files('resolve', { path: '.' }), files('resolve', { path: ' a ' }), files('resolve', { path: 'new/deep/file' }),
            files('contextSection', { pinned: [] }), files('contextSection', { pinned: ['a.md', 'Notes/plan.md'] }),
        ],
    },
    {
        name: 'a missing files folder is empty until something is written', files: {},
        ops: [
            files('list', { path: '' }), files('storage'), files('resolve', { path: 'x/y' }), files('read', { path: 'x' }), files('remove', { path: 'x' }),
            files('write', { path: 'notes\\plan.md', text: '# Plan' }), files('write', { path: 'notes/plan.md', text: 'again' }), files('write', { path: 'notes', text: 'x' }), files('write', { path: '', text: 'x' }), files('write', { path: '../x', text: 'x' }),
            files('write', { path: 'big', bytes: 50 * 1024 * 1024 + 1 }), files('write', { path: 'empty.txt', text: '' }),
            files('createFolder', { path: 'out/in' }), files('createFolder', { path: 'out' }), files('createFolder', { path: 'empty.txt' }), files('createFolder', { path: ' ' }),
        ],
    },
    {
        name: 'project files move and go', files: SMALL,
        ops: [
            files('move', { from: 'a.md', to: 'docs/a.md' }), files('move', { from: 'b.txt', to: 'docs/a.md' }), files('move', { from: 'Notes', to: 'Notes/in' }), files('move', { from: 'Notes', to: './Notes/' }), files('move', { from: 'Notes', to: 'Notes2' }),
            files('move', { from: 'gone', to: 'x' }), files('move', { from: '', to: 'x' }), files('move', { from: 'b.txt', to: '' }), files('move', { from: 'b.txt', to: '..' }),
            files('remove', { path: 'Notes2' }), files('remove', { path: 'b.txt' }), files('remove', { path: 'b.txt' }), files('remove', { path: '' }), files('remove', { path: 'x/..' }),
        ],
    },
    {
        name: 'a file where a folder is needed', posix: true, files: { 'files/f': 'x', 'notes-file': '' },
        ops: [
            files('list', { path: 'f' }), files('list', { path: 'f/x' }), files('write', { path: 'f/x', text: 'y' }), files('createFolder', { path: 'f/x' }), files('move', { from: 'f', to: 'f/x' }), files('remove', { path: 'f/x' }),
            { api: 'seed', root: '<ROOT>/notes-file' },
        ],
    },
    {
        name: 'links out of the files folder are refused', files: { 'files/in/x': '1', 'outside/secret': 's', 'files-not/x': '' }, links: { 'files/escape': 'outside', 'files/alias': 'files/in', 'files/near': 'files-not' },
        ops: [
            files('list', { path: '' }), files('list', { path: 'escape' }), files('read', { path: 'escape/secret' }), files('write', { path: 'escape/new', text: 'x' }), files('read', { path: 'near/x' }),
            files('list', { path: 'alias' }), files('read', { path: 'alias/x' }), files('storage'), files('remove', { path: 'escape' }), files('remove', { path: 'alias' }),
        ],
    },
    { name: 'action items', files: {}, ops: [...textOps(ACTIONS, 'actionItems'), ...textOps(crlf(ACTIONS), 'actionItems')] },
    { name: 'follow-ups', files: {}, ops: [...textOps(FOLLOW, 'followUps'), ...textOps(crlf(FOLLOW), 'followUps')] },
    {
        name: 'short and odd notes', files: {},
        ops: ['', '\n', '- [ ] a', '- [x] a', '- [x] a\n- [x] a\n', '# Archive\n- [x] old', '- [x] a\n## Archive', '- [x] a\n\n## Archive\n\n- [x] old\n\n## Next\n- [ ] n\n', '- [ ] a \u2028 b', '- [ ] \n', '- [ ] a\r\nb', '\t- [x] tab   '].flatMap(content => [
            ...textOps(content, 'actionItems'), ...textOps(content, 'followUps'),
        ]),
    },
    {
        name: 'task lines are formatted', files: {},
        ops: [['Send'], ['a\n\n b\t c '], ['x', { due: '2026-01-01', tags: ['#ops', ' ', '##b '], sourceUrl: ' https://x.test/a (b) ' }], ['x', { due: '', tags: [], sourceUrl: '' }], ['']].map(([value, meta]) => text('formatLine', { text: value, meta })),
    },
    {
        name: 'my work on disk', files: { 'keep': '' },
        ops: [
            notes('list'), notes('archive'), notes('patch', { id: 'nope', patch: { checked: true } }), notes('add', { text: 'first' }), notes('add', { text: 'call', person: 'Ann' }), notes('add', { text: 'second', person: '' }), notes('list'),
            { api: 'seed', root: '<ROOT>/repos/my_work' },
        ],
    },
    {
        name: 'my work notes change', files: { 'repos/my_work/notes/Action Items.md': '# Action Items\r\n- [ ] one\r\n- [x] two\r\n', 'repos/my_work/notes/Follow Ups.md': '## Ann\n- [ ] ask\n' },
        ops: [
            notes('list'), notes('patch', { id: '@one', patch: { checked: true, due: '2026-03-03' } }), notes('patch', { id: '@ask', patch: { text: 'asked' } }), notes('archive'), notes('archive'), notes('list'),
        ],
    },
    { name: 'my work is seeded once', files: { 'root/': '' }, ops: [{ api: 'seed', root: '<ROOT>/root' }, { api: 'seed', root: '<ROOT>/root' }, { api: 'seed', root: '<ROOT>/new/deep' }] },
    {
        name: 'folders are browsed', files: { 'w/beta/.git/HEAD': '', 'w/Alpha/x': '', 'w/.hidden/x': '', 'w/worktree/.git': 'gitdir: x', 'w/file.txt': '', 'w/10/': '', 'w/9/': '' },
        ops: [
            { api: 'browse', dir: '<ROOT>/w' }, { api: 'browse', dir: '<ROOT>/w', showHidden: true }, { api: 'browse', dir: '<ROOT>/w/10' }, { api: 'browse', dir: '<ROOT>/w/file.txt' }, { api: 'browse', dir: '<ROOT>/w/none' },
            ...['w/beta', 'w/Alpha', 'w/worktree', 'w/none'].map(dir => ({ api: 'hasGit', dir: `<ROOT>/${dir}` })),
        ],
    },
    {
        name: 'linked folders are browsed', files: { 'real/.git/HEAD': '', 'w/own/': '', 'f': '' }, links: { 'w/linked': 'real', 'w/broken': 'gone' },
        ops: [{ api: 'browse', dir: '<ROOT>/w' }, { api: 'discover', dir: '<ROOT>/w', registered: [] }],
    },
    {
        name: 'server files are read', files: { 'a.md': '# é', 'b.bin': { base64: 'AAEC/w==' }, 'late.txt': `${'x'.repeat(8192)}\0`, 'early.txt': `${'x'.repeat(8191)}\0`, 'bad.log': { base64: 'YWL/Yg==' }, '.env': 'A=1', 'x.env': 'A=1', 'UP.TS': '', 'noext': '', 'dir.md/': '', 'max.txt': 'm'.repeat(1024 * 1024), 'over.txt': 'm'.repeat(1024 * 1024 + 1) },
        ops: ['a.md', 'b.bin', 'late.txt', 'early.txt', 'bad.log', '.env', 'x.env', 'UP.TS', 'noext', 'dir.md', 'none', 'max.txt', 'over.txt'].map(file => ({ api: 'read', path: `<ROOT>/${file}` })),
    },
    {
        name: 'repos are discovered', files: { 'w/one/.git/HEAD': '', 'w/two/.git': 'gitdir: x', 'w/plain/x': '', 'w/file': '', 'self/.git/HEAD': '', 'self/sub/.git/HEAD': '' },
        ops: [
            { api: 'discover', dir: '<ROOT>/w', registered: [] }, { api: 'discover', dir: '<ROOT>/w/', registered: ['<ROOT>/w/x/../one/'] }, { api: 'discover', dir: '<ROOT>/self', registered: [] }, { api: 'discover', dir: '<ROOT>/self', registered: ['<ROOT>/self'] },
            { api: 'discover', dir: '<ROOT>/w/file', registered: [] }, { api: 'discover', dir: '<ROOT>/none', registered: [] }, { api: 'discover', dir: ' ', registered: [] },
        ],
    },
    { name: 'content types', files: {}, ops: ['a.txt', 'a.MD', 'x/a.json', 'a.csv', 'a.html', 'a.htm', 'a.svg', 'a.png', 'a.jpg', 'a.jpeg', 'a.gif', 'a.webp', 'a.pdf', 'a.yaml', 'a.yml', 'a.ts', 'a.js', 'a.py', '.md', 'a.', 'a', 'a.tar.gz', '..'].map(file => ({ api: 'contentType', file })) },
];

function mapStrings(value, change) {
    if (typeof value === 'string') return change(value);
    if (Array.isArray(value)) return value.map(item => mapStrings(item, change));
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mapStrings(v, change)]));
    return value;
}
const fill = value => mapStrings(value, s => s.replaceAll('<ROOT>', root));
function snapshot(rel = '', out = {}) {
    for (const entry of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
        const next = rel ? `${rel}/${entry.name}` : entry.name;
        if (entry.isDirectory()) { out[`${next}/`] = ''; snapshot(next, out); }
        else out[next] = entry.isFile() ? fs.readFileSync(path.join(root, next), 'utf-8') : '<LINK>';
    }
    return out;
}

async function record({ name, posix, files: seeds, links, times = {}, ops, now = [2026, 0, 5, 12] }) {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'workspaces-golden-')));
    for (const [file, content] of Object.entries(seeds)) {
        const target = path.join(root, file);
        fs.mkdirSync(file.endsWith('/') ? target : path.dirname(target), { recursive: true });
        if (!file.endsWith('/')) fs.writeFileSync(target, typeof content === 'string' ? content : Buffer.from(content.base64, 'base64'));
    }
    for (const [file, target] of Object.entries(links ?? {})) fs.symlinkSync(path.join(root, target), path.join(root, file), 'dir');
    for (const [file, ms] of Object.entries(times)) fs.utimesSync(path.join(root, file), ms / 1000, ms / 1000);
    clock = new RealDate(...now).getTime();
    const set = new Set(Object.values(times).map(ms => new RealDate(ms).toISOString()));
    const mask = value => {
        const masked = mapStrings(value, s => s.replaceAll(root, '<ROOT>'));
        return JSON.parse(JSON.stringify(masked ?? null), (key, v) => key === 'modifiedAt' && !set.has(v) ? '<TIME>' : key === 'freeBytes' ? '<FREE>' : v);
    };
    const steps = [];
    let before = snapshot();
    for (let op of ops) {
        // `@text` names the task whose line reads that now.
        if (op.id?.startsWith('@')) {
            const { actionItems, followUps } = await api.createMyWorkOps(root).listTasks();
            op = { ...op, id: [...actionItems, ...followUps].find(t => t.text === op.id.slice(1)).id };
        }
        const step = { op };
        try {
            step.result = mask(await drive(api, root, fill(op)));
        } catch (error) {
            step.error = mask({ message: error.message, code: error.code, status: error.status });
        }
        const after = snapshot();
        const changed = Object.fromEntries([
            ...Object.entries(after).filter(([k, v]) => before[k] !== v),
            ...Object.keys(before).filter(k => !(k in after)).map(k => [k, null]),
        ]);
        if (Object.keys(changed).length) step.changed = changed;
        // Whole megabytes are checked by size.
        if (step.result?.content?.length > 9000) step.result.content = `<${step.result.content.length} characters>`;
        steps.push(step);
        before = after;
    }
    fs.rmSync(root, { recursive: true });
    const big = value => typeof value === 'string' && value.length > 9000 ? { repeat: value[0], count: value.length } : value;
    return {
        name, ...(posix ? { posix } : {}), files: Object.fromEntries(Object.entries(seeds).map(([k, v]) => [k, big(v)])), links, times,
        now, today: `${now[0]}-${String(now[1] + 1).padStart(2, '0')}-${String(now[2]).padStart(2, '0')}`, ops: steps,
    };
}

(async () => {
    const out = [];
    for (const scenario of scenarios) out.push(await record(scenario));
    fs.writeFileSync(path.join(__dirname, 'golden.json'), `${JSON.stringify({ scenarios: out }, null, 1)}\n`);
    console.log(`${out.length} scenarios, ${out.reduce((n, s) => n + s.ops.length, 0)} ops`);
})();
