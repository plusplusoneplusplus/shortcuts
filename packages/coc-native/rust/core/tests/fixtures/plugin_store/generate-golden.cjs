#!/usr/bin/env node
// Records what coc's pre-port `PluginService` and `GitHubSource`
// (`packages/coc/src/server/plugins`) did for the scenarios in this file, as
// golden.json: each step's operation, the GitHub requests it made with their
// answers, its result or error, and the store's files afterwards.
//
//   NODE_PATH=<repo>/node_modules node generate-golden.cjs golden.json <compiled pre-port server dir>
//
// Each scenario runs in a fresh temp folder, written as `<ROOT>` (POSIX only).
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const [out, server] = process.argv.slice(2);
if (!server) throw new Error('usage: generate-golden.cjs <golden.json> <server dir>');
const { PluginService } = require(path.join(path.resolve(server), 'plugins/plugin-service.js'));

// The coc tests' fake GitHub.
const fake = { exports: {} };
const built = require('esbuild').buildSync({
    entryPoints: [path.join(__dirname, '../../../../../../coc/test/server/plugins/fake-github.ts')],
    bundle: true, write: false, platform: 'node', format: 'cjs',
});
new Function('module', 'exports', 'require', built.outputFiles[0].text)(fake, fake.exports, require);
const { fakeGitHub } = fake.exports;
/** Shas that differ in their first 12 characters, which name the cache folders. */
const sha = n => n.toString(16).padStart(2, '0').repeat(20);

const plugin = (name, extra = {}, version, prefix = '') => ({
    [`${prefix}.claude-plugin/plugin.json`]: JSON.stringify({ name, ...(version ? { version } : {}) }),
    [`${prefix}skills/${name}-skill/SKILL.md`]: `---\nname: ${name}-skill\n---`,
    ...Object.fromEntries(Object.entries(extra).map(([k, v]) => [`${prefix}${k}`, v])),
});
const market = (plugins, name = 'team', more = {}) => ({ '.claude-plugin/marketplace.json': JSON.stringify({ name, ...more, plugins }) });

const TEAM = [
    { name: 'inside', source: './plugins/inside', description: 'In the marketplace repo', version: '0.9.0' },
    { name: 'own-repo', source: { source: 'github', repo: 'acme/own-repo' } },
    { name: 'mono', source: { source: 'git-subdir', url: 'acme/mono', path: 'tools/mono' } },
    { name: 'gitlab', source: { source: 'url', url: 'https://gitlab.com/x/y.git' } },
    { name: 'pinned', source: { source: 'github', repo: 'acme/mono', path: 'tools/mono', ref: 'v1', sha: sha(20) } },
];
const WORK = { token: 'work-token', login: 'work' };
const repos = () => ({
    'acme/market': {
        token: 'work-token', refs: { main: sha(1) },
        commits: {
            [sha(1)]: { ...market(TEAM, 'team', { metadata: { description: 'Team tools' } }), ...plugin('inside', { 'bin/run': { content: '#!/bin/sh', mode: 0o755 }, 'docs/link.md': { symlink: '../skills/inside-skill/SKILL.md' } }, undefined, 'plugins/inside/') },
            [sha(2)]: { ...market(TEAM), ...plugin('inside', { 'skills/more/SKILL.md': 'm' }, undefined, 'plugins/inside/') },
            [sha(3)]: market(TEAM, 'renamed'),
            [sha(4)]: market(TEAM.slice(0, 1)),
        },
    },
    'acme/own-repo': {
        token: 'work-token', refs: { main: sha(10) },
        commits: {
            [sha(10)]: plugin('own-repo'),
            [sha(11)]: plugin('own-repo', { 'skills/new/SKILL.md': 'n' }),
            [sha(12)]: plugin('own-repo', { 'hooks/hooks.json': '{"hooks":{}}' }),
            [sha(13)]: plugin('own-repo', {}, '1.0.0'),
            [sha(14)]: plugin('own-repo', { 'README.md': 'docs only' }, '1.0.0'),
            [sha(15)]: plugin('own-repo', {}, '1.1.0'),
        },
    },
    'acme/mono': {
        refs: { main: sha(20), v1: sha(20), 'feature/x': sha(21) },
        commits: {
            [sha(20)]: { 'README.md': 'x', ...plugin('mono', { '.mcp.json': '{"mcpServers":{"db":{}}}', 'bin/a/b/c.sh': 'x' }, undefined, 'tools/mono/') },
            [sha(21)]: plugin('mono', { 'commands/go.md': 'g' }, undefined, 'tools/mono/'),
            [sha(22)]: { 'README.md': 'nothing here' },
        },
    },
    'acme/reserved': { refs: { main: sha(30) }, commits: { [sha(30)]: market([], 'direct') } },
    'acme/linked': { refs: { main: sha(31) }, commits: { [sha(31)]: plugin('linked', { 'skills/link': { symlink: 'linked-skill' } }) } },
});
const tokens = { 'https://github.com/acme/market': WORK, 'https://github.com/acme/own-repo': WORK };

