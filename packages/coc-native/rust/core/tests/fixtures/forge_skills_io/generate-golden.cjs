#!/usr/bin/env node
// Records what forge's pre-port skills and discovery code (skill resolver,
// source detection, scanner, installer, bundled skills, updater, My Work
// skills, repo instructions and prompt files) answered for the scenarios in
// this file, as golden.json. Every scenario builds its own temp tree; paths
// under it are written as `<ROOT>`. GitHub, `gh` and ClawHub calls go to a
// fake that answers from the scenario's `remote` table and records each call.
//
// Run with a copy of the pre-port forge build (the copy's
// `resources/bundled-skills` and `resources/my-work-skills` are pointed at the
// scenario's `bundled/` and `mywork/` folders):
//   NODE_PATH=<repo>/node_modules node generate-golden.cjs <copy>/dist
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const dist = path.resolve(process.argv[2] || '');
if (!process.argv[2]) throw new Error('usage: generate-golden.cjs <copy of forge dist>');
const resources = path.join(dist, '..', 'resources');

const execUtils = require(path.join(path.dirname(require.resolve('@plusplusoneplusplus/coc-core')), 'platform/exec-utils.js'));
const httpUtils = require(path.join(dist, 'utils/http-utils.js'));
const resolver = require(path.join(dist, 'skills/skill-resolver.js'));
const source = require(path.join(dist, 'skills/source-detector.js'));
const scanner = require(path.join(dist, 'skills/skill-scanner.js'));
const installer = require(path.join(dist, 'skills/skill-installer.js'));
const bundled = require(path.join(dist, 'skills/bundled-skills-provider.js'));
const updater = require(path.join(dist, 'skills/skill-updater.js'));
const myWork = require(path.join(dist, 'skills/my-work-skills-provider.js'));
const instructions = require(path.join(dist, 'discovery/instruction-files.js'));
const prompts = require(path.join(dist, 'discovery/prompt-files.js'));

const b64 = (text) => Buffer.from(text, 'utf-8').toString('base64').replace(/(.{60})/g, '$1\n');

// ---------------------------------------------------------------------------
// Trees: relpath -> string (file) | { dir: true } | { link: relative target }
// | { prefix?, repeat, times } (a file of `prefix + repeat.repeat(times)`)
// ---------------------------------------------------------------------------

const FULL_SKILL = [
    '---',
    'name: good-skill',
    'description: "A good skill"',
    'version: 1.2.3',
    'variables: [input, "other", \'third\']',
    'output: [summary]',
    '---',
    '',
    '# Good',
    '',
    'Do the good thing.',
    '',
].join('\n');

