/**
 * N-API boundary tests for the executors' skill folders, chat-style decision
 * and title text.
 *
 * `rust/core/tests/executor_helpers.rs` pins the Rust core against the
 * TypeScript it replaced (coc `server/executors/{skill-config-resolver,
 * effective-skills-resolver,chat-style-prompt,title-generator}.ts`). This
 * replays the same golden through the `executor-prompts` wrapper with whole
 * processes and lone-surrogate strings, so the slimming and UTF-16 crossing
 * are checked too. Staged folder names hash absolute paths, so they are
 * compared masked here.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import * as helpers from '../src/executor-prompts';

/* eslint-disable @typescript-eslint/no-explicit-any */
const golden: any = JSON.parse(
    fs.readFileSync(path.join(__dirname, '..', 'rust', 'core', 'tests', 'fixtures', 'executor_helpers', 'golden.json'), 'utf8'),
);

/** Decode `{"$u16": [...]}` strings and `$NaN` numbers. */
function decode(value: any): any {
    if (value === '$NaN') return NaN;
    if (Array.isArray(value)) return value.map(decode);
    if (value && typeof value === 'object') {
        if (Array.isArray(value.$u16)) return String.fromCharCode(...value.$u16);
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, decode(v)]));
    }
    return value;
}

let root = '';
beforeAll(() => {
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'exec-helpers-boundary-')));
    for (const [rel, text] of golden.files as [string, string | null][]) {
        const p = path.join(root, ...rel.split('/'));
        if (text === null) fs.mkdirSync(p, { recursive: true });
        else {
            fs.mkdirSync(path.dirname(p), { recursive: true });
            fs.writeFileSync(p, text);
        }
    }
});
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

function toTs(value: any): any {
    if (typeof value === 'string') return value.split('<root>').join(root).replace(/\//g, value.includes('<root>') ? path.sep : '/');
    if (Array.isArray(value)) return value.map(toTs);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, toTs(v)]));
    return value;
}

/** Per string, like the Rust replay: the root (plain or JSON-escaped inside file text) and Windows separators. */
function scrubString(text: string): string {
    return text
        .split(JSON.stringify(root).slice(1, -1)).join('<root>')
        .split(root).join('<root>')
        .replace(/\\\\/g, '/')
        .replace(/\\/g, '/');
}

function scrubValue(value: any): any {
    if (typeof value === 'string') return scrubString(value);
    if (Array.isArray(value)) return value.map(scrubValue);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [scrubString(k), scrubValue(v)]));
    return value;
}

function scrub(value: any): any {
    const text = JSON.stringify(scrubValue(value ?? null));
    return JSON.parse(text.replace(/(skills-effective\/|")[0-9a-f]{16}(-claude-plugin)?/g, '$1<hash>$2'));
}

function tree(dir: string): any {
    if (!fs.existsSync(dir)) return null;
    const out: Record<string, unknown> = {};
    for (const name of fs.readdirSync(dir).sort()) {
        const p = path.join(dir, name);
        const st = fs.lstatSync(p);
        if (st.isSymbolicLink()) out[name] = { link: fs.readlinkSync(p) };
        else if (st.isDirectory()) out[name] = tree(p);
        else out[name] = fs.readFileSync(p, 'utf8');
    }
    return out;
}

/** On Windows skills are copied, not linked: expect the linked folder's tree. */
function expectedTree(value: any): any {
    if (value && typeof value === 'object') {
        if (typeof value.link === 'string' && process.platform === 'win32') return scrub(tree(toTs(value.link)));
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, expectedTree(v)]));
    }
    return value;
}

describe('pure skill folder operations', () => {
    it.each(golden.cases.filter((c: any) => process.platform !== 'win32' || c.op === 'resolveEffectiveSkills'))('$op %#', (c: any) => {
        const fn = (helpers as any)[c.op];
        expect(fn(...c.args)).toEqual(c.out);
    });
});

