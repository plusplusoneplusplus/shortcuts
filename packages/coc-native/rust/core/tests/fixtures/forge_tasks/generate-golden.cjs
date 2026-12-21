#!/usr/bin/env node
// Records what forge's pre-port task scanning, feature-context reading and
// prompt wrappers answered over the temp-dir scenarios in this file, as
// golden.json. Run with the pre-port forge build:
//   node generate-golden.cjs <path to packages/forge/dist>
//
// Every scenario is a list of entries that a replay recreates under a fresh
// temp dir; file mtimes are pinned as [seconds, nanoseconds]. Paths in the
// results start with `<ROOT>` and use `/`; dates are epoch milliseconds.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const dist = process.argv[2];
if (!dist) throw new Error('usage: generate-golden.cjs <forge dist dir>');
const forge = require(path.resolve(dist, 'index.js'));

const T0 = 1700000000;
let tick = 0;
/** A distinct mtime per file: whole seconds apart, sub-millisecond part that rounds up. */
const nextMtime = () => [T0 + (tick += 7), 123600000];

const file = (p, content, extra = {}) => ({ path: p, type: 'file', content, mtime: nextMtime(), ...extra });
const bytes = (p, hex) => ({ path: p, type: 'file', hex, mtime: nextMtime() });
const dir = (p) => ({ path: p, type: 'dir' });
const link = (p, target) => ({ path: p, type: 'symlink', target });

const frontmatterFiles = [
    file('fm/done.md', '---\nstatus: done\n---\n# Done\n'),
    file('fm/progress.md', '---\ntitle: x\nstatus: in-progress\n---\nbody'),
    file('fm/future.md', '---\n"status": "future"\n---\n'),
    file('fm/pending.md', "---\nstatus: 'pending' # trailing comment\n---\n"),
    file('fm/invalid-value.md', '---\nstatus: blocked\n---\n'),
    file('fm/number.md', '---\nstatus: 5\n---\n'),
    file('fm/upper.md', '---\nstatus: DONE\n---\n'),
    file('fm/none.md', '# No frontmatter\nstatus: done\n'),
    file('fm/only-open.md', '---\nstatus: done\n'),
    file('fm/empty-fm.md', '---\n---\nbody'),
    file('fm/blank-fm.md', '---\n   \n\t\n---\nbody'),
    file('fm/bom.md', '\uFEFF---\nstatus: done\n---\n'),
    file('fm/crlf.md', '---\r\nstatus: done\r\n---\r\nbody'),
    file('fm/list.md', '---\n- status\n- done\n---\n'),
    file('fm/scalar.md', '---\njust text\n---\n'),
    file('fm/bad-yaml.md', '---\nstatus: done\ntitle: a: b\n---\n'),
    file('fm/dup-key.md', '---\nstatus: done\nstatus: future\n---\n'),
    file('fm/dash-in-value.md', '---\ntitle: a---b\nstatus: done\n---\n'),
    file('fm/four-dash.md', '----\nstatus: done\n---\n'),
    file('fm/inline.md', '---status: done---'),
    file('fm/flow.md', '---\n{status: future, tags: [a, b]}\n---\n'),
    file('fm/nested.md', '---\nmeta:\n  status: done\n---\n'),
    file('fm/null.md', '---\nstatus:\n---\n'),
    file('fm/tab-indent.md', '---\nstatus:\tdone\n---\n'),
    file('fm/unicode-space.md', '---\u00a0\nstatus: done\n\u3000---\n'),
    file('fm/anchor.md', '---\nbase: &s done\nstatus: *s\n---\n'),
    file('fm/date.md', '---\ncreated: 2024-01-01\nstatus: in-progress\n---\n'),
    file('fm/multi-doc.md', '---\nstatus: done\n...\n---\n'),
    bytes('fm/latin1.md', Buffer.from('---\nstatus: done\ntitle: caf\xe9\n---\n', 'latin1').toString('hex')),
    bytes('fm/latin1-key.md', Buffer.from('---\nst\xe1tus: done\n---\n', 'latin1').toString('hex')),
    file('fm/emoji.md', '---\ntitle: "😀"\nstatus: future\n---\n'),
];