const step = (op, args = {}, change) => ({ op, args, change });
const move = (repo, n, ref = 'main') => (r) => { r[repo].refs[ref] = sha(n); };
const scenarios = {
    marketplaces: { steps: [
        step('addMarketplace', { spec: 'acme/market' }),
        step('addMarketplace', { spec: 'https://github.com/acme/market' }),
        step('addMarketplace', { spec: 'acme/reserved' }),
        step('addMarketplace', { spec: 'not a source' }),
        step('addMarketplace', { spec: 'acme/mono' }),
        step('browse'), step('browse', { marketplace: 'team' }), step('browse', { marketplace: 'nope' }),
        step('setMarketplaceAutoUpdate', { name: 'team', autoUpdate: true }),
        step('refreshMarketplace', { name: 'team' }, move('acme/market', 2)),
        step('setMarketplaceAutoUpdate', { name: 'team', autoUpdate: null }),
        step('setMarketplaceAutoUpdate', { name: 'nope', autoUpdate: true }),
        step('refreshMarketplace', { name: 'team' }, move('acme/market', 3)),
        step('refreshMarketplace', { name: 'nope' }),
        step('removeMarketplace', { name: 'nope' }),
        step('removeMarketplace', { name: 'team' }),
    ] },
    access: { tokens: {}, steps: [
        step('addMarketplace', { spec: 'acme/market' }),
        step('addMarketplace', { spec: 'acme/mono#broken' }),
        step('install', { spec: 'acme/ghost' }),
        step('install', { spec: 'acme/mono:tools/mono#missing' }),
        step('install', { spec: 'acme/mono:tools/none' }),
    ] },
    denied: { tokens: { 'https://github.com/acme/market': { token: 'wrong', login: 'other' } }, steps: [step('addMarketplace', { spec: 'acme/market' })] },
    install: { steps: [
        step('addMarketplace', { spec: 'acme/market' }),
        ...['inside@team', 'own-repo@team', 'mono@team', 'pinned@team', 'gitlab@team', 'nope@team', 'inside@nope', 'acme/mono:tools/mono#feature/x', '../x', 'a b'].map(spec => step('install', { spec })),
        step('browse'),
        step('install', { spec: 'own-repo@team' }, move('acme/own-repo', 11)),
        step('install', { spec: 'https://github.com/acme/mono/tree/v1/tools/mono' }),
        step('remove', { id: 'mono@direct' }),
        step('install', { spec: 'https://github.com/acme/mono/tree/v1/tools/mono' }),
        step('removeMarketplace', { name: 'team' }),
        step('removeMarketplace', { name: 'team', force: true }),
    ] },
    preview: { steps: [
        step('addMarketplace', { spec: 'acme/market' }),
        ...['inside@team', 'mono@team', 'mono@team', 'pinned@team', 'gitlab@team', 'nope@team', 'none'].map(id => step('preview', { id })),
        step('preview', { id: 'own-repo@team' }, r => { r['acme/own-repo'].truncated = true; }),
        step('preview', { id: 'mono@team' }, r => { r['acme/mono'].commits[sha(23)] = plugin('mono', { 'skills/link': { symlink: 'mono-skill' } }, undefined, 'tools/mono/'); r['acme/mono'].refs.main = sha(23); }),
        step('preview', { id: 'mono@team' }, move('acme/mono', 22)),
    ] },
    updates: { steps: [
        step('addMarketplace', { spec: 'acme/market' }),
        step('install', { spec: 'own-repo@team' }), step('install', { spec: 'inside@team' }), step('install', { spec: 'pinned@team' }),
        step('checkUpdates'),
        step('checkUpdates', {}, move('acme/own-repo', 11)),
        step('setAutoUpdate', { autoUpdate: true }),
        step('checkUpdates'),
        step('checkUpdates', {}, move('acme/own-repo', 12)),
        step('update', { id: 'own-repo@team' }),
        step('update', { id: 'own-repo@team' }),
        step('update', { id: 'ghost@team' }),
        step('setAutoUpdate', { autoUpdate: false }),
        step('checkUpdates', { apply: true }, move('acme/own-repo', 13)),
        step('checkUpdates', { apply: true }, move('acme/own-repo', 14)),
        step('setMarketplaceAutoUpdate', { name: 'team', autoUpdate: true }),
        step('checkUpdates', { ids: ['own-repo@team'] }, move('acme/own-repo', 15)),
        step('checkUpdates', { ids: ['inside@team'] }, move('acme/market', 2)),
        step('checkUpdates', { apply: true }, move('acme/market', 4)),
        step('checkUpdates', {}, move('acme/market', 3)),
    ] },
    direct: { steps: [
        step('install', { spec: 'acme/mono:tools/mono#feature/x' }),
        step('checkUpdates'),
        step('checkUpdates', {}, move('acme/mono', 20, 'feature/x')),
        step('update', { id: 'mono@direct' }),
        step('install', { spec: 'acme/own-repo' }),
        step('update', { id: 'own-repo@direct' }, move('acme/own-repo', 11)),
        step('install', { spec: 'acme/linked' }),
        step('checkUpdates', { ids: [] }),
    ] },
    enablement: { files: { 'plugins/data/mono-direct/keep.txt': 'x' }, steps: [
        step('install', { spec: 'acme/mono:tools/mono' }),
        step('setEnabled', { id: 'mono@direct', scope: 'global', enabled: false }),
        step('setEnabled', { id: 'mono@direct', scope: 'project', enabled: true, key: 'proj' }),
        step('setEnabled', { id: 'mono@direct', scope: 'chat', enabled: false, key: 'c1' }),
        step('setEnabled', { id: 'mono@direct', scope: 'chat', enabled: null, key: 'c1' }),
        step('setEnabled', { id: 'mono@direct', scope: 'project', enabled: true }),
        step('setEnabled', { id: 'ghost@x', scope: 'chat', enabled: true, key: 'c1' }),
        step('setEnabled', { id: 'ghost@x', scope: 'chat', enabled: true, key: 'c1', allowUninstalled: true }),
        step('setEnabled', { id: 'global@coc', scope: 'global', enabled: false }),
        step('remove', { id: 'mono@direct', deleteData: true }),
        step('remove', { id: 'mono@direct' }),
    ] },
    local: {
        files: {
            ...Object.fromEntries(Object.entries({ ...market([{ name: 'live', source: './live' }, { name: 'gone', source: './gone' }, { name: 'own-repo', source: 'acme/own-repo' }], 'here'), 'live/commands/hello.md': 'hi' }).map(([k, v]) => [`market/${k}`, v])),
            'my-plugin/skills/s/SKILL.md': 'x', 'empty/README.md': 'x',
        },
        steps: [
            step('addMarketplace', { spec: '<ROOT>/market' }),
            step('install', { spec: 'live@here' }), step('install', { spec: 'gone@here' }), step('install', { spec: 'own-repo@here' }),
            step('preview', { id: 'live@here' }),
            step('install', { spec: '<ROOT>/my-plugin' }), step('install', { spec: '<ROOT>/my-plugin' }), step('install', { spec: '<ROOT>/empty' }), step('install', { spec: '<ROOT>/none' }),
            step('checkUpdates', { apply: true }),
            step('refreshMarketplace', { name: 'here' }),
            step('remove', { id: 'my-plugin@direct' }),
            step('removeMarketplace', { name: 'here', force: true }),
        ],
    },
};