describe('OneDrive candidates', () => {
    it.each(golden.oneDrive)('$homedir', async (c: any) => {
        const homedir = toTs(c.homedir);
        let roots: string[] = [];
        try {
            roots = await helpers.listOneDriveCloudStorageRoots(helpers.oneDriveCloudStorageDir(homedir));
        } catch (error: any) {
            expect(error.code).toBe('ENOENT');
        }
        expect(scrub(helpers.oneDriveSkillCandidates(homedir, roots))).toEqual(c.out);
    });

    it('reports an unlistable CloudStorage folder with Node\'s error code', async () => {
        const file = path.join(root, 'shared', 'four', 'x', 'SKILL.md');
        await expect(helpers.listOneDriveCloudStorageRoots(file)).rejects.toMatchObject({ code: 'ENOTDIR' });
    });
});

describe('unified skills', () => {
    it.each(golden.unified)('$name', async (c: any) => {
        const input = toTs(c.input);
        if (c.before) {
            const effective = path.join(input.dataDir, 'skills-effective');
            for (let i = 0; i < 21; i++) {
                const dir = path.join(effective, `old-${String(i).padStart(2, '0')}`);
                fs.mkdirSync(dir, { recursive: true });
                fs.mkdirSync(`${dir}-claude-plugin`, { recursive: true });
                const when = new Date(Date.UTC(2026, 0, 1 + i));
                fs.utimesSync(dir, when, when);
            }
        }
        const out = await helpers.resolveUnifiedSkills(input);
        expect(scrub(out)).toEqual(scrub(c.out));
        expect(scrub(tree(path.join(input.dataDir, 'skills-effective')))).toEqual(scrub(expectedTree(c.tree)));
    });

    it('rejects with the staging failure instead of falling back', async () => {
        const blocked = path.join(root, 'blocked-data');
        fs.writeFileSync(blocked, 'a file where the data dir should be');
        await expect(helpers.resolveUnifiedSkills({
            dataDir: blocked,
            projectDirs: [path.join(root, 'repo', '.github', 'skills')],
            pluginDirs: [],
            globalDirs: [],
            disabledSkills: [],
        })).rejects.toThrow(/^Cannot stage the effective skills in ".*"; refusing to fall back to the unfiltered skill folders: /);
    });
});

describe('skill path diagnostics', () => {
    it.each(golden.paths)('$name', async (c: any) => {
        const input = toTs(c.input);
        expect(scrub(await helpers.describeEffectiveSkillPaths(input))).toEqual(scrub(c.out));
    });
});

describe('chat style decision', () => {
    it.each(golden.chatStyle.map(decode).map((c: any, i: number) => [i, c]))('case %i', (_i: number, c: any) => {
        expect(helpers.shouldInjectChatStyle(c.selected, c.block, c.process, c.canResume)).toBe(c.out);
    });
});

describe('titles', () => {
    it.each(golden.scriptTitles.map(decode))('script title %#', (c: any) => {
        expect(helpers.deriveScriptTitle(c.script)).toBe(c.out);
    });

    it.each(golden.titlePrompts.map(decode))('title prompt %#', (c: any) => {
        expect(helpers.buildTitlePrompt(c.user, c.assistant)).toBe(c.prompt);
        expect(helpers.cleanGeneratedTitle(c.answer)).toBe(c.title ?? '');
    });

    it.each([
        ['Created count.txt with lines 1, 2, 3', 'Created count.txt with lines 1, 2, 3'],
        ['Update v3.5.', 'Update v3.5'],
        ['  "Quoted title."  ', 'Quoted title'],
        ['Use e.g.', 'Use e.g'],
        ['中文标题。', '中文标题'],
        ['Keep "quoted" text.', 'Keep "quoted" text'],
        ["'Keep count.txt'", 'Keep count.txt'],
        ['“Quoted title”。', 'Quoted title'],
        ['Unmatched "quote.', 'Unmatched "quote'],
        ['Wait..', 'Wait.'],
        ['Wait...', 'Wait'],
        ['...', ''],
    ])('cleans generated title %j', (answer, expected) => {
        expect(helpers.cleanGeneratedTitle(answer)).toBe(expected);
    });
});
