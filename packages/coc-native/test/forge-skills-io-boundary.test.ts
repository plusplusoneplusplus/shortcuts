/**
 * Replays `rust/core/tests/fixtures/forge_skills_io/golden.json` (what forge's
 * pre-port skills and discovery TypeScript did) through the coc-native
 * wrappers. Cases that needed the fake GitHub/ClawHub remote are covered by
 * the Rust replay only. Unix only: the trees hold symlinks.
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import {
    autoInstallDefaultSkills, autoInstallMyWorkSkills, autoUpdateBundledSkills, detectSource, findPromptFiles,
    getBundledSkills, getBundledSkillsRegistry, installBundledSkills, installSkills, loadInstructions,
    parseSkillVersionFromFile, resolveClawHubToGitHub, resolveSkillWithDetails, resolveSkillWithDetailsSync,
    scanForSkills, SkillResolverError,
} from '../src/forge-skills';

type Spec = string | { dir?: true; link?: string; prefix?: string; repeat?: string; times?: number };
interface Case {
    op: string; tree: string; args: unknown[]; result: unknown; snapshot?: string; after?: unknown; calls?: string[];
}

const golden: { trees: Record<string, Record<string, Spec>>; cases: Case[] } = JSON.parse(fs.readFileSync(
    path.join(__dirname, '../rust/core/tests/fixtures/forge_skills_io/golden.json'), 'utf-8'));

function build(root: string, tree: Record<string, Spec>): void {
    for (const [rel, spec] of Object.entries(tree)) {
        const full = path.join(root, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        if (typeof spec === 'string') fs.writeFileSync(full, spec);
        else if (spec.repeat !== undefined) fs.writeFileSync(full, (spec.prefix ?? '') + spec.repeat.repeat(spec.times ?? 0));
        else if (spec.dir) fs.mkdirSync(full, { recursive: true });
        else if (spec.link) fs.symlinkSync(spec.link, full);
    }
}

function snapshot(dir: string): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    const walk = (abs: string, rel: string) => {
        let entries: fs.Dirent[];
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

const sub = (value: unknown, root: string): any => JSON.parse(JSON.stringify(value).split('<ROOT>').join(root));
const unsub = (value: unknown, root: string): any =>
    JSON.parse(JSON.stringify(value === undefined ? null : value).split(root).join('<ROOT>'));

function shorten(value: any): any {
    if (typeof value === 'string' && value.length > 2000) {
        const sha256 = crypto.createHash('sha256').update(Buffer.from(value, 'utf-8')).digest('hex');
        return { $long: { length: value.length, sha256 } };
    }
    if (Array.isArray(value)) return value.map(shorten);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, shorten(v)]));
    return value;
}

async function run(op: string, a: any[], root: string): Promise<unknown> {
    const bundled = path.join(root, 'bundled');
    switch (op) {
        case 'resolveSkillSync': return resolveSkillWithDetailsSync(a[0], a[1], a[2] ?? undefined);
        case 'resolveSkill': return resolveSkillWithDetails(a[0], a[1], a[2] ?? undefined);
        case 'detectSource': {
            const cwd = process.cwd();
            const home = process.env.HOME;
            process.chdir(path.join(root, 'cwd'));
            process.env.HOME = path.join(root, 'home');
            try {
                return detectSource(a[0], a[1] ?? undefined);
            } finally {
                process.chdir(cwd);
                process.env.HOME = home;
            }
        }
        case 'resolveClawHub': return resolveClawHubToGitHub(a[0]);
        case 'scan': return scanForSkills(a[0], a[1]);
        case 'install': return installSkills(a[0], a[1], a[2], a[3]);
        case 'bundledRegistry': return getBundledSkillsRegistry();
        case 'getBundledSkills': return getBundledSkills(bundled, a[0]);
        case 'installBundled': return installBundledSkills(getBundledSkills(bundled, a[0]), a[0], a[1]);
        case 'autoInstallDefaults': return autoInstallDefaultSkills(bundled, a[0], a[1]);
        case 'autoUpdate': return autoUpdateBundledSkills(bundled, a[0], { dryRun: a[1] });
        case 'bundledVersion': return parseSkillVersionFromFile(path.join(bundled, a[0], 'SKILL.md'));
        case 'versionFromFile': return parseSkillVersionFromFile(a[0]);
        case 'autoInstallMyWork': return autoInstallMyWorkSkills(path.join(root, 'mywork'), a[0]);
        case 'loadInstructions': return loadInstructions(a[0], a[1], a[2] === null ? undefined : { scope: a[2] });
        case 'findPromptFiles': return findPromptFiles(a[0], a[1] ?? undefined);
        default: throw new Error(`unknown op ${op}`);
    }
}

const localCases = golden.cases.filter(c => !c.calls || c.calls.length === 0);

describe.skipIf(process.platform === 'win32')('forge skills IO golden through the wrappers', () => {
    it('covers most of the golden', () => {
        expect(localCases.length).toBeGreaterThan(200);
    });

    it.each(localCases.map((c, i) => [i, c.op, c] as const))('case %i %s', async (_i, _op, c) => {
        const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-skills-io-')));
        try {
            build(root, golden.trees[c.tree]);
            let result: unknown;
            try {
                result = { ok: await run(c.op, sub(c.args, root), root) };
            } catch (err) {
                if (!(err instanceof SkillResolverError)) throw err;
                const out: Record<string, unknown> = { name: err.name, message: err.message, skillName: err.skillName };
                if (err.searchedPath !== undefined) out.searchedPath = err.searchedPath;
                result = { error: out };
            }
            expect(shorten(unsub(result, root))).toEqual(c.result);
            if (c.snapshot) expect(unsub(snapshot(path.join(root, c.snapshot)), root)).toEqual(c.after);
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });
});