const call = {
    addMarketplace: (s, a) => s.addMarketplace(a.spec), refreshMarketplace: (s, a) => s.refreshMarketplace(a.name),
    removeMarketplace: (s, a) => s.removeMarketplace(a.name, { force: a.force }), setMarketplaceAutoUpdate: (s, a) => s.setMarketplaceAutoUpdate(a.name, a.autoUpdate),
    browse: (s, a) => s.browse(a.marketplace), preview: (s, a) => s.preview(a.id), install: (s, a) => s.install(a.spec),
    checkUpdates: (s, a) => s.checkUpdates(a), update: (s, a) => s.update(a.id), remove: (s, a) => s.remove(a.id, a),
    setAutoUpdate: (s, a) => s.setAutoUpdate(a.autoUpdate), setEnabled: (s, a) => s.setEnabled(a.id, a.scope, a.enabled, a.key, a.allowUninstalled),
};

/** Every file under the store but `state.json` and `tmp/`: `path mode content`. */
function snapshot(dir, rel = '') {
    if (!fs.existsSync(path.join(dir, rel))) return [];
    return fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1)).flatMap(e => {
        const at = path.posix.join(rel, e.name);
        if (at === 'state.json' || at === 'tmp') return [];
        const full = path.join(dir, at);
        if (e.isDirectory()) return snapshot(dir, at);
        if (e.isSymbolicLink()) return [`${at} -> ${fs.readlinkSync(full)}`];
        return [`${at} ${(fs.statSync(full).mode & 0o111 ? 'x' : '-')} ${fs.readFileSync(full, 'utf8')}`];
    });
}