const trees = {
    resolve: {
        'ws/.github/skills/good/SKILL.md': FULL_SKILL,
        'ws/.github/skills/plain/SKILL.md': 'Just a prompt with no frontmatter.\n',
        'ws/.github/skills/empty/SKILL.md': '---\nname: empty\n---\n   \n',
        'ws/.github/skills/nofile/README.md': 'not a skill',
        'ws/.github/skills/isdir/SKILL.md': { dir: true },
        'ws/.github/skills/crlf/SKILL.md': '---\r\ndescription: crlf\r\nmetadata:\r\n  version: 0.9.0\r\n---\r\nBody\r\n',
        'ws/.github/skills/x..y/SKILL.md': 'dots',
        'ws/custom/alt/SKILL.md': '---\ndescription: alt\n---\nAlt body',
        'abs/skills/abs-skill/SKILL.md': 'Absolute body',
    },
    source: {
        'ws/local/SKILL.md': 'x',
        'ws/with space/SKILL.md': 'x',
        'cwd/here/SKILL.md': 'x',
        'home/hs/SKILL.md': 'x',
        'abs/SKILL.md': 'x',
    },
    scanLocal: {
        'src/single/SKILL.md': '# Single Title\n\nSingle description line.\n',
        'src/multi/a/SKILL.md': '---\ndescription: from fm\n---\n# A\nFirst prose of A',
        'src/multi/b/SKILL.md': '',
        'src/multi/c/README.md': 'no skill',
        'src/multi/d/SKILL.md': '# Only Heading',
        'src/multi/file.txt': 'file',
        'src/multi/link': { link: 'a' },
        'src/none/x/y.txt': 'y',
        'install/a/SKILL.md': 'old a',
    },
    installLocal: {
        'src/multi/a/SKILL.md': '# A\nA desc',
        'src/multi/a/scripts/run.sh': '#!/bin/sh\necho a\n',
        'src/multi/a/references/deep/note.md': 'deep note',
        'src/multi/a/linked.md': { link: 'SKILL.md' },
        'src/multi/b/SKILL.md': '# B\nB desc',
        'install/b/SKILL.md': 'old b',
        'install/b/stale.txt': 'stale',
    },
    remote: {
        'install/existing/SKILL.md': 'already here',
    },
    bundled: {
        'bundled/go-deep/SKILL.md': '---\nname: go-deep\nversion: 2.0.0\n---\nGo deep v2',
        'bundled/go-deep/references/r.md': 'reference',
        'bundled/delegate/SKILL.md': '---\nname: delegate\n---\nNo version',
        'bundled/rethink/SKILL.md': '---\nname: rethink\nmetadata:\n  version: 1.5.0\n---\nRethink',
        'bundled/cron/SKILL.md': '---\nversion: "1.0.0"\n---\nCron',
        'bundled/artifact/README.md': 'no SKILL.md here',
        'bundled/canvas/SKILL.md': '---\nversion: 3.1.0\n---\nCanvas',
        'bundled/canvas/scripts/a/b.py': 'print(1)',
        'bundled/why/SKILL.md': '---\nversion: 1.0\n---\nWhy (two-part version)',
        'bundled/how/SKILL.md': '---\nversion: 0.0.1\n---\nHow',
        'mywork/swe-1on1-notes/SKILL.md': '---\nversion: 1.0.0\n---\n1on1',
        'mywork/swe-1on1-notes/templates/t.md': 'template',
        'global/go-deep/SKILL.md': '---\nversion: 1.0.0\n---\nGo deep v1',
        'global/go-deep/old.txt': 'old',
        'global/delegate/SKILL.md': '---\nversion: 1.0.0\n---\ninstalled delegate',
        'global/rethink/SKILL.md': 'unversioned installed rethink',
        'global/cron/SKILL.md': '---\nversion: 1.0.0\n---\nsame cron',
        'global/canvas/SKILL.md': '---\nversion: 9.0.0\n---\nnewer canvas',
        'global/why/SKILL.md': '---\nversion: 0.5.0\n---\nwhy',
        'global/how/README.md': 'no SKILL.md installed',
        'files/meta.md': '---\nmetadata:\n  version: 4.5.6\n---\n',
        'files/both.md': '---\nversion: 1.0.0\nmetadata:\n  version: 2.0.0\n---\n',
        'files/none.md': 'no frontmatter',
        'files/dir.md': { dir: true },
    },
    instructions: {
        'all/.github/coc/instructions.md': '  Base rules.  \n',
        'all/.github/coc/instructions-ask.md': '\nAsk rules\n',
        'all/.github/coc/instructions-plan.md': '   \n',
        'all/.github/coc/instructions-autopilot.md': 'Autopilot rules',
        'modeonly/.github/coc/instructions-plan.md': 'Plan only',
        'baseonly/.github/coc/instructions.md': 'Base only',
        'dirbase/.github/coc/instructions.md': { dir: true },
        'dirbase/.github/coc/instructions-ask.md': 'ask after unreadable base',
        'big/.github/coc/instructions.md': { repeat: 'é', times: 30000 },
        'big/.github/coc/instructions-ask.md': 'a'.repeat(100),
        'bigsurrogate/.github/coc/instructions.md': { prefix: 'a', repeat: '😀', times: 30000 },
    },
    prompts: {
        'repo/.github/prompts/fix-bug.prompt.md': 'fix',
        'repo/.github/prompts/notes.md': 'not a prompt',
        'repo/.github/prompts/nested/deeper/a.prompt.md.prompt.md': 'double',
        'repo/.github/prompts/nested/b.prompt.md': 'b',
        'repo/.github/prompts/link.prompt.md': { link: 'fix-bug.prompt.md' },
        'repo/.github/prompts/dirlink': { link: 'nested' },
        'repo/other/c.prompt.md': 'c',
        'repo/afile.prompt.md': 'file location',
        'outside/o.prompt.md': 'o',
    },
};

