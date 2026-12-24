#!/usr/bin/env node
// Records what the pre-port TypeScript of coc `server/executors/
// {skill-config-resolver,effective-skills-resolver,chat-style-prompt,
// title-generator}.ts` did, as golden.json. Bundle each pre-port file first,
// into a directory where `@plusplusoneplusplus/*` resolves (e.g.
// `packages/coc/.golden-tmp`):
//   esbuild packages/coc/src/server/executors/<file>.ts --bundle \
//     --platform=node --format=cjs --external:@plusplusoneplusplus/* \
//     --external:zod --outfile=<dir>/<file>.js
//   node generate-golden.cjs <dir>
//
// Skill folder scenarios run in `<tmpdir>/coc-executor-skills-golden`; its
// canonical path is recorded as `root`, and every path in the golden reads
// `<root>` with forward slashes. A staged folder's name hashes the absolute
// paths of its skills, so replays on a host whose root differs compare it
// masked. Strings holding a lone surrogate are written `{"$u16": [units]}`.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const dist = process.argv[2];
if (!dist) throw new Error('usage: generate-golden.cjs <dir with the pre-port bundles>');

// The bundled skills folder is the forge package's; point it into the root.
const forgePath = require.resolve('@plusplusoneplusplus/forge', { paths: [path.resolve(dist)] });
const forge = require(forgePath);
const root = path.join(fs.realpathSync.native(os.tmpdir()), 'coc-executor-skills-golden');
fs.rmSync(root, { recursive: true, force: true });
fs.mkdirSync(root, { recursive: true });
require.cache[forgePath].exports = { ...forge, getBundledSkillsPath: () => path.join(root, 'bundled') };

const load = name => require(path.resolve(dist, `${name}.js`));
const skills = load('skill-config-resolver');
const effective = load('effective-skills-resolver');
const style = load('chat-style-prompt');
const titles = load('title-generator');

const LONE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
function enc(value) {
    if (typeof value === 'string') {
        return LONE.test(value) ? { $u16: [...Array(value.length).keys()].map(i => value.charCodeAt(i)) } : value;
    }
    if (Array.isArray(value)) return value.map(enc);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, enc(v)]));
    return value;
}
const scrub = value => JSON.parse(JSON.stringify(value ?? null).split(JSON.stringify(root).slice(1, -1)).join('<root>').replace(/\\\\/g, '/'));
const at = (...parts) => path.join(root, ...parts);

// ----------------------------------------------------------------------------
// Seeded tree: `[relative path, text | null (directory) | { link: relative }]`
// ----------------------------------------------------------------------------
const FILES = [
    ['repo/.github/skills/review/SKILL.md', '# review'],
    ['repo/.github/skills/notes/README.md', 'not a skill'],
    ['repo/.github/skills/plain.txt', 'a file'],
    ['plugins/fmt/skills/review/SKILL.md', '# plugin review'],
    ['plugins/fmt/skills/format/SKILL.md', '# format'],
    ['plugins/fmt/skills/hidden/SKILL.md', '# hidden'],
    ['plugins/solo/SKILL.md', '# a skill root that is a skill'],
    ['global/review/SKILL.md', '# global review'],
    ['global/deploy/SKILL.md', '# deploy'],
    ['global/format/SKILL.md', '# global format'],
    ['empty', null],
    ['bundled/bundled-one/SKILL.md', '# bundled'],
    ['data/skills/managed/SKILL.md', '# managed'],
    ['home/OneDrive/.github/skills/od/SKILL.md', '# od'],
    ['home/OneDrive - Microsoft', null],
    ['home/Library/CloudStorage/OneDrive-Personal/skills/cs/SKILL.md', '# cs'],
    ['home/Library/CloudStorage/OneDrive-Business', null],
    ['home/Library/CloudStorage/onedrive-lower', null],
    ['home/Library/CloudStorage/Dropbox', null],
    ['home/Library/CloudStorage/OneDrive-file', 'not a folder'],
    ['bare-home', null],
    ['shared/one/.github/skills/s1/SKILL.md', '# s1'],
    ['shared/one/skills', null],
    ['shared/two/skills', null],
    ['shared/three', null],
    ['shared/four/x/SKILL.md', '# x'],
    ['members/m1/.github/skills/m/SKILL.md', '# m'],
    ['members/m2', null],
];
for (const [rel, text] of FILES) {
    const p = at(rel);
    if (text === null) fs.mkdirSync(p, { recursive: true });
    else { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); }
}