const scenarios = [
    { name: 'empty root', entries: [] },
    { name: 'missing root', missingRoot: true, entries: [] },
    {
        name: 'flat grouping and context files',
        entries: [
            file('task1.md', '# t1'),
            file('task1.plan.md', '# plan'),
            file('task1.test.md', '# test'),
            file('solo.md', '# solo'),
            file('README.md', '# readme'),
            file('readme', 'no ext'),
            file('CLAUDE.md', 'c'),
            file('index.md', 'i'),
            file('Context.md', 'ctx'),
            file('LICENSE.md', 'l'),
            file('LICENSE', 'l'),
            file('notes.txt', 'n'),
            file('upper.MD', 'not md'),
            file('a.b.test.spec.md', 'x'),
            file('a.b.test.md', 'x'),
            file('x.v2.md', 'v2'),
            file('x.md', 'x'),
            file('.hidden.md', 'h'),
            file('.md', 'dot'),
            file('ver.unknown.md', 'u'),
        ],
    },
    {
        name: 'nested folders, archive skipped at any depth',
        entries: [
            file('feat/a.md', 'a'),
            file('feat/sub/b.plan.md', 'b'),
            file('feat/sub/b.spec.md', 'b'),
            file('feat/sub/deeper/c.md', 'c'),
            file('feat/README.md', 'r'),
            file('feat/sub/CONTEXT.md', 'c'),
            dir('emptydir'),
            dir('emptydir/inner'),
            file('archive/old.md', 'old'),
            file('archive/sub/older.md', 'old'),
            file('feat/archive/x.md', 'x'),
            dir('folder.md'),
            file('folder.md/inside.md', 'in'),
            file('other/a.md', 'same base, other folder'),
            file('other/a.plan.md', 'p'),
            file('a.md', 'root a'),
        ],
    },
    { name: 'capitalised Archive is a normal folder', entries: [file('Archive/kept.md', 'kept')] },
    { name: 'root with trailing separator', rootSuffix: '/', entries: [file('a.md', 'a'), file('d/b.md', 'b')] },
    { name: 'root with dot segments', rootSuffix: '/sub/../.', entries: [dir('sub'), file('a.md', 'a'), file('d/b.plan.md', 'b'), file('d/b.md', 'b')] },
    { name: 'frontmatter status', entries: frontmatterFiles },
    {
        name: 'unicode and odd names',
        entries: [
            file('é.md', 'e'),
            file('中文.plan.md', 'z'),
            file('中文.md', 'z'),
            file('with space.md', 's'),
            file('Z.md', 'z'),
            file('_x.md', 'x'),
            file('fold é/inner.md', 'i'),
        ],
    },
    {
        name: 'byte order differs from UTF-16 order',
        unixOnly: true,
        entries: [
            file('\uFF01.md', 'fullwidth'),
            file('😀.md', 'emoji'),
            file('B.md', 'B'),
            file('a.md', 'a'),
            file('back\\slash.md', 'b'),
        ],
    },
    {
        name: 'symlinks are followed, broken ones skipped',
        unixOnly: true,
        entries: [
            file('real/target.md', '---\nstatus: done\n---\n'),
            link('to-file.md', 'real/target.md'),
            link('to-dir', 'real'),
            link('broken.md', 'nowhere.md'),
            link('broken-dir', 'nowhere'),
            link('README.md', 'real/target.md'),
        ],
    },
    {
        name: 'archive folder node',
        archive: true,
        entries: [
            file('live.md', 'live'),
            file('archive/a.md', 'a'),
            file('archive/a.plan.md', '---\nstatus: done\n---\n'),
            file('archive/sub/b.md', 'b'),
            file('archive/sub/b.plan.md', 'b'),
            file('archive/sub/archive/c.md', 'nested archive is scanned when archived'),
            file('archive/README.md', 'context'),
            dir('archive/empty'),
        ],
    },
    { name: 'archive folder missing', archive: true, entries: [file('live.md', 'live')] },
    {
        name: 'groups keep first-seen order, latest mtime wins',
        entries: [
            file('g/z.md', 'z', { mtime: [T0 + 500, 0] }),
            file('g/z.plan.md', 'z', { mtime: [T0 + 900, 400000] }),
            file('g/z.spec.md', 'z', { mtime: [T0 + 700, 0] }),
            file('g/a.md', 'a', { mtime: [T0 - 100000000, 0] }),
            file('g/m.md', 'm', { mtime: [T0 + 1, 499000] }),
            file('g/m.notes.md', 'm', { mtime: [T0 + 1, 500000] }),
        ],
    },
];