function build(root, tree) {
    for (const [rel, spec] of Object.entries(tree)) {
        const full = path.join(root, rel);
        if (typeof spec === 'string') {
            fs.mkdirSync(path.dirname(full), { recursive: true });
            fs.writeFileSync(full, spec);
        } else if (spec.repeat !== undefined) {
            fs.mkdirSync(path.dirname(full), { recursive: true });
            fs.writeFileSync(full, (spec.prefix ?? '') + spec.repeat.repeat(spec.times));
        } else if (spec.dir) {
            fs.mkdirSync(full, { recursive: true });
        } else if (spec.link) {
            fs.mkdirSync(path.dirname(full), { recursive: true });
            fs.symlinkSync(spec.link, full);
        }
    }
}

/** Files (with text) and empty directories under `dir`, links reported as links. */
function snapshot(dir) {
    const out = {};
    const walk = (abs, rel) => {
        let entries;
        try { entries = fs.readdirSync(abs, { withFileTypes: true }); } catch { return; }
        if (entries.length === 0 && rel) out[rel] = { dir: true };
        for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
            const childAbs = path.join(abs, e.name);
            const childRel = rel ? `${rel}/${e.name}` : e.name;
            if (e.isSymbolicLink()) out[childRel] = { link: fs.readlinkSync(childAbs) };
            else if (e.isDirectory()) walk(childAbs, childRel);
            else out[childRel] = fs.readFileSync(childAbs, 'utf-8');
        }
    };
    walk(dir, '');
    return out;
}

// ---------------------------------------------------------------------------
// Fake remote: `gh` through execAsync, GitHub API through httpGetJson, pages
// and raw files through httpDownload.
// ---------------------------------------------------------------------------

let remote = null;
let calls = [];
execUtils.execAsync = async (cmd) => {
    calls.push(`exec:${cmd}`);
    if (cmd === 'gh --version') {
        if (remote.gh) return { stdout: 'gh version 2.0.0', stderr: '' };
        throw new Error('Command failed: gh --version\n/bin/sh: 1: gh: not found\n');
    }
    const answer = remote.exec?.[cmd];
    if (answer && 'stdout' in answer) return { stdout: answer.stdout, stderr: '' };
    throw new Error(answer?.error ?? `Command failed: ${cmd}\ngh: Not Found (HTTP 404)\n`);
};
httpUtils.httpGetJson = async (url) => {
    calls.push(`json:${url}`);
    const answer = remote.json?.[url];
    if (answer && 'value' in answer) return JSON.parse(JSON.stringify(answer.value));
    throw new Error(answer?.error ?? 'HTTP 404: {"message":"Not Found"}');
};
httpUtils.httpDownload = async (url) => {
    calls.push(`download:${url}`);
    const answer = remote.download?.[url];
    if (answer && 'text' in answer) return answer.text;
    throw new Error(answer?.error ?? 'HTTP 404: Not Found');
};

// ---------------------------------------------------------------------------
// Scenario runner
// ---------------------------------------------------------------------------

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-skills-golden-'));
let caseNo = 0;
let ROOT = '';

function sub(value) {
    if (typeof value === 'string') return value.split('<ROOT>').join(ROOT);
    if (Array.isArray(value)) return value.map(sub);
    if (value && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, sub(v)]));
    }
    return value;
}

function unsub(value) {
    let text = JSON.stringify(value === undefined ? null : value);
    const bundledDir = path.join(resources, 'bundled-skills');
    const myWorkDir = path.join(resources, 'my-work-skills');
    text = text.split(bundledDir).join('<ROOT>/bundled');
    text = text.split(myWorkDir).join('<ROOT>/mywork');
    text = text.split(ROOT).join('<ROOT>');
    return JSON.parse(text);
}

/** Long strings as their UTF-16 length and the SHA-256 of their UTF-8 bytes. */
function shorten(value) {
    if (typeof value === 'string' && value.length > 2000) {
        const sha256 = require('crypto').createHash('sha256').update(Buffer.from(value, 'utf-8')).digest('hex');
        return { $long: { length: value.length, sha256 } };
    }
    if (Array.isArray(value)) return value.map(shorten);
    if (value && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, shorten(v)]));
    }
    return value;
}