// ----------------------------------------------------------------------------
// Pure cases
// ----------------------------------------------------------------------------
const cases = [];
const record = (op, args, out) => cases.push({ op, args: scrub(args), ...(out === undefined ? {} : { out: scrub(out) }) });

for (const base of ['/shared/skills', '/shared/skills/', 'relative/dir', '/a/../b', '']) {
    record('expandSkillFolderCandidates', [base], skills.expandSkillFolderCandidates(base));
}
for (const [folder, home] of [['~', '/home/u'], ['~/x/y', '/home/u'], ['~\\x', '/home/u'], ['~x', '/home/u'], ['/abs', '/home/u'], ['', '/home/u'], ['~/', '/home/u'], ['~/../z', '/home/u']]) {
    record('expandHomePath', [folder, home], skills.expandHomePath(folder, home));
}
const cand = (name, layer, source = `/${layer}`) => ({ name, skillFilePath: `${source}/${name}/SKILL.md`, layer, source });
for (const list of [
    [],
    [cand('a', 'global'), cand('a', 'plugin'), cand('a', 'project')],
    [cand('b', 'project', '/p1'), cand('b', 'project', '/p2'), cand('c', 'global'), cand('b', 'global')],
    [cand('x', 'plugin', '/q1'), cand('y', 'global'), cand('x', 'plugin', '/q2'), cand('y', 'project')],
]) {
    record('resolveEffectiveSkills', [list], effective.resolveEffectiveSkills(list));
}

// ----------------------------------------------------------------------------
// Filesystem scenarios
// ----------------------------------------------------------------------------
function tree(dir) {
    if (!fs.existsSync(dir)) return null;
    const out = {};
    for (const name of fs.readdirSync(dir).sort()) {
        const p = path.join(dir, name);
        const st = fs.lstatSync(p);
        if (st.isSymbolicLink()) out[name] = { link: fs.readlinkSync(p) };
        else if (st.isDirectory()) out[name] = tree(p);
        else out[name] = fs.readFileSync(p, 'utf8');
    }
    return out;
}

