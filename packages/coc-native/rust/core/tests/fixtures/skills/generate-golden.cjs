// Generates golden.json from the TypeScript skill folder reader this module
// replaced (packages/coc/src/server/skills/skill-handler.ts before the Rust
// port, commit 29866ff):
//   git worktree add <tmp> 29866ff && build packages/coc there (and its deps),
//   node generate-golden.cjs golden.json <tmp>/packages/coc/dist <tmp>
// The last argument is the checkout whose real SKILL.md files become cases.
// Rust's tests/skills.rs rebuilds every folder tree and compares its JSON
// text with the TypeScript's `JSON.stringify` output byte for byte.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const out = path.resolve(process.argv[2]);
const D = path.resolve(process.argv[3]);
const repo = path.resolve(process.argv[4]);
const {
    parseSkillMd, readInstalledSkills, listInstalledSkills, getSkillDetail,
} = require(`${D}/server/skills/skill-handler.js`);

/** Text as UTF-8 bytes, or raw bytes given in base64. */
const utf8 = text => ({ utf8: text });
const raw = bytes => ({ base64: Buffer.from(bytes).toString('base64') });
const bytesOf = content => (content.utf8 !== undefined ? Buffer.from(content.utf8, 'utf-8') : Buffer.from(content.base64, 'base64'));

const long = 'x'.repeat(120);
const cutEmoji = `${'a'.repeat(96)}😀${'b'.repeat(20)}`;

const parseCases = [
    ['empty', utf8('')],
    ['whitespace only', utf8('  \n\t\n')],
    ['plain text', utf8('just some text')],
    ['heading then text', utf8('# Title\n\nFirst paragraph.\nSecond.')],
    ['heading only', utf8('# Title only')],
    ['heading, fences and rules', utf8('# T\n## Sub\n---\n```js\ncode\n```\nActual line')],
    ['long fallback line', utf8(`# T\n${long}`)],
    ['fallback cut splits a surrogate pair', utf8(`# T\n${cutEmoji}`)],
    ['exactly 100 units', utf8('y'.repeat(100))],
    ['basic frontmatter', utf8('---\nname: alpha\ndescription: Alpha skill\nversion: 1.2.0\nvariables: [a, b]\noutput: [x]\n---\nBody text\n')],
    ['CRLF frontmatter', utf8('---\r\nname: alpha\r\ndescription: CRLF skill\r\nversion: "2.0"\r\n---\r\n\r\nBody\r\nline two\r\n')],
    ['BOM before frontmatter', utf8('﻿---\nname: bom\ndescription: Hidden by BOM\n---\nBody')],
    ['BOM before text', utf8('﻿# Title\nBOM text')],
    ['double-quoted description', utf8('---\ndescription: "Quoted: with colon"\n---\n')],
    ['single-quoted description', utf8("---\ndescription: 'single quoted'\n---\nB")],
    ['unbalanced quote', utf8('---\ndescription: "open only\n---\nB')],
    ['trailing spaces', utf8('---\ndescription:    padded value   \t\n---\nB')],
    ['empty description crosses newline', utf8('---\ndescription:\nname: next-line\n---\nB')],
    ['block literal', utf8('---\nname: b\ndescription: |\n  First line.\n  Second line.\nversion: 3\n---\nBody')],
    ['block folded', utf8('---\ndescription: >\n  Folded one\n  folded two\n---\nBody')],
    ['block strip', utf8('---\ndescription: |-\n  Stripped trailing newline.\n---\n')],
    ['block keep', utf8('---\ndescription: >+\n  Keep trailing newline.\n\n---\n')],
    ['block blank first line', utf8('---\ndescription: |\n\n  After blank.\n---\n')],
    ['block blank middle and trailing', utf8('---\ndescription: |\n  One\n\n  Two\n\n\nname: n\n---\n')],
    ['block empty', utf8('---\ndescription: |\nname: x\n---\nB')],
    ['block at end of frontmatter', utf8('---\nname: x\ndescription: >\n---\nB')],
    ['block CRLF', utf8('---\r\ndescription: |\r\n  Line one.\r\n  Line two.\r\n---\r\nB')],
    ['block tab indent', utf8('---\ndescription: |\n\tTabbed\n\t  more\n---\n')],
    ['block whitespace-only line', utf8('---\ndescription: >\n  a\n   \t \n  b\n---\n')],
    ['block indicator on next line', utf8('---\ndescription:\n|\n  odd\n---\n')],
    ['unicode description', utf8('---\nname: uni\ndescription: Café 中文 😀 — ünïcødé\n---\nТело')],
    ['line separator in value', utf8('---\ndescription: before after\n---\n')],
    ['NEL and NBSP', utf8('---\ndescription: nbsp lead\u0085nel\n---\n\u0085body\u0085')],
    ['lone CR line endings', utf8('---\ndescription: cr\rversion: 1\r---\nB')],
    ['nested metadata version', utf8('---\nname: m\nmetadata:\n  version: "0.0.1"\n---\nB')],
    ['indented version only', utf8('---\n  version: 9\n---\nB')],
    ['variables quoted and blank items', utf8(`---\nvariables: [ a , "b", 'c', , "" ]\n---\n`)],
    ['variables across lines', utf8('---\nvariables: [one,\n  two]\noutput: []\n---\n')],
    ['output only', utf8('---\noutput: ["summary", \'score\']\n---\n')],
    ['unclosed frontmatter', utf8('---\nname: x\ndescription: never closed\n')],
    ['adjacent delimiters', utf8('---\n---\nBody after')],
    ['empty frontmatter', utf8('---\n\n---\nBody after')],
    ['four-dash closer', utf8('---\ndescription: d\n----\nrest')],
    ['closer mid-line', utf8('---\ndescription: d\n---trailing\nrest')],
    ['frontmatter only', utf8('---\ndescription: d\n---\n   \n')],
    ['leading blank line', utf8('\n---\ndescription: not frontmatter\n---\nB')],
    ['description key indented', utf8('---\n  description: indented\n---\nB')],
    ['second description wins nothing', utf8('---\ndescription: first\ndescription: second\n---\n')],
    ['invalid UTF-8', raw([0x2d, 0x2d, 0x2d, 0x0a, 0x64, 0x65, 0x73, 0x63, 0x72, 0x69, 0x70, 0x74, 0x69, 0x6f, 0x6e, 0x3a, 0x20, 0xff, 0xc3, 0x28, 0xe2, 0x82, 0x0a, 0x2d, 0x2d, 0x2d, 0x0a, 0xf0, 0x9f, 0x98])],
];