function errorOf(err) {
    const out = { name: err.name, message: err.message };
    if (err.skillName !== undefined) out.skillName = err.skillName;
    if (err.searchedPath !== undefined) out.searchedPath = err.searchedPath;
    return { error: out };
}

const cases = [];

async function run(op, treeName, args, fn, extra = {}) {
    ROOT = path.join(scratch, `c${caseNo++}`);
    fs.mkdirSync(ROOT, { recursive: true });
    ROOT = fs.realpathSync(ROOT);
    build(ROOT, trees[treeName]);
    fs.mkdirSync(resources, { recursive: true });
    for (const [name, dir] of [['bundled-skills', 'bundled'], ['my-work-skills', 'mywork']]) {
        fs.rmSync(path.join(resources, name), { force: true, recursive: true });
        fs.symlinkSync(path.join(ROOT, dir), path.join(resources, name));
    }
    remote = extra.remote ?? { gh: false };
    calls = [];
    scanner._resetGhCliCache();
    const realArgs = sub(args);
    let result;
    try {
        result = { ok: await fn(...realArgs) };
    } catch (err) {
        result = errorOf(err);
    }
    const entry = { op, tree: treeName, args, result: shorten(unsub(result)) };
    if (extra.remote) {
        entry.remote = extra.remote;
        entry.calls = unsub(calls);
    }
    if (extra.snapshot) entry.after = unsub(snapshot(path.join(ROOT, extra.snapshot)));
    if (extra.snapshot) entry.snapshot = extra.snapshot;
    cases.push(entry);
}