async function main() {
    const oneDrive = [];
    for (const home of ['home', 'bare-home', 'missing-home']) {
        oneDrive.push({ homedir: `<root>/${home}`, out: scrub(await skills.resolveDefaultOneDriveSkillDirs(at(home))) });
    }

    const store = { getWorkspaces: async () => [], getProcess: async () => undefined };
    const unified = [];
    const unifiedCase = async (name, { plugins = [], global = 'global', globalEnabled, disabled = [], repo = 'repo', prune = false }) => {
        const dataDir = at(`data-${name}`);
        if (prune) {
            const effectiveRoot = path.join(dataDir, 'skills-effective');
            for (let i = 0; i < 21; i++) {
                const dir = path.join(effectiveRoot, `old-${String(i).padStart(2, '0')}`);
                fs.mkdirSync(dir, { recursive: true });
                fs.mkdirSync(`${dir}-claude-plugin`, { recursive: true });
                const when = new Date(Date.UTC(2026, 0, 1 + i));
                fs.utimesSync(dir, when, when);
            }
        }
        const before = prune ? tree(path.join(dataDir, 'skills-effective')) : null;
        const result = await skills.resolveSkillConfig(store, dataDir, undefined, at(repo), {
            unifiedSkills: true,
            pluginSkillDirectories: plugins.map(p => at(p)),
            globalEnabled,
            forwardedGlobal: { skillDirectory: at(global), disabledSkills: disabled },
            includeShadowed: true,
        });
        const projectDir = at(repo, '.github', 'skills');
        const input = {
            dataDir,
            projectDirs: fs.existsSync(projectDir) ? [projectDir] : [],
            pluginDirs: plugins.map(p => at(p)),
            globalDirs: globalEnabled === false || !fs.existsSync(at(global)) ? [] : [at(global)],
            disabledSkills: disabled,
        };
        const staged = result.skillDirectories?.length === 1 && result.skillDirectories[0].includes('skills-effective')
            ? result.skillDirectories[0] : null;
        unified.push(scrub({
            name,
            input,
            ...(before ? { before } : {}),
            out: { staged, shadowed: result.shadowed ?? [] },
            tree: tree(path.join(dataDir, 'skills-effective')),
        }));
    };
    await unifiedCase('all', { plugins: ['plugins/fmt/skills', 'plugins/solo'] });
    await unifiedCase('disabled', { plugins: ['plugins/fmt/skills'], disabled: ['hidden', 'deploy', 'review'] });
    await unifiedCase('global-off', { plugins: ['plugins/fmt/skills'], globalEnabled: false });
    await unifiedCase('plugins-only', { plugins: ['plugins/fmt/skills'], global: 'empty', repo: 'no-repo' });
    await unifiedCase('nothing', { global: 'empty', repo: 'no-repo' });
    await unifiedCase('prune', { prune: true });

    const paths = [];
    const pathsCase = async (name, args) => {
        const out = await skills.resolveEffectiveSkillPaths(args);
        paths.push(scrub({ name, input: { ...args, bundledDir: at('bundled') }, out }));
    };
    await pathsCase('everything', {
        dataDir: at('data'),
        homedir: at('home'),
        repoGroupMembers: [
            { workspaceId: 'm1', name: 'Member one', rootPath: at('members', 'm1') },
            { workspaceId: 'm2', rootPath: at('members', 'm2') },
            { workspaceId: 'm3', name: '', rootPath: at('members', 'gone') },
        ],
        workspaceRootPath: at('repo'),
        extraSkillFolders: ['../shared/one', at('shared', 'two'), 'nope', '', '   ', 42, at('shared', 'three'), at('shared', 'four')],
        globalExtraFolders: [at('shared', 'one'), 'relative/path', '~', '~/OneDrive', '', 7, at('shared', 'missing')],
    });
    await pathsCase('global-only', { dataDir: at('data'), homedir: at('bare-home') });
    await pathsCase('no-auto-detect', { homedir: at('home'), autoDetectDefaultFolders: false, globalExtraFolders: ['~/OneDrive'] });
    await pathsCase('extras-without-root', { homedir: at('bare-home'), extraSkillFolders: [at('shared', 'one')] });

    // ------------------------------------------------------------------------
    // Chat style
    // ------------------------------------------------------------------------
    const chatStyle = [];
    const direct = style.buildChatStyleBlock('direct');
    const human = style.buildChatStyleBlock('human');
    const lone = '<chat-style>\nSelected style: Direct.\nLone \uD800 surrogate\n</chat-style>';
    const user = (turnIndex, content, extra = {}) => ({ turnIndex, role: 'user', content, ...extra });
    const assistant = (turnIndex, extra = {}) => ({ turnIndex, role: 'assistant', content: 'ok', ...extra });
    const ctx = (block, extra = {}) => ({ style: 'direct', block, turnIndex: 0, throughTurnIndex: 1, injectedAt: '2026-01-01T00:00:00.000Z', ...extra });
    const proc = (context, turns, compaction) => ({ metadata: { chatStyleContext: context, ...(compaction ? { compaction } : {}) }, conversationTurns: turns });
    const base = [user(0, `${direct}\n\nhi`), assistant(1)];
    const loneTurns = [user(0, `${lone}\n\nhi`), assistant(1)];
    const styleCases = [
        ['default', undefined, undefined, true],
        ['direct', undefined, undefined, true],
        ['direct', '', undefined, true],
        ['direct', direct, undefined, false],
        ['direct', direct, undefined, true],
        ['direct', direct, proc(ctx(direct), base), true],
        ['human', human, proc(ctx(direct), base), true],
        ['direct', direct, proc(ctx(human), base), true],
        ['direct', direct, proc(null, base), true],
        ['direct', direct, proc('text', base), true],
        ['direct', direct, proc([1], base), true],
        ['direct', direct, proc(ctx(direct, { turnIndex: '0' }), base), true],
        ['direct', direct, proc(ctx(direct, { throughTurnIndex: undefined }), base), true],
        ['direct', direct, proc(ctx(direct, { injectedAt: 5 }), base), true],
        ['direct', direct, proc(ctx(direct, { turnIndex: 7 }), base), true],
        ['direct', direct, proc(ctx(direct, { turnIndex: 1 }), base), true],
        ['direct', direct, proc(ctx(direct), [user(0, 'hi'), assistant(1)]), true],
        ['direct', direct, proc(ctx(direct, { throughTurnIndex: 9 }), base), true],
        ['direct', direct, proc(ctx(direct, { turnIndex: 1, throughTurnIndex: 0 }), [assistant(0), user(1, direct)]), true],
        ['direct', direct, proc(ctx(direct), [...base, assistant(2, { displayOnly: true })]), true],
        ['direct', direct, proc(ctx(direct), [...base, assistant(2, { timeline: [{ type: 'compaction', compaction: { phase: 'completed' } }] })]), true],
        ['direct', direct, proc(ctx(direct), [...base, assistant(2, { timeline: [{ type: 'compaction', compaction: { phase: 'started' } }] })]), true],
        ['direct', direct, proc(ctx(direct), base, { state: 'completed', completedAt: '2026-02-01T00:00:00.000Z' }), true],
        ['direct', direct, proc(ctx(direct), base, { state: 'completed', completedAt: '2025-02-01T00:00:00.000Z' }), true],
        ['direct', direct, proc(ctx(direct), base, { state: 'running', completedAt: '2026-02-01T00:00:00.000Z' }), true],
        ['direct', direct, proc(ctx(direct, { injectedAt: 'not a date' }), base, { state: 'completed', completedAt: '2026-02-01T00:00:00.000Z' }), true],
        ['direct', direct, proc(ctx(direct), base, { state: 'completed', completedAt: true }), true],
        ['direct', direct, proc(ctx(direct, { turnIndex: NaN }), base), true],
        ['direct', lone, proc(ctx(lone), loneTurns), true],
        ['direct', lone, proc(ctx(lone.replace('\uD800', '\uFFFD')), loneTurns), true],
        ['direct', lone, proc(ctx(lone), [user(0, `${lone.replace('\uD800', '\uDC00')}\n\nhi`), assistant(1)]), true],
        ['direct', direct, proc(ctx(direct), [user(0, `${direct}\n\nhi`), { turnIndex: 1, role: 'assistant', content: 'a\uDC00' }]), true],
    ];
    for (const [selected, block, process, canResume] of styleCases) {
        chatStyle.push(enc({ selected, ...(block === undefined ? {} : { block }), ...(process === undefined ? {} : { process: JSON.parse(JSON.stringify(process, (k, v) => Number.isNaN(v) ? '$NaN' : v)) }), canResume, out: style.shouldInjectChatStyle(selected, block, process, canResume) }));
    }

    // ------------------------------------------------------------------------
    // Titles
    // ------------------------------------------------------------------------
    const scriptTitles = [];
    for (const script of ['npm install', '# c\n\n  git status  \nnext', 'a'.repeat(70), '', '# only\n#comments', '   \n  \n', `${'x'.repeat(59)}\uD83D\uDE00tail`, '\t\u00A0 #indented comment\nreal', 'line\r\nnext', '\uFEFFbom']) {
        scriptTitles.push(enc({ script, out: titles.deriveScriptTitle(script) }));
    }
    const titlePrompts = [];
    for (const [userText, assistantText, answer] of [
        ['Why is the build red?', 'The test failed.', '  "Build failure."  '],
        ['<coc-chat-mode>\nask\n</coc-chat-mode>\n\nFix the flaky test', '', 'Flaky test fix'],
        ['u'.repeat(399) + '\uD83D\uDE00', '  ' + 'a'.repeat(450) + '  ', '...'],
        ['  spaced  ', '   ', '"Quoted" title.'],
        ['lone \uDC00 user', 'lone \uD800 reply', '\uD800 title'],
    ]) {
        let prompt;
        let updated;
        const svc = new titles.TitleGenerationService({
            store: { getProcess: async () => ({ id: 'p', metadata: {} }), updateProcess: async (_id, patch) => { updated = patch.title; } },
            resolveAiService: () => ({ transform: async (p, opts) => { prompt = p; return { success: true, text: answer, effectiveModel: opts.model }; } }),
        });
        svc.generateIfNeeded('p', [{ role: 'user', content: userText }, { role: 'assistant', content: assistantText }]);
        await svc.inFlightByProcessId.get('p');
        titlePrompts.push(enc({ user: userText, assistant: assistantText, prompt, answer, title: updated ?? null }));
    }

    const golden = { root: root.replace(/\\/g, '/'), files: FILES, cases, oneDrive, unified, paths, chatStyle, scriptTitles, titlePrompts };
    fs.writeFileSync(path.join(__dirname, 'golden.json'), `${JSON.stringify(golden, null, 2)}\n`);
    fs.rmSync(root, { recursive: true, force: true });
    console.log(`wrote ${cases.length} cases, ${unified.length} unified, ${paths.length} path, ${chatStyle.length} style, ${scriptTitles.length + titlePrompts.length} title scenarios`);
}

main().catch(error => { console.error(error); process.exit(1); });
