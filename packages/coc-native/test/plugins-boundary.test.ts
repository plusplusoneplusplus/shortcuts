/**
 * Replays `rust/core/tests/fixtures/plugins/golden.json` (what coc's pre-port
 * plugin store TypeScript did) through the coc-native wrappers. Path-shaped
 * and folder cases run on POSIX only: the golden's paths use `/` and the
 * trees hold symlinks.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import {
    browsePluginCatalog, dropPluginEnablement, extractGitHubTarball, isPluginEnabled, isValidPluginName, normalizeRepoPath,
    parseGitHubRepo, parseGitHubSpec, parsePluginSource, pluginAddsRisk, pluginDataKey, pluginRecord, pluginSkillDirectories,
    pluginSourceUrl, readMarketplace, readPluginManifest, readPluginsState, setPluginEnabled, stagePluginOutline,
    writePluginsState, PluginInputError, PluginNotFoundError, type PluginEnablement,
} from '../src/plugins';

/* eslint-disable @typescript-eslint/no-explicit-any */
type Case = Record<string, any>;
const golden: { trees: Record<string, Record<string, unknown>>; cases: Case[] } = JSON.parse(fs.readFileSync(
    path.join(__dirname, '../rust/core/tests/fixtures/plugins/golden.json'), 'utf-8'));
const cases = (op: string) => golden.cases.filter(c => c.op === op);
const posix = process.platform !== 'win32';

/** Key order counts: compare JSON text. */
const text = (value: unknown) => JSON.stringify(value === undefined ? null : value);

async function outcome(fn: () => unknown): Promise<unknown> {
    try {
        return { ok: await fn() };
    } catch (error) {
        return { error: (error as Error).message, name: (error as Error).name };
    }
}

function build(root: string, tree: Record<string, any>): void {
    for (const [rel, spec] of Object.entries(tree)) {
        const full = path.join(root, ...rel.split('/'));
        fs.mkdirSync(path.dirname(full), { recursive: true });
        if (typeof spec === 'string') fs.writeFileSync(full, spec);
        else if (spec?.dir) fs.mkdirSync(full, { recursive: true });
        else if (spec?.link) fs.symlinkSync(spec.link, full);
        else fs.writeFileSync(full, JSON.stringify(spec));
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
            else out[childRel] = { text: fs.readFileSync(childAbs, 'utf-8'), exec: (fs.statSync(childAbs).mode & 0o111) !== 0 };
        }
    };
    walk(dir, '');
    return out;
}