async function main() {
    // --- resolver -----------------------------------------------------------
    const resolveCases = [
        ['good', '<ROOT>/ws'], ['plain', '<ROOT>/ws'], ['empty', '<ROOT>/ws'], ['nofile', '<ROOT>/ws'],
        ['isdir', '<ROOT>/ws'], ['missing', '<ROOT>/ws'], ['', '<ROOT>/ws'], ['a/b', '<ROOT>/ws'],
        ['a\\b', '<ROOT>/ws'], ['..', '<ROOT>/ws'], ['x..y', '<ROOT>/ws'], ['crlf', '<ROOT>/ws'],
        ['alt', '<ROOT>/ws', 'custom'], ['alt', '<ROOT>/ws', '<ROOT>/ws/custom'],
        ['alt', '<ROOT>/ws', './custom/../custom/'], ['abs-skill', '<ROOT>/ws', '<ROOT>/abs/skills'],
        ['good', '<ROOT>/ws/'], ['good', '<ROOT>/ws/../ws'], ['good', '<ROOT>/nowhere'],
        ['abs-skill', '<ROOT>/ws', '../abs/skills'],
    ];
    for (const args of resolveCases) {
        await run('resolveSkillSync', 'resolve', args, (...a) => resolver.resolveSkillWithDetailsSync(...a));
        await run('resolveSkill', 'resolve', args, (...a) => resolver.resolveSkillWithDetails(...a));
    }

    // --- source detection ---------------------------------------------------
    const home = os.homedir;
    const cwd = process.cwd();
    const detectInputs = [
        '', '   ', 'https://github.com/o/r', 'github.com/o/r/tree/dev/skills/x', 'http://github.com/o',
        'https://github.com/', 'https://github.com/o/r/blob/main/skills/x/SKILL.md', 'https://github.com/o/r/extra/path/',
        'clawhub.ai/o/s', 'https://clawhub.ai/o', 'http://clawhub.ai/owner/slug/more', '  ./local  ', './missing',
        '../ws/local', 'local', '<ROOT>/abs', '<ROOT>/nope', '<ROOT>/ws/../abs/', '~/hs', '~', '~/nope',
        'random-word', 'C:\\x', 'c:/x', '\\\\server\\share', './with space', '.', './', '../',
    ];
    for (const input of detectInputs) {
        for (const workspaceRoot of ['<ROOT>/ws', undefined]) {
            await run('detectSource', 'source', [input, workspaceRoot], (i, w) => {
                process.chdir(path.join(ROOT, 'cwd'));
                os.homedir = () => path.join(ROOT, 'home');
                try {
                    return source.detectSource(i, w);
                } finally {
                    os.homedir = home;
                    process.chdir(cwd);
                }
            });
        }
    }

    // --- ClawHub ------------------------------------------------------------
    const clawhubCases = [
        [{ html: '<a href="https://github.com/acme/tool">x</a> <a href="https://github.com/acme/my-skill">y</a>' }, 'acme', 'My-Skill'],
        [{ html: 'see https://github.com/openclaw/clawhub and https://github.com/a/b.git' }, 'o', 's'],
        [{ html: 'only https://github.com/openclaw/clawhub here' }, 'o', 's'],
        [{ error: 'HTTP 500: boom' }, 'o', 's'],
        [{ html: '' }, 'o', 's'],
    ];
    for (const [page, owner, slug] of clawhubCases) {
        const url = `https://clawhub.ai/${owner}/${slug}`;
        const r = { gh: false, download: { [url]: page.html !== undefined ? { text: page.html } : { error: page.error } } };
        await run('resolveClawHub', 'remote', [{ type: 'clawhub', clawhub: { owner, slug } }],
            (s) => source.resolveClawHubToGitHub(s), { remote: r });
    }
    await run('resolveClawHub', 'remote', [{ type: 'clawhub' }], (s) => source.resolveClawHubToGitHub(s), { remote: { gh: false } });

    // --- local scan -----------------------------------------------------------
    for (const local of ['<ROOT>/src/single', '<ROOT>/src/multi', '<ROOT>/src/none', '<ROOT>/src/missing', '<ROOT>/src/multi/file.txt']) {
        await run('scan', 'scanLocal', [{ type: 'local', localPath: local }, '<ROOT>/install'], (s, i) => scanner.scanForSkills(s, i));
    }
    for (const bad of [{ type: 'local' }, { type: 'github' }, { type: 'clawhub', clawhub: { owner: 'o', slug: 's' } }, { type: 'bundled' }]) {
        await run('scan', 'scanLocal', [bad, '<ROOT>/install'], (s, i) => scanner.scanForSkills(s, i));
    }

    // --- GitHub scan (fake gh / HTTP) -----------------------------------------
    const gh = (o, r, p, b = 'main') => `gh api repos/${o}/${r}/contents/${p}?ref=${b}`;
    const api = (o, r, p, b = 'main') => `https://api.github.com/repos/${o}/${r}/contents/${p}?ref=${b}`;
    const skillFile = (text) => ({ name: 'SKILL.md', type: 'file', content: b64(text) });
    const src = (p = '', branch = 'main') => ({ type: 'github', github: { owner: 'o', repo: 'r', branch, path: p } });
    const ghScans = [
        ['gh dirs', src('skills'), {
            [gh('o', 'r', 'skills')]: { stdout: JSON.stringify([{ name: 'a', type: 'dir' }, { name: 'existing', type: 'dir' }, { name: 'nope', type: 'dir' }, { name: 'f.md', type: 'file' }]) },
            [gh('o', 'r', 'skills/a/SKILL.md')]: { stdout: JSON.stringify(skillFile('# A\nA from gh')) },
            [gh('o', 'r', 'skills/existing/SKILL.md')]: { stdout: JSON.stringify({ name: 'SKILL.md', type: 'file' }) },
        }],
        ['gh root skill file', src(''), {
            [gh('o', 'r', '')]: { stdout: JSON.stringify([{ name: 'SKILL.md', type: 'file' }, { name: 'x', type: 'dir' }]) },
            [gh('o', 'r', '/SKILL.md')]: { stdout: JSON.stringify(skillFile('---\ndescription: d\n---\n# T\nroot body')) },
        }],
        ['gh listing fails, single skill', src('skills/one', 'dev'), {
            [gh('o', 'r', 'skills/one/SKILL.md', 'dev')]: { stdout: JSON.stringify(skillFile('one')) },
        }],
        ['gh listing fails', src('nowhere'), {}],
        ['gh unparseable listing', src('p'), {
            [gh('o', 'r', 'p')]: { stdout: 'not json' },
            [gh('o', 'r', 'p/SKILL.md')]: { stdout: 'also not json' },
        }],
        ['gh no skills', src('p'), {
            [gh('o', 'r', 'p')]: { stdout: JSON.stringify([{ name: 'x', type: 'dir' }]) },
            [gh('o', 'r', 'p/x/SKILL.md')]: { stdout: JSON.stringify({ name: 'OTHER.md' }) },
        }],
        ['gh single object listing', src('p'), {
            [gh('o', 'r', 'p')]: { stdout: JSON.stringify({ name: 'SKILL.md', type: 'file', content: b64('# H\nobject') }) },
            [gh('o', 'r', 'p/SKILL.md')]: { stdout: JSON.stringify(skillFile('# H\nobject')) },
        }],
        ['gh description without content', src(''), {
            [gh('o', 'r', '')]: { stdout: JSON.stringify([{ name: 'a', type: 'dir' }]) },
            [gh('o', 'r', 'a/SKILL.md')]: { stdout: JSON.stringify({ name: 'SKILL.md', content: '' }) },
        }],
    ];
    for (const [, s, exec] of ghScans) {
        await run('scan', 'remote', [s, '<ROOT>/install'], (a, b) => scanner.scanForSkills(a, b), { remote: { gh: true, exec } });
    }
    const httpScans = [
        ['http dirs', src('skills'), {
            [api('o', 'r', 'skills')]: { value: [{ name: 'a', type: 'dir' }, { name: 'existing', type: 'dir' }, { name: 'nope', type: 'dir' }, { name: 'r.md', type: 'file' }] },
            [api('o', 'r', 'skills/a/SKILL.md')]: { value: skillFile('# A\nA from http') },
            [api('o', 'r', 'skills/existing/SKILL.md')]: { value: { name: 'SKILL.md' } },
        }],
        ['http object SKILL.md', src('skills/x/SKILL.md'), {
            [api('o', 'r', 'skills/x/SKILL.md')]: { value: skillFile('# X\nX body') },
            [api('o', 'r', 'skills/x/SKILL.md')]: { value: skillFile('# X\nX body') },
            [api('o', 'r', 'skills/x/SKILL.md/SKILL.md')]: { error: 'HTTP 404: missing' },
        }],
        ['http object other', src('p'), {
            [api('o', 'r', 'p')]: { value: { name: 'x', type: 'dir' } },
            [api('o', 'r', 'p/x/SKILL.md')]: { value: skillFile('x desc') },
        }],
        ['http listing fails, single', src('one'), {
            [api('o', 'r', 'one/SKILL.md')]: { value: skillFile('# One\none') },
        }],
        ['http listing fails', src('nowhere'), {
            [api('o', 'r', 'nowhere')]: { error: 'HTTP 403: rate limited' },
        }],
        ['http root SKILL.md', src(''), {
            [api('o', 'r', '')]: { value: [{ name: 'SKILL.md', type: 'file' }] },
            [api('o', 'r', '/SKILL.md')]: { value: skillFile('root') },
        }],
        ['http no skills', src(''), {
            [api('o', 'r', '')]: { value: [{ name: 'README.md', type: 'file' }] },
        }],
    ];
    for (const [, s, json] of httpScans) {
        await run('scan', 'remote', [s, '<ROOT>/install'], (a, b) => scanner.scanForSkills(a, b), { remote: { gh: false, json } });
    }

    // --- local install --------------------------------------------------------
    const localSkills = [
        { name: 'a', description: 'A desc', path: '<ROOT>/src/multi/a', alreadyExists: false },
        { name: 'b', description: 'B desc', path: '<ROOT>/src/multi/b', alreadyExists: true },
        { name: 'ghost', path: '<ROOT>/src/multi/ghost', alreadyExists: false },
    ];
    for (const replace of [false, true]) {
        await run('install', 'installLocal', [localSkills, { type: 'local', localPath: '<ROOT>/src/multi' }, '<ROOT>/install', replace],
            (s, so, i, r) => installer.installSkills(s, so, i, async () => r), { snapshot: 'install' });
    }
    await run('install', 'installLocal', [localSkills.slice(0, 1), { type: 'local', localPath: '<ROOT>/src/multi' }, '<ROOT>/fresh/nested', false],
        (s, so, i, r) => installer.installSkills(s, so, i, async () => r), { snapshot: 'fresh' });
    await run('install', 'installLocal', [localSkills.slice(0, 2), { type: 'clawhub' }, '<ROOT>/install', true],
        (s, so, i, r) => installer.installSkills(s, so, i, async () => r), { snapshot: 'install' });
    await run('install', 'installLocal', [[], { type: 'local', localPath: '<ROOT>/src' }, '<ROOT>/empty-install', false],
        (s, so, i, r) => installer.installSkills(s, so, i, async () => r), { snapshot: 'empty-install' });

    // --- GitHub install (fake HTTP / gh) --------------------------------------
    const ghSkills = [
        { name: 'a', description: 'A', path: 'skills/a', alreadyExists: false },
        { name: 'existing', path: 'skills/existing', alreadyExists: true },
    ];
    const httpTree = {
        [api('o', 'r', 'skills/a')]: { value: [
            { name: 'SKILL.md', type: 'file', download_url: 'https://raw/a/SKILL.md' },
            { name: 'inline.txt', type: 'file', content: b64('inline text') },
            { name: 'nothing.bin', type: 'file' },
            { name: 'sub', type: 'dir' },
            { name: 'sym', type: 'symlink' },
        ] },
        [api('o', 'r', 'skills/a/sub')]: { value: [{ name: 'deep.md', type: 'file', download_url: 'https://raw/a/sub/deep.md' }] },
        [api('o', 'r', 'skills/existing')]: { value: { name: 'SKILL.md', type: 'file', download_url: 'https://raw/existing/SKILL.md' } },
    };
    const downloads = {
        'https://raw/a/SKILL.md': { text: '# A\ndownloaded' },
        'https://raw/a/sub/deep.md': { text: 'deep' },
        'https://raw/existing/SKILL.md': { text: 'replaced existing' },
    };
    for (const replace of [false, true]) {
        await run('install', 'remote', [ghSkills, src('skills'), '<ROOT>/install', replace],
            (s, so, i, r) => installer.installSkills(s, so, i, async () => r),
            { remote: { gh: false, json: httpTree, download: downloads }, snapshot: 'install' });
    }
    // HTTP fails, gh unavailable: the HTTP error is the reason.
    await run('install', 'remote', [ghSkills.slice(0, 1), src('skills'), '<ROOT>/install', false],
        (s, so, i, r) => installer.installSkills(s, so, i, async () => r),
        { remote: { gh: false, json: { [api('o', 'r', 'skills/a')]: { error: 'HTTP 404: {"message":"Not Found"}' } } }, snapshot: 'install' });
    // HTTP fails, gh available: gh listing used.
    await run('install', 'remote', [ghSkills.slice(0, 1), src('skills', 'dev'), '<ROOT>/install', false],
        (s, so, i, r) => installer.installSkills(s, so, i, async () => r),
        { remote: {
            gh: true,
            json: {},
            exec: {
                [gh('o', 'r', 'skills/a', 'dev')]: { stdout: JSON.stringify([
                    { name: 'SKILL.md', type: 'file', content: b64('from gh content') },
                    { name: 'd', type: 'dir' },
                ]) },
                [gh('o', 'r', 'skills/a/d', 'dev')]: { stdout: JSON.stringify({ name: 'x.md', type: 'file', download_url: 'https://raw/x.md' }) },
            },
            download: { 'https://raw/x.md': { text: 'x via download' } },
        }, snapshot: 'install' });
    // gh fallback with unparseable output, and a failed download.
    await run('install', 'remote', [ghSkills.slice(0, 1), src('skills'), '<ROOT>/install', false],
        (s, so, i, r) => installer.installSkills(s, so, i, async () => r),
        { remote: { gh: true, exec: { [gh('o', 'r', 'skills/a')]: { stdout: '<html>' } } }, snapshot: 'install' });
    await run('install', 'remote', [ghSkills.slice(0, 1), src('skills'), '<ROOT>/install', false],
        (s, so, i, r) => installer.installSkills(s, so, i, async () => r),
        { remote: { gh: false, json: httpTree, download: { 'https://raw/a/SKILL.md': { error: 'HTTP 500: oops' } } }, snapshot: 'install' });

    // --- bundled skills ---------------------------------------------------------
    await run('bundledRegistry', 'bundled', [], () => bundled.getBundledSkillsRegistry());
    await run('getBundledSkills', 'bundled', ['<ROOT>/global'], (i) => bundled.getBundledSkills(i));
    for (const replace of [false, true]) {
        await run('installBundled', 'bundled', ['<ROOT>/global', replace], (i, r) =>
            bundled.installBundledSkills(bundled.getBundledSkills(i), i, async () => r), { snapshot: 'global' });
    }
    await run('installBundled', 'bundled', ['<ROOT>/new/dir', false], (i, r) =>
        bundled.installBundledSkills(bundled.getBundledSkills(i), i, async () => r), { snapshot: 'new' });
    const defaults = ['go-deep', 'delegate', 'rethink', 'cron', 'artifact', 'canvas', 'why', 'how', 'not-registered', 'kb-refresh'];
    await run('autoInstallDefaults', 'bundled', ['<ROOT>/global', defaults], (i, n) => bundled.autoInstallDefaultSkills(i, n), { snapshot: 'global' });
    await run('autoInstallDefaults', 'bundled', ['<ROOT>/fresh', defaults], (i, n) => bundled.autoInstallDefaultSkills(i, n), { snapshot: 'fresh' });
    await run('autoInstallDefaults', 'bundled', ['<ROOT>/global', []], (i, n) => bundled.autoInstallDefaultSkills(i, n), { snapshot: 'global' });
    for (const dryRun of [true, false]) {
        await run('autoUpdate', 'bundled', ['<ROOT>/global', dryRun], (g, d) => updater.autoUpdateBundledSkills(g, { dryRun: d }), { snapshot: 'global' });
    }
    await run('autoUpdate', 'bundled', ['<ROOT>/missing', false], (g, d) => updater.autoUpdateBundledSkills(g, { dryRun: d }));
    for (const name of ['go-deep', 'delegate', 'rethink', 'artifact', 'nope']) {
        await run('bundledVersion', 'bundled', [name], (n) => bundled.parseBundledSkillVersion(n));
    }
    for (const file of ['<ROOT>/files/meta.md', '<ROOT>/files/both.md', '<ROOT>/files/none.md', '<ROOT>/files/dir.md', '<ROOT>/files/missing.md']) {
        await run('versionFromFile', 'bundled', [file], (f) => bundled.parseSkillVersionFromFile(f));
    }
    await run('autoInstallMyWork', 'bundled', ['<ROOT>/mw/.github/skills'], (i) => myWork.autoInstallMyWorkSkills(i), { snapshot: 'mw' });
    await run('autoInstallMyWork', 'bundled', ['<ROOT>/global'], (i) => myWork.autoInstallMyWorkSkills(i), { snapshot: 'global' });

    // --- repo instructions --------------------------------------------------------
    for (const repo of ['all', 'modeonly', 'baseonly', 'dirbase', 'big', 'bigsurrogate', 'none']) {
        const big = repo.startsWith('big');
        for (const mode of big ? ['ask'] : ['base', 'ask', 'plan', 'autopilot']) {
            for (const scope of big ? [undefined, 'base'] : [undefined, 'base', 'mode', 'both']) {
                await run('loadInstructions', 'instructions', [`<ROOT>/${repo}`, mode, scope],
                    (r, m, s) => instructions.loadInstructions(r, m, s === undefined ? undefined : { scope: s }));
            }
        }
    }

    // --- prompt files -------------------------------------------------------------
    const promptCases = [
        ['<ROOT>/repo', undefined], ['<ROOT>/repo', []], ['<ROOT>/repo', ['other', '.github/prompts']],
        ['<ROOT>/repo', ['<ROOT>/outside', 'missing']], ['<ROOT>/repo', ['afile.prompt.md', 'other']],
        ['<ROOT>/repo/', ['../outside']], ['<ROOT>/nothing', undefined],
    ];
    for (const [root, locations] of promptCases) {
        await run('findPromptFiles', 'prompts', [root, locations], (r, l) => prompts.findPromptFiles(r, l));
    }

    fs.writeFileSync(path.join(__dirname, 'golden.json'), JSON.stringify({ trees, cases }, null, 1) + '\n');
    fs.rmSync(scratch, { recursive: true, force: true });
    for (const name of ['bundled-skills', 'my-work-skills']) fs.rmSync(path.join(resources, name), { force: true });
    console.log(`wrote ${cases.length} cases`);
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