const featureScenarios = [
    { name: 'missing folder', missingRoot: true, entries: [] },
    { name: 'empty folder', entries: [] },
    {
        name: 'related yaml, plan and spec',
        entries: [
            file('related.yaml', [
                'description: Feature X',
                'items:',
                '  - name: main.ts',
                '    path: src/main.ts',
                '    type: file',
                '    category: source',
                '    relevance: 90',
                '    reason: core',
                '  - name: Fix bug',
                '    type: commit',
                '    hash: abcdef1234567890',
                '    category: commit',
                '    relevance: 50',
                '    reason: history',
                '  - name: no path',
                '    type: file',
                '  - name: short hash',
                '    type: commit',
                '    hash: abc',
                '',
            ].join('\n')),
            file('plan.md', '# Plan\n'),
            file('spec.md', '\uFEFF# Spec\r\n'),
            file('other.plan.md', 'ignored, plan.md wins'),
        ],
    },
    {
        name: 'doc pattern fallbacks in readdir order',
        // PLAN.MD would shadow plan.md on case-insensitive volumes (macOS, Windows).
        caseSensitiveFs: true,
        entries: [
            file('b.plan.md', 'b plan'),
            file('a.plan.md', 'a plan'),
            file('z.spec.md', 'z spec'),
            file('c.spec.md', 'c spec'),
            file('PLAN.MD', 'upper ignored'),
        ],
    },
    { name: 'related yaml invalid', entries: [file('related.yaml', 'description: [unclosed\n')] },
    { name: 'related yaml scalar', entries: [file('related.yaml', 'just a string\n')] },
    { name: 'related yaml empty', entries: [file('related.yaml', '')] },
    { name: 'related yaml items not a list', entries: [file('related.yaml', 'description: D\nitems: nope\n')] },
    { name: 'related yaml no description', entries: [file('related.yaml', 'items:\n  - name: n\n    path: p.ts\n    type: file\n')] },
    { name: 'related yaml list', entries: [file('related.yaml', '- a\n- b\n')] },
    {
        name: 'related yaml numeric commit hash throws',
        entries: [file('related.yaml', 'description: D\nitems:\n  - name: n\n    type: commit\n    hash: 1234567890\n')],
    },
    { name: 'related yaml is a directory', entries: [dir('related.yaml'), file('plan.md', 'p')] },
    { name: 'plan.md is a directory', entries: [dir('plan.md')] },
    { name: 'pattern plan is a directory', entries: [dir('x.plan.md')] },
    { name: 'invalid utf8 plan', entries: [bytes('plan.md', Buffer.from('caf\xe9 \xff', 'latin1').toString('hex'))] },
    { name: 'folder is a file', folderIsFile: true, entries: [] },
];

function materialize(root, entries) {
    for (const entry of entries) {
        const full = path.join(root, entry.path);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        if (entry.type === 'dir') {
            fs.mkdirSync(full, { recursive: true });
        } else if (entry.type === 'symlink') {
            fs.symlinkSync(entry.target, full);
        } else {
            fs.writeFileSync(full, entry.hex !== undefined ? Buffer.from(entry.hex, 'hex') : entry.content);
        }
    }
    // Set mtimes after every write so directory writes cannot disturb them.
    for (const entry of entries) {
        if (entry.type !== 'file') continue;
        const seconds = entry.mtime[0] + entry.mtime[1] / 1e9;
        fs.utimesSync(path.join(root, entry.path), seconds, seconds);
    }
}

/** JSON with dates as epoch ms, `undefined` dropped, and `root` as `<ROOT>`. */
function normalize(value, root) {
    if (value instanceof Date) return value.getTime();
    if (typeof value === 'string') return value.split(root).join('<ROOT>');
    if (Array.isArray(value)) return value.map(v => normalize(v, root));
    if (value && typeof value === 'object') {
        const out = {};
        for (const [k, v] of Object.entries(value)) {
            if (v !== undefined) out[k] = normalize(v, root);
        }
        return out;
    }
    return value;
}

/** coc's `buildArchiveFolderNode` as it stood before the port. */
async function buildArchiveFolderNode(archiveDir) {
    const docs = await forge.scanDocumentsRecursively(archiveDir, 'archive', true);
    const { groups, singles } = forge.groupTaskDocuments(docs);
    const archiveNode = {
        name: 'archive',
        folderPath: archiveDir,
        relativePath: 'archive',
        isArchived: true,
        children: [],
        tasks: [],
        documentGroups: groups,
        singleDocuments: singles,
    };
    const folderMap = new Map();
    folderMap.set('archive', archiveNode);
    await forge.scanFoldersRecursively(archiveDir, 'archive', true, folderMap, archiveNode);
    return archiveNode;
}