async function main() {
    const golden = [];
    for (const [name, scenario] of Object.entries(scenarios)) {
        const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-store-')));
        const sub = (v) => JSON.parse(JSON.stringify(v ?? null).split('<ROOT>').join(root));
        const unsub = (v) => JSON.parse(JSON.stringify(v ?? null).split(root).join('<ROOT>'));
        for (const [file, content] of Object.entries(scenario.files ?? {})) {
            fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
            fs.writeFileSync(path.join(root, file), content);
        }
        const world = repos();
        const github = fakeGitHub(world);
        const accounts = scenario.tokens ?? tokens;
        let requests = [];
        const service = new PluginService(root, {
            tokenFor: async url => accounts[url] ?? {},
            now: () => new Date('2026-12-12T00:00:00Z'),
            fetch: async (url, init) => {
                const { status, body } = url.endsWith('/commits/broken') ? { status: 200, body: Buffer.from('{"sha":"x"}') } : await github.fetch(url, init);
                requests.push({ url, headers: init.headers, status, body: body.toString('base64') });
                return new Response(body, { status });
            },
        });
        const steps = [];
        for (const { op, args, change } of scenario.steps) {
            change?.(world);
            requests = [];
            let result;
            try { result = { ok: unsub(await call[op](service, sub(args))) }; } catch (e) { result = { error: unsub(e.message), name: e.name }; }
            const state = path.join(root, 'plugins', 'state.json');
            requests.sort((a, b) => (a.url < b.url ? -1 : 1));
            steps.push({
                op, args, requests, result,
                state: fs.existsSync(state) ? unsub(fs.readFileSync(state, 'utf8')) : null,
                files: unsub(snapshot(path.join(root, 'plugins'))),
            });
        }
        fs.rmSync(root, { recursive: true, force: true });
        golden.push({ name, files: scenario.files ?? {}, tokens: accounts, steps });
    }
    fs.writeFileSync(out, JSON.stringify(golden, null, 1) + '\n');
    for (const s of golden) for (const x of s.steps) console.log(s.name, x.op, JSON.stringify(x.args), x.result.error ? `${x.result.name}: ${x.result.error}` : 'ok');
}

main().catch((e) => { console.error(e); process.exit(1); });