// Every SKILL.md in the checkout, as it is today.
const realFiles = execFileSync('git', ['ls-files', '*SKILL.md'], { cwd: repo, encoding: 'utf-8' })
    .split('\n').filter(Boolean).sort();
for (const file of realFiles) {
    const bytes = fs.readFileSync(path.join(repo, file));
    const text = bytes.toString('utf-8');
    parseCases.push([`repo: ${file}`, Buffer.from(text, 'utf-8').equals(bytes) ? utf8(text) : raw(bytes)]);
}

const file = (p, content) => ({ path: p, kind: 'file', content });
const dir = p => ({ path: p, kind: 'dir' });
const link = (p, target) => ({ path: p, kind: 'symlink', target });

const folders = [
    {
        label: 'mixed skill root',
        entries: [
            file('alpha/SKILL.md', utf8('---\nname: alpha\ndescription: Alpha skill\nversion: 1.2.0\nvariables: [a, b]\n---\nBody text')),
            file('alpha/references/z.md', utf8('z')),
            file('alpha/references/a.md', utf8('a')),
            file('alpha/references/É.md', utf8('e')),
            // Not Z.md: it would collide with z.md on case-insensitive macOS/Windows file systems.
            file('alpha/references/Q.md', utf8('Z')),
            file('alpha/references/Ａ.md', utf8('fullwidth')),
            file('alpha/references/😀.md', utf8('emoji')),
            dir('alpha/references/nested'),
            link('alpha/references/linked.md', 'a.md'),
            link('alpha/references/dangling.md', 'missing.md'),
            link('alpha/references/dir-link', 'nested'),
            file('alpha/scripts/run.sh', utf8('#!/bin/sh')),
            file('beta/SKILL.md', utf8('# Beta\nBeta description')),
            dir('beta/references/nested'),
            file('B-upper/SKILL.md', utf8('---\ndescription: upper\n---\n')),
            file('_under/SKILL.md', utf8('---\r\ndescription: |\r\n  crlf block\r\n---\r\n')),
            file('café-skill/SKILL.md', utf8('---\ndescription: unicode name\n---\nBody')),
            file('empty-skill/SKILL.md', utf8('')),
            dir('skill-md-dir/SKILL.md'),
            file('skill-md-dir/scripts/x.py', utf8('print(1)')),
            file('elsewhere/notes.md', utf8('---\ndescription: via link\n---\nLinked body')),
            link('linked-md/SKILL.md', '../elsewhere/notes.md'),
            link('dangling-md/SKILL.md', '../elsewhere/missing.md'),
            link('linked-skill', 'alpha'),
            dir('not-a-skill'),
            file('README.md', utf8('hi')),
            file('scripts-file/SKILL.md', utf8('# S\ns')),
            file('scripts-file/scripts', utf8('not a dir')),
        ],
        details: ['alpha', 'beta', 'empty-skill', 'skill-md-dir', 'linked-md', 'dangling-md', 'linked-skill', 'not-a-skill', 'README.md', 'missing', 'café-skill'],
    },
    {
        label: 'empty root',
        entries: [],
        details: ['anything'],
    },
];

function materialize(root, entries) {
    for (const entry of entries) {
        const target = path.join(root, entry.path);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        if (entry.kind === 'dir') fs.mkdirSync(target, { recursive: true });
        else if (entry.kind === 'file') fs.writeFileSync(target, bytesOf(entry.content));
        else fs.symlinkSync(entry.target, target);
    }
}

const stringify = value => (value === null || value === undefined ? null : JSON.stringify(value));

(async () => {
    const golden = {
        parse: parseCases.map(([label, content]) => ({
            label, content, json: stringify(parseSkillMd(bytesOf(content).toString('utf-8'))),
        })),
        folders: [],
        missingRoot: stringify(await readInstalledSkills(path.join(os.tmpdir(), 'skills-golden-missing-root'))),
    };
    for (const folder of folders) {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'skills-golden-'));
        try {
            materialize(root, folder.entries);
            const skills = await readInstalledSkills(root);
            const sync = listInstalledSkills(root);
            golden.folders.push({
                label: folder.label,
                entries: folder.entries,
                skills: stringify(skills),
                // The synchronous reader the native one also replaces agrees on these trees.
                syncMatches: stringify(sync) === stringify(skills),
                details: folder.details.map(name => ({ name, json: stringify(getSkillDetail(root, name)) })),
            });
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    }
    fs.writeFileSync(out, `${JSON.stringify(golden, null, 1)}\n`);
})();
