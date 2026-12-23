#!/usr/bin/env node
/**
 * Records what coc's TypeScript skills folder answered before
 * `skills::mirror` and `skills::lists` replaced it.
 *
 *   NODE_PATH=<repo>/node_modules node generate-golden.cjs golden.json <old server dist>
 *
 * - `mirror`: one startup sync into a provider's folder: which skills were
 *   copied, updated or failed, and the target folder afterwards.
 * - `lists`: a workspace's skills from every folder it reads. `request` holds
 *   what coc looks up itself (member repos, extra folders, OneDrive folders).
 * - `global`: the global folder's skills in usage order.
 *
 * Each case starts from its own `files` (path to text; `links` need Unix). The
 * base folder is written `<base>`.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const [out, serverDir] = process.argv.slice(2);
const old = file => require(path.join(path.resolve(serverDir), file));
const resolver = old('executors/skill-config-resolver.js');
const endev = old('endev/endev-detector.js');
const mirror = old('skills/skill-mirror.js');
const handler = old('skills/skill-handler.js');

let base;
const real = v => JSON.parse(JSON.stringify(v).split('<base>').join(base));
const scrub = v => JSON.parse(JSON.stringify(v ?? null).split(base).join('<base>').replace(/\.tmp\.\d+/g, '.tmp.<now>'));

function lay({ files = {}, links = {} }) {
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'skill-lists-')));
    for (const [file, text] of Object.entries(files)) {
        const target = path.join(base, file);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        if (text === null) fs.mkdirSync(target, { recursive: true });
        else fs.writeFileSync(target, text.split('<base>').join(base));
    }
    for (const [file, to] of Object.entries(links)) {
        fs.mkdirSync(path.dirname(path.join(base, file)), { recursive: true });
        fs.symlinkSync(to.split('<base>').join(base), path.join(base, file));
    }
}

function tree(dir, rel = '', found = {}) {
    for (const entry of fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }) : []) {
        const name = rel + entry.name;
        const full = path.join(dir, entry.name);
        if (entry.isSymbolicLink()) found[name] = { link: fs.readlinkSync(full) };
        else if (entry.isDirectory()) { found[`${name}/`] = null; tree(full, `${name}/`, found); }
        else found[name] = fs.readFileSync(full, 'utf8');
    }
    return found;
}

const md = (version, body = 'Body') => `---\ndescription: ${body}\n${version ? `metadata:\n  version: ${version}\n` : ''}---\n${body}\n`;
const marker = (name, version) => JSON.stringify({ source: 'coc-bundled', name, version }, null, 2);

const SOURCE = {
    'skills/new/SKILL.md': md('1.0.0', 'new'),
    'skills/new/references/ref.md': 'ref',
    'skills/new/scripts/deep/run.sh': 'run',
    'skills/noversion/SKILL.md': md('', 'noversion'),
    'skills/older/SKILL.md': md('2.0.0', 'older'),
    'skills/same/SKILL.md': md('1.0.0', 'same source'),
    'skills/newer/SKILL.md': md('1.0.0', 'newer source'),
    'skills/odd/SKILL.md': md('banana', 'odd source'),
    'skills/user/SKILL.md': md('9.0.0', 'user source'),
    'skills/badmarker/SKILL.md': md('9.0.0', 'badmarker source'),
    'skills/othermarker/SKILL.md': md('9.0.0', 'othermarker source'),
    'skills/noname/SKILL.md': md('9.0.0', 'noname source'),
    'skills/lostversion/SKILL.md': md('9.0.0', 'lostversion source'),
    'skills/.system/SKILL.md': md('1.0.0', 'system'),
    'skills/.dotted/SKILL.md': md('1.0.0', 'dotted'),
    'skills/empty': null,
    'skills/loose.md': 'not a folder',
};
const targets = (file, mark) => ({
    [file('older')]: md('1.0.0', 'older target'), [mark('older')]: marker('older', '1.0.0'),
    [file('same')]: md('1.0.0', 'same target'), [mark('same')]: marker('same', '1.0.0'),
    [file('newer')]: md('3.0.0', 'newer target'), [mark('newer')]: marker('newer', '3.0.0'),
    [file('odd')]: md('1.0.0', 'odd target'), [mark('odd')]: marker('odd'),
    [file('user')]: md('1.0.0', 'mine'),
    [file('badmarker')]: md('1.0.0', 'badmarker target'), [mark('badmarker')]: '{ nope',
    [file('othermarker')]: md('1.0.0', 'othermarker target'), [mark('othermarker')]: '{"source":"me","name":"othermarker"}',
    [file('noname')]: md('1.0.0', 'noname target'), [mark('noname')]: '{"source":"coc-bundled","name":""}',
    [file('lostversion')]: 'no frontmatter', [mark('lostversion')]: marker('lostversion', '1.0.0'),
});
const claude = targets(n => `to/${n}.md`, n => `to/.coc-${n}.json`);
const codex = { ...targets(n => `to/${n}/SKILL.md`, n => `to/${n}/.coc-skill.json`), 'to/older/stale.md': 'goes away' };

const MIRROR = [
    { name: 'fresh target', files: SOURCE },
    { name: 'existing target', files: SOURCE, existing: true },
    { name: 'no source folder', files: {} },
    { name: 'nothing installed', files: { 'skills/loose.md': 'x' } },
    { name: 'links', unix: true, files: { 'skills/linked/SKILL.md': md('1.0.0', 'linked'), 'skills/linked/a.md': 'a', 'elsewhere/SKILL.md': md('1.0.0', 'elsewhere') }, links: { 'skills/linked/rel.md': 'a.md', 'skills/linked/abs.md': '<base>/skills/linked/a.md', 'skills/linked/dir': '../../elsewhere', 'skills/outside': '../elsewhere' } },
    { name: 'dangling target link', unix: true, files: { 'skills/a/SKILL.md': md('1.0.0', 'a') }, links: { 'to/a': 'gone', 'to/a.md': 'gone' } },
    { name: 'target is a file', unix: true, files: { 'skills/a/SKILL.md': md('1.0.0', 'a'), to: 'file' } },
];

const skill = (folder, name, description = `${folder} ${name}`) => [`${folder}/${name}/SKILL.md`, `---\ndescription: ${description}\n---\n# ${name}\n`];
const skills = (...items) => Object.fromEntries(items.map(([folder, ...names]) => names.map(n => skill(folder, n))).flat());
const ws = (id, rootPath, more = {}) => ({ id, rootPath, ...more });
const all = skills(
    ['repo/.github/skills', 'repo-only', 'everywhere'],
    ['member-a/.github/skills', 'a-only', 'both-members', 'everywhere'],
    ['member-b/.github/skills', 'b-only', 'both-members'],
    ['member-b/skills', 'not-probed'],
    ['data/skills', 'global-only', 'everywhere', 'zeta', 'Alpha', 'élan'],
    ['configured', 'conf-root', 'everywhere', 'global-only'],
    ['configured/.github/skills', 'conf-github', 'conf-root'],
    ['configured/skills', 'conf-plain', 'conf-github'],
    ['home/shared', 'home-shared'],
    ['repo/tools', 'tool', 'everywhere', 'conf-plain'],
    ['other/.github/skills', 'from-other', 'tool'],
    ['cloud/one/.github/skills', 'cloud-one', 'everywhere', 'tool'],
    ['cloud/one/skills', 'cloud-two', 'cloud-one'],
);
const FULL = {
    workspace: ws('ws-a', '<base>/repo'), dataDir: '<base>/data', homeDir: '<base>/home',
    members: [], extraFolders: ['tools', '<base>/other/.github/skills', '<base>/missing'],
    globalExtraFolders: ['<base>/configured', '~/shared', '~', 'relative/skills', '  ', ''],
    oneDriveDirs: ['<base>/cloud/one/.github/skills', '<base>/cloud/one/skills', '<base>/cloud/missing'],
    workspaces: [ws('ws-a', '<base>/repo'), ws('ws-o', '<base>/other')],
};
const prefs = text => ({ 'data/repos/ws-a/preferences.json': text });
const LISTS = [
    { name: 'every folder', files: all, request: FULL },
    { name: 'no data folder', files: all, request: { ...FULL, dataDir: undefined } },
    { name: 'repo only', files: all, request: { ...FULL, dataDir: undefined, extraFolders: [], globalExtraFolders: [], oneDriveDirs: [] } },
    { name: 'member repos', files: all, request: { ...FULL, workspace: ws('group-x', '<base>/empty'), members: [{ workspaceId: 'ws-ma', name: 'Repo A', rootPath: '<base>/member-a' }, { workspaceId: 'ws-mb', rootPath: '<base>/member-b' }] } },
    { name: 'linked repo by trailing slash', files: all, request: { ...FULL, extraFolders: ['<base>/other/.github/skills/', '<base>/other'] } },
    { name: 'own skills folder as extra', files: all, request: { ...FULL, extraFolders: ['.github/skills', '../other/.github/skills'] } },
    { name: 'usage order', files: { ...all, ...prefs(JSON.stringify({ skillUsageMap: { tool: '2026-01-02T00:00:00.000Z', zeta: '2026-01-03T00:00:00.000Z', 'cloud-two': '2026-01-01T00:00:00.000Z', gone: '2026-02-01T00:00:00.000Z', Alpha: '' } })) }, request: FULL },
    { name: 'empty usage map sorts by name', files: { ...all, ...prefs('{"skillUsageMap":{}}') }, request: FULL },
    { name: 'no usage map', files: { ...all, ...prefs('{"other":1}') }, request: FULL },
    { name: 'null usage map', files: { ...all, ...prefs('{"skillUsageMap":null}') }, request: FULL },
    { name: 'broken preferences', files: { ...all, ...prefs('{ nope') }, request: FULL },
    { name: 'null preferences', files: { ...all, ...prefs('null') }, request: FULL },
    { name: 'details', files: { 'repo/.github/skills/full/SKILL.md': '---\ndescription: d\nversion: 1.2.0\nvariables: [a, b]\noutput: [x]\n---\nBody', 'repo/.github/skills/full/references/r.md': 'r', 'repo/.github/skills/full/scripts/s.sh': 's', 'repo/.github/skills/blank/SKILL.md': '', 'repo/.github/skills/none/other.md': 'x' }, request: FULL },
    { name: 'nothing there', files: {}, request: FULL },
];
const G = { ...skills(['data/skills', 'b', 'a', 'C', 'é', 'd10', 'd9']) };
const gprefs = text => ({ 'data/preferences.json': text });
const GLOBAL = [
    { name: 'no preferences', files: G },
    { name: 'usage', files: { ...G, ...gprefs('{"globalSkillUsage":{"é":"2026-01-01T00:00:00Z","b":"2026-01-02T00:00:00Z"}}') } },
    { name: 'usage is text', files: { ...G, ...gprefs('{"globalSkillUsage":"x"}') } },
    { name: 'usage is a list', files: { ...G, ...gprefs('{"globalSkillUsage":[]}') } },
    { name: 'broken preferences', files: { ...G, ...gprefs('nope') } },
    { name: 'no skills folder', files: gprefs('{"globalSkillUsage":{}}') },
];

(async () => {
    const golden = { mirror: [], lists: [], global: [] };
    for (const [layout, target, existing] of [['commands', mirror.CLAUDE_SKILL_MIRROR, claude], ['folders', mirror.CODEX_SKILL_MIRROR, codex]]) {
        for (const c of MIRROR) {
            const files = { ...c.files, ...(c.existing ? existing : {}) };
            lay({ files, links: c.links });
            const dir = path.join(base, 'to');
            const names = fs.existsSync(path.join(base, 'skills')) ? fs.readdirSync(path.join(base, 'skills'), { withFileTypes: true }).filter(e => e.isDirectory() && e.name !== '.system').map(e => e.name) : [];
            const results = await mirror.mirrorBundledSkills({ ...target, dir: () => dir }, path.join(base, 'skills'), names);
            golden.mirror.push({
                name: c.name, layout, ...(c.unix ? { unix: true } : {}), files, links: c.links,
                results: scrub(results.filter(r => !r.status.startsWith('skipped'))),
                tree: scrub(fs.statSync(dir, { throwIfNoEntry: false })?.isFile() ? null : tree(dir)),
            });
        }
    }
    const homedir = os.homedir;
    for (const c of LISTS) {
        lay(c);
        const r = real(c.request);
        os.homedir = () => r.homeDir;
        resolver.resolveRepoGroupMemberSkillRoots = async () => r.members;
        resolver.resolveDefaultOneDriveSkillDirs = async () => r.oneDriveDirs;
        endev.getEffectiveEnDevExtraSkillFolders = async () => r.extraFolders;
        const found = await handler.loadSkillsForWorkspace(r.workspace, r.dataDir, { getWorkspaces: async () => r.workspaces }, { globalExtraFolders: r.globalExtraFolders });
        os.homedir = homedir;
        golden.lists.push({ ...c, skills: scrub(found) });
    }
    for (const c of GLOBAL) {
        lay(c);
        const found = await handler.readInstalledSkills(path.join(base, 'data', 'skills'));
        let usage;
        try { usage = JSON.parse(fs.readFileSync(path.join(base, 'data', 'preferences.json'), 'utf8')).globalSkillUsage; } catch { /* unsorted */ }
        golden.global.push({ ...c, skills: scrub(usage && typeof usage === 'object' ? handler.sortSkillsByUsage(found, usage) : found) });
    }
    fs.writeFileSync(out, `${JSON.stringify(golden, null, 1)}\n`);
})();