async function errorOf(promise) {
    try {
        return { value: await promise };
    } catch (error) {
        return { error: { name: error.name, code: error.code ?? null, message: error.message } };
    }
}

async function main() {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-tasks-golden-'));
    const out = { scan: [], feature: [], prompts: [] };
    try {
        let n = 0;
        for (const scenario of scenarios) {
            const root = path.join(base, `s${n++}`);
            if (!scenario.missingRoot) fs.mkdirSync(root);
            materialize(root, scenario.entries);
            const hierarchy = await forge.getFullTaskHierarchy(root + (scenario.rootSuffix ?? ''));
            const record = { ...scenario, hierarchy: normalize(hierarchy, root) };
            if (scenario.archive) {
                const archiveDir = path.join(root, 'archive');
                record.archiveNode = fs.existsSync(archiveDir)
                    ? normalize(await buildArchiveFolderNode(archiveDir), root)
                    : null;
            }
            out.scan.push(record);
        }
        for (const scenario of featureScenarios) {
            const root = path.join(base, `f${n++}`);
            if (scenario.folderIsFile) fs.writeFileSync(root, 'file');
            else if (!scenario.missingRoot) fs.mkdirSync(root);
            materialize(root, scenario.entries);
            const result = await errorOf(forge.gatherFeatureContext(root, base));
            out.feature.push({ ...scenario, result: normalize(result, root) });
        }
    } finally {
        fs.rmSync(base, { recursive: true, force: true });
    }

    const targets = ['/repo/.vscode/tasks', 'C:\\repo\\tasks\\feat', '\\\\server\\share\\t', 'rel\\dir/mixed', ''];
    const context = {
        description: 'Feature \\ desc', planContent: 'P'.repeat(2100), specContent: 'spec', relatedFiles: ['a.ts', 'b\\c.ts'],
    };
    for (const target of targets) {
        out.prompts.push({ fn: 'buildCreateTaskPrompt', args: ['Do it', target], out: forge.buildCreateTaskPrompt('Do it', target) });
        for (const name of [undefined, '', 'My Task']) {
            out.prompts.push({ fn: 'buildCreateTaskPromptWithName', args: [name ?? null, 'desc', target, null], out: forge.buildCreateTaskPromptWithName(name, 'desc', target) });
            const auto = { tasksRoot: target.replace('feat', ''), existingFolders: ['coc', 'coc/chat', 'win\\sub'] };
            out.prompts.push({ fn: 'buildCreateTaskPromptWithName', args: [name ?? null, 'desc', target, auto], out: forge.buildCreateTaskPromptWithName(name, 'desc', target, auto) });
            out.prompts.push({ fn: 'buildCreateFromFeaturePrompt', args: [context, 'focus', name ?? null, target], out: forge.buildCreateFromFeaturePrompt(context, 'focus', name, target) });
            out.prompts.push({ fn: 'buildDeepModePrompt', args: [{}, 'focus', name ?? null, target, '/ws'], out: forge.buildDeepModePrompt({}, 'focus', name, target, '/ws') });
        }
        for (const options of [
            { targetPath: target },
            { targetPath: target, autoFolder: true },
            { targetPath: target, autoFolder: true, tasksRoot: target },
            { targetPath: target, autoFolder: true, tasksRoot: target, existingFolders: ['a', 'b/c'] },
            { targetPath: target, autoFolder: false, tasksRoot: target, existingFolders: ['a'] },
        ]) {
            out.prompts.push({ fn: 'buildPlanGenerationSystemPrompt', args: [options], out: forge.buildPlanGenerationSystemPrompt(options) });
        }
        out.prompts.push({ fn: 'buildAutoFolderLocationBlock', args: [target, ['x', 'y/z']], out: forge.buildAutoFolderLocationBlock(target, ['x', 'y/z']) });
        out.prompts.push({ fn: 'buildAutoFolderLocationBlock', args: [target, []], out: forge.buildAutoFolderLocationBlock(target, []) });
    }
    for (const prompt of ['x', '', 'Use go-deep skill when available.\n\nalready']) {
        out.prompts.push({ fn: 'applyDeepModePrefix', args: [prompt], out: forge.applyDeepModePrefix(prompt) });
    }
    out.constants = { AUTO_FOLDER_SENTINEL: forge.AUTO_FOLDER_SENTINEL, VALID_TASK_STATUSES: forge.VALID_TASK_STATUSES };

    fs.writeFileSync(path.join(__dirname, 'golden.json'), JSON.stringify(out, null, 1) + '\n');
}

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
