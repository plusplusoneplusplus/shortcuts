/**
 * Replays `rust/core/tests/fixtures/{plugins,plugin_store}/golden.json` (what
 * coc's pre-port plugin store TypeScript did) through the coc-native wrappers. Path-shaped
 * and folder cases run on POSIX only: the golden's paths use `/` and the
 * trees hold symlinks.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import {
    extractGitHubTarball, isPluginEnabled, isValidPluginName, normalizeRepoPath, parseGitHubRepo, parseGitHubSpec, parsePluginSource,
    pluginDataKey, PluginInputError, PluginService, pluginSkillDirectories, pluginSourceUrl, readMarketplace, readPluginManifest,
    readPluginsState,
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

    it('specs, source links and data keys', () => {
        for (const c of cases('parseGitHubSpec')) expect(text(parseGitHubSpec(c.args[0])), c.args[0]).toBe(text(c.result));
        for (const c of cases('pluginSourceUrl')) expect(pluginSourceUrl(c.args[0], c.args[1] ?? undefined) ?? null, text(c.args)).toBe(c.result);
        for (const c of cases('pluginDataKey')) expect(pluginDataKey(c.args[0])).toBe(c.result);
    });
});

describe('plugins boundary: state', () => {
    it('reads and normalizes state.json, and looks up enablement', async () => {
        for (const c of cases('state')) {
            await withRoot(async root => {
                if (c.raw !== null) fs.writeFileSync(path.join(root, 'state.json'), c.raw);
                expect(text(await readPluginsState(root)), String(c.raw)).toBe(text(c.result));
            });
        }
        for (const c of cases('setEnabled')) {
            for (const [id, projectId, chatId, expected] of c.checks) {
                expect(isPluginEnabled(c.enablement, id, { projectId: projectId ?? undefined, chatId: chatId ?? undefined })).toBe(expected);
            }
        }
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
});

/** How each recorded operation is called. */
const calls: Record<string, (s: PluginService, a: any) => Promise<unknown>> = {
    addMarketplace: (s, a) => s.addMarketplace(a.spec), refreshMarketplace: (s, a) => s.refreshMarketplace(a.name),
    removeMarketplace: (s, a) => s.removeMarketplace(a.name, a), setMarketplaceAutoUpdate: (s, a) => s.setMarketplaceAutoUpdate(a.name, a.autoUpdate),
    browse: (s, a) => s.browse(a.marketplace), preview: (s, a) => s.preview(a.id), install: (s, a) => s.install(a.spec),
    checkUpdates: (s, a) => s.checkUpdates(a), update: (s, a) => s.update(a.id), remove: (s, a) => s.remove(a.id, a),
    setAutoUpdate: (s, a) => s.setAutoUpdate(a.autoUpdate), setEnabled: (s, a) => s.setEnabled(a.id, a.scope, a.enabled, a.key, a.allowUninstalled),
};

const scenarios: Case[] = JSON.parse(fs.readFileSync(path.join(__dirname, '../rust/core/tests/fixtures/plugin_store/golden.json'), 'utf-8'));

describe.skipIf(!posix)('plugins boundary: the store', () => {
    it.each(scenarios.map(s => [s.name, s]))('replays %s', async (_name, scenario) => {
        await withRoot(async root => {
            build(root, scenario.files);
            let requests: Case[] = [];
            const service = new PluginService(root, {
                tokenFor: async url => scenario.tokens[url] ?? {},
                now: () => new Date('2026-12-12T00:00:00Z'),
                fetch: async (url, { headers }) => {
                    const found = requests.find(r => r.url === url);
                    expect(headers, url).toEqual(found?.headers);
                    return { status: found!.status, body: Buffer.from(found!.body, 'base64') };
                },
            });
            for (const step of scenario.steps) {
                requests = step.requests;
                const args = JSON.parse(text(step.args).split('<ROOT>').join(root));
                const what = `${step.op} ${text(step.args)}`;
                expect(text(unsub(await outcome(() => calls[step.op](service, args)), root)), what).toBe(text(step.result));
                const state = path.join(root, 'plugins', 'state.json');
                expect(fs.existsSync(state) ? fs.readFileSync(state, 'utf8').split(root).join('<ROOT>') : null, what).toBe(step.state);
            }
        });
    });
});

describe('plugins boundary: the store\'s host functions', () => {
    it('throws what they threw, and runs the next change', async () => {
        await withRoot(async root => {
            const signedOut = new TypeError('sign in first');
            const offline = new Error('offline');
            let token = async (): Promise<object> => { throw signedOut; };
            const service = new PluginService(root, { tokenFor: () => token(), fetch: async () => { throw offline; } });
            const refused = service.install('acme/x').catch(e => e);
            const next = service.setAutoUpdate(true);
            expect(await refused).toBe(signedOut);
            await next;
            token = async () => ({});
            expect(await service.install('acme/x').catch(e => e)).toBe(offline);
            expect(await service.settings()).toEqual({ autoUpdate: true });
        });
    });
});