async function withRoot<T>(fn: (root: string) => Promise<T>): Promise<T> {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-plugins-boundary-')));
    try { return await fn(root); } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

const unsub = (value: unknown, root: string) => JSON.parse(text(value).split(root).join('<ROOT>'));

describe('plugins boundary: parsing', () => {
    it('names, repos, repo paths and catalog sources', () => {
        for (const c of cases('isValidPluginName')) expect(isValidPluginName(c.args[0]), c.args[0]).toBe(c.result);
        expect(isValidPluginName(42)).toBe(false);
        for (const c of cases('parseGitHubRepo')) expect(parseGitHubRepo(c.args[0]), c.args[0]).toEqual(c.result);
        for (const c of cases('normalizeRepoPath')) expect(normalizeRepoPath(c.args[0])).toBe(c.result);
        for (const c of cases('parsePluginSource')) expect(text(parsePluginSource(c.args[0], c.args[1])), text(c.args)).toBe(text(c.result));
        expect(parsePluginSource(undefined)).toEqual({ kind: 'unsupported', type: 'missing' });
    });

    it('specs, source links, data keys and update risk', () => {
        for (const c of cases('parseGitHubSpec')) expect(text(parseGitHubSpec(c.args[0])), c.args[0]).toBe(text(c.result));
        for (const c of cases('pluginSourceUrl')) expect(pluginSourceUrl(c.args[0], c.args[1] ?? undefined) ?? null, text(c.args)).toBe(c.result);
        for (const c of cases('pluginDataKey')) expect(pluginDataKey(c.args[0])).toBe(c.result);
        for (const c of cases('addsRisk')) expect(pluginAddsRisk(c.args[0], c.args[1])).toBe(c.result);
    });

    it('records and catalog listings keep their key order and errors', async () => {
        for (const c of cases('record')) {
            const [name, mk, source, dir, manifest, entryVersion, now] = c.args;
            const actual = await outcome(() => pluginRecord(name, mk, source, dir, manifest, entryVersion ?? undefined, now));
            expect(text(actual)).toBe(text(c.result));
        }
        for (const c of cases('browse')) {
            const actual = await outcome(() => browsePluginCatalog(c.state, c.args[0] ?? undefined));
            expect(text(actual), text(c.args)).toBe(text(c.result));
        }
        const error = await outcome(() => browsePluginCatalog(cases('browse')[0].state, 'none'));
        expect(error).toMatchObject({ name: 'PluginNotFoundError' });
        expect(() => browsePluginCatalog(cases('browse')[0].state, 'none')).toThrow(PluginNotFoundError);
        expect(() => pluginRecord('bad name', 'm', { kind: 'local', path: '/x' }, '/x', cases('record')[0].args[4], undefined, 'now')).toThrow(PluginInputError);
    });
});

describe('plugins boundary: state', () => {
    it('reads, normalizes and writes state.json like the TypeScript did', async () => {
        for (const c of cases('state')) {
            await withRoot(async root => {
                const dir = path.join(root, 'plugins');
                if (c.raw !== null) { fs.mkdirSync(dir); fs.writeFileSync(path.join(dir, 'state.json'), c.raw); }
                const state = await readPluginsState(dir);
                expect(text(state), String(c.raw)).toBe(text(c.result));
                await writePluginsState(dir, state);
                expect(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')).toBe(c.written);
                expect(fs.readdirSync(dir)).toEqual(['state.json']);
            });
        }
        for (const c of cases('stateText')) {
            await withRoot(async root => {
                await writePluginsState(root, c.state);
                expect(fs.readFileSync(path.join(root, 'state.json'), 'utf8')).toBe(c.written);
            });
        }
    });

    it('replays enablement changes, lookups and removal', async () => {
        let enablement: PluginEnablement = { global: {}, projects: {}, chats: {} };
        for (const c of cases('setEnabled')) {
            const [id, scope, enabled, key, allow] = c.args;
            const actual = await outcome(() => {
                enablement = setPluginEnabled(enablement, id, scope, enabled, key ?? undefined, c.installed, allow);
                return null;
            });
            expect(actual, text(c.args)).toEqual(c.result);
            expect(text(enablement), text(c.args)).toBe(text(c.enablement));
            for (const [pid, projectId, chatId, expected] of c.checks) {
                expect(isPluginEnabled(enablement, pid, { projectId: projectId ?? undefined, chatId: chatId ?? undefined })).toBe(expected);
            }
        }
        for (const c of cases('dropEnablement')) expect(text(dropPluginEnablement(c.before, c.args[0]))).toBe(text(c.enablement));
    });
});

describe.skipIf(!posix)('plugins boundary: folders', () => {
    it('reads plugin manifests, marketplaces and skill folders', async () => {
        for (const c of cases('readPluginManifest')) {
            await withRoot(async root => {
                const dir = path.join(root, 'my-plugin');
                fs.mkdirSync(dir);
                build(dir, golden.trees[c.tree]);
                const actual = await outcome(() => readPluginManifest(dir, c.args[0] ?? undefined));
                expect(text(unsub(actual, root)), c.tree).toBe(text(c.result));
            });
        }
        for (const c of cases('readMarketplace')) {
            await withRoot(async root => {
                build(root, golden.trees[c.tree]);
                const actual = await outcome(() => readMarketplace(root));
                expect(text(unsub(actual, root)), c.tree).toBe(text(c.result));
                if ('error' in (actual as object)) await expect(readMarketplace(root)).rejects.toBeInstanceOf(PluginInputError);
            });
        }
        for (const c of cases('skillDirectories')) {
            await withRoot(async root => {
                build(root, c.tree);
                const input = c.args.map((p: { dir: string; hasSkills: boolean }) => ({ ...p, dir: p.dir.replace('<ROOT>', root) }));
                expect(unsub(await pluginSkillDirectories(input), root)).toEqual(c.result);
            });
        }
    });

    it('extracts GitHub tarballs', async () => {
        for (const c of cases('extractGitHubTarball')) {
            await withRoot(async root => {
                const actual = await outcome(() => extractGitHubTarball(Buffer.from(c.gz, 'base64'), path.join(root, 'out'), { subdir: c.subdir ?? undefined }));
                expect(unsub(actual, root), c.name).toEqual(c.result);
                expect(snapshot(root), c.name).toEqual(c.snapshot);
            });
        }
    });

    it('stages preview outlines', async () => {
        for (const c of cases('stageOutline')) {
            await withRoot(async root => {
                const files = await stagePluginOutline(c.tree, c.subdir ?? undefined, path.join(root, 'outline'));
                expect(files !== null).toBe(c.result);
                for (const [repoPath, local] of files ?? []) fs.writeFileSync(local, `content:${repoPath}`);
                expect(snapshot(root)).toEqual(c.snapshot);
            });
        }
    });
});
