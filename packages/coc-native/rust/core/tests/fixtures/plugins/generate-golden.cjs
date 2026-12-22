#!/usr/bin/env node
// Records what coc's pre-port plugin store TypeScript
// (`packages/coc/src/server/plugins`: plugin-manifest.ts, tar-extract.ts,
// plugin-service.ts) answered for the cases in this file, as golden.json.
//
// Run with a CommonJS build of those three files (esbuild bundles of the
// pre-port sources, `@plusplusoneplusplus/coc-native` external, with
// plugin-service.ts's private helpers `normalizeState`, `addsRisk`,
// `isLocalSpec` and `expandHome` exported):
//   NODE_PATH=<repo>/node_modules node generate-golden.cjs <build dir>
//
// Folder cases build their tree in a fresh temp folder; paths under it are
// written as `<ROOT>`. Path-resolving cases run with the working directory
// `/` and the home folder `/home/u` (POSIX only).
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');

const dist = path.resolve(process.argv[2] || '');
if (!process.argv[2]) throw new Error('usage: generate-golden.cjs <build dir>');
const manifest = require(path.join(dist, 'plugin-manifest.js'));
const tar = require(path.join(dist, 'tar-extract.js'));
const service = require(path.join(dist, 'plugin-service.js'));

const plain = (v) => JSON.parse(JSON.stringify(v === undefined ? null : v));
const errorOf = (e) => ({ error: e.message, name: e.name });

// ---------------------------------------------------------------------------
// Trees: relpath -> string | object (written as JSON) | { dir: true } | { link }
// ---------------------------------------------------------------------------

const trees = {
    claude: {
        '.claude-plugin/plugin.json': { name: 'deploy-tools', version: '1.2.0', description: '  Deploys  ', mcpServers: { inline: { command: 'node' } }, author: { name: 'Acme' }, homepage: 'https://acme.test/x' },
        'skills/deploy/SKILL.md': '---\nname: deploy\n---',
        'skills/zeta/SKILL.md': 'z',
        'skills/Alpha/SKILL.md': 'a',
        'skills/not-a-skill/README.md': 'x',
        'skills/file.md': 'x',
        'agents/reviewer.md': 'a',
        'agents/helper.agent.md': 'a',
        'agents/helper.md': 'a',
        'agents/notes.txt': 'a',
        'com.github.copilot/agents/reviewer.md': 'a',
        'com.github.copilot/agents/extra.agent.md': 'a',
        'commands/status.md': 'c',
        'com.github.copilot/commands/status.md': 'c',
        'com.github.copilot/commands/deploy.md': 'c',
        'hooks/hooks.json': { hooks: {} },
        '.mcp.json': { mcpServers: { api: { command: 'node' }, zed: {} } },
        'mcp.json': { mcpServers: ['first', 'second'] },
        '.github/mcp.json': { mcpServers: { api: {}, 'b-server': {} } },
        'bin/tool': '#!/bin/sh',
    },
    agentPlugins: { 'plugin.json': { $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json', name: 'portable', lspServers: { x: {} } }, 'mcp.json': { mcpServers: { docs: {} } }, 'SKILL.md': 'x' },
    agentPluginsBadSchema: { 'plugin.json': { $schema: 'https://agent-plugins.org/schemas/1.0/plugin.schema.json', name: 'legacy-ish' }, '.lsp.json': {} },
    copilotRoot: { 'plugin.json': { name: 'legacy', hooks: 0, lspServers: '' }, 'agents/helper.agent.md': 'x', 'hooks.json': '{}' },
    copilotDotPlugin: { '.plugin/plugin.json': { name: 'dot-plugin', version: 3 }, 'commands/run.md': 'x' },
    copilotGithub: { '.github/plugin/plugin.json': { name: 'gh-plugin', displayName: ' GH ', repository: 'https://github.com/a/b', homepage: 'javascript:alert(1)' }, 'lsp.json': '{}' },
    codex: { '.codex-plugin/plugin.json': { name: 'codex-only' }, 'skills/s/SKILL.md': 'x' },
    claudeBeatsRoot: { 'plugin.json': { name: 'root-one' }, '.claude-plugin/plugin.json': { name: 'claude-one' }, 'commands/a.md': 'x' },
    noManifest: { 'skills/s/SKILL.md': 'x' },
    skillOnly: { 'SKILL.md': '---\nname: x\n---' },
    notPlugin: { 'README.md': 'x' },
    badJson: { '.claude-plugin/plugin.json': '{ not json', 'plugin.json': '[1,2]', 'commands/x.md': 'x' },
    badName: { '.claude-plugin/plugin.json': { name: 'github/advanced-security' }, 'commands/x.md': 'x' },
    blankName: { '.claude-plugin/plugin.json': { name: '   ', version: '  ', description: '' }, 'commands/x.md': 'x' },
    copilotHooksDir: { 'com.github.copilot/hooks/hooks.json': '{}' },
    binOnly: { 'bin/tool': 'x' },
    linked: { 'real/x.md': 'x', 'commands': { link: 'real' }, 'skills/linked': { link: '../real' }, 'skills/real-skill/SKILL.md': 'x', 'plugin.json': { name: 'linked' } },
    mcpInlineArray: { '.claude-plugin/plugin.json': { name: 'arr', mcpServers: ['x'] }, '.mcp.json': { mcpServers: 'nope' } },

    marketClaude: {
        '.claude-plugin/marketplace.json': {
            name: ' team-tools ', owner: { name: 'Team' }, metadata: { description: 'Ours', pluginRoot: './plugins/' },
            plugins: [
                { name: 'local-one', source: './plugins/local-one', version: '1.0.0', category: ' dev ' },
                { name: 'rooted', source: 'rooted' },
                { name: 'gh', source: { source: 'github', repo: 'acme/gh-plugin', ref: 'v2' } },
                { name: 'sub', source: { source: 'git-subdir', url: 'https://github.com/acme/mono.git', path: './tools//sub/', sha: 'a'.repeat(40) } },
                { name: 'gitlab', source: { source: 'url', url: 'https://gitlab.com/acme/x.git' } },
                { name: 'npm-one', source: { source: 'npm', package: '@acme/x' } },
                { name: 'escape', source: '../outside' },
                { name: 'bad name!', source: './x' },
                { name: 'disp', source: './d', displayName: 'Plugin D', author: { name: 'Acme', email: 'x@example.com' }, homepage: 'https://acme.test/d' },
                { name: 'disp2', source: './d2', author: 'Solo', homepage: 'http://plain.test', repository: 'HTTPS://github.com/solo/b' },
                { name: 'disp3', source: './d3', homepage: 'https://has space' },
                null, 'str', 42, [],
                { name: 'missing' },
                { name: 'nullsrc', source: null },
                { name: 'local', source: { source: 'local', path: './plugins/l' } },
                { name: 'local-dd', source: { source: 'local', path: '../x' } },
                { name: 'ghshort', source: 'owner/repo.git' },
                { name: 'ghurl', source: 'https://github.com/o/r/' },
                { name: 'gitat', source: 'git@github.com:o/r.git' },
            ],
        },
    },
    marketCopilot: { '.github/plugin/marketplace.json': { name: 'gh-style', plugins: [{ name: 'a', source: 'a' }] }, '.claude-plugin/marketplace.json': { name: 'later' } },
    marketRoot: { 'marketplace.json': { name: 'root-m', description: 'Top', metadata: { description: 'Meta' }, plugins: 'nope' } },
    marketCodex: { '.agents/plugins/marketplace.json': { name: 'codex-style', metadata: [], plugins: [{ name: 'b', source: { source: 'local', path: './plugins/b' } }] } },
    marketBadName: { '.plugin/marketplace.json': { name: 'bad/name' } },
    marketSkipsBadJson: { 'marketplace.json': 'nope', '.plugin/marketplace.json': { name: 'second' } },
    marketNone: { 'README.md': 'x' },
};

function build(root, tree) {
    for (const [rel, spec] of Object.entries(tree)) {
        const full = path.join(root, ...rel.split('/'));
        fs.mkdirSync(path.dirname(full), { recursive: true });
        if (typeof spec === 'string') fs.writeFileSync(full, spec);
        else if (spec && spec.dir) fs.mkdirSync(full, { recursive: true });
        else if (spec && spec.link) fs.symlinkSync(spec.link, full);
        else fs.writeFileSync(full, JSON.stringify(spec));
    }
}

/** Files with their text, empty folders and links under `dir`. */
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
            else out[childRel] = { text: fs.readFileSync(childAbs, 'utf-8'), exec: (fs.statSync(childAbs).mode & 0o111) !== 0 };
        }
    };
    walk(dir, '');
    return out;
}

function tempRoot() {
    return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-plugins-golden-')));
}

const unsub = (value, root) => JSON.parse(JSON.stringify(value === undefined ? null : value).split(root).join('<ROOT>'));

// ---------------------------------------------------------------------------
// Tarballs (GitHub's shape: every path under `<prefix>/`, pax global header)
// ---------------------------------------------------------------------------

function header(name, size, type, mode, link = '', opts = {}) {
    const h = Buffer.alloc(512);
    h.write(name, 0, 100, 'utf8');
    h.write(opts.modeText ?? (mode.toString(8).padStart(7, '0') + '\0'), 100, 8, 'ascii');
    h.write('0000000\0', 108, 8, 'ascii');
    h.write('0000000\0', 116, 8, 'ascii');
    h.write(opts.sizeText ?? (size.toString(8).padStart(11, '0') + '\0'), 124, 12, 'ascii');
    h.write('00000000000\0', 136, 12, 'ascii');
    h.write(type, 156, 1, 'ascii');
    h.write(link, 157, 100, 'utf8');
    h.write('ustar\0', 257, 6, 'ascii');
    h.write('00', 263, 2, 'ascii');
    if (opts.prefix) h.write(opts.prefix, 345, 155, 'utf8');
    h.fill(0x20, 148, 156);
    let sum = 0;
    for (const b of h) sum += b;
    h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
    return h;
}

const pad = (data) => (data.length % 512 ? Buffer.concat([data, Buffer.alloc(512 - (data.length % 512))]) : data);

function paxData(records) {
    let body = '';
    for (const [k, v] of Object.entries(records)) {
        const rest = ` ${k}=${v}\n`;
        let len = rest.length + 1;
        while (String(len).length + rest.length !== len) len = String(len).length + rest.length;
        body += `${len}${rest}`;
    }
    return Buffer.from(body, 'utf8');
}

/** Entries: [name, { type, content, mode, link, pax, prefix, sizeText, modeText, raw }]. */
function tarball(entries, prefix = 'owner-repo-abc1234') {
    const parts = [header('pax_global_header', 0, 'g', 0o644), header(`${prefix}/`, 0, '5', 0o755)];
    for (const [rel, e] of entries) {
        if (e.raw) { parts.push(e.raw); continue; }
        const name = e.noPrefix ? rel : `${prefix}/${rel}`;
        if (e.pax) { const d = paxData(e.pax); parts.push(header('PaxHeader', d.length, 'x', 0o644), pad(d)); }
        if (e.gnuLong) { const d = Buffer.from(e.gnuLong + '\0'); parts.push(header('././@LongLink', d.length, e.gnuType ?? 'L', 0o644), pad(d)); }
        const data = Buffer.from(e.content ?? '', 'utf8');
        parts.push(header(name.slice(0, 100), e.type === '0' || e.type === undefined ? data.length : 0, e.type ?? '0', e.mode ?? 0o644, e.link ?? '', e));
        if ((e.type ?? '0') === '0' && data.length) parts.push(pad(data));
    }
    parts.push(Buffer.alloc(1024));
    return zlib.gzipSync(Buffer.concat(parts));
}

const longPath = `${'deep/'.repeat(25)}file.txt`;
const tarCases = [
    { name: 'basic', gz: tarball([['README.md', { content: 'hi' }], ['skills/a/SKILL.md', { content: 'skill' }], ['empty', { type: '5' }]]) },
    { name: 'subdir', subdir: './plugins/one/', gz: tarball([['plugins/one/plugin.json', { content: '{}' }], ['plugins/two/x', { content: 'no' }], ['plugins/one-extra/y', { content: 'no' }], ['plugins/one', { type: '5' }]]) },
    { name: 'subdir-backslash', subdir: 'plugins\\one', gz: tarball([['plugins/one/a/b.txt', { content: 'b' }], ['plugins/x.txt', { content: 'x' }]]) },
    { name: 'pax-long', gz: tarball([[longPath, { content: 'long', pax: { path: `owner-repo-abc1234/${longPath}` } }]]) },
    { name: 'gnu-long', gz: tarball([['short', { content: 'gnu', gnuLong: `owner-repo-abc1234/${'g/'.repeat(60)}gnu.txt` }]]) },
    { name: 'ustar-prefix', gz: tarball([['name.txt', { content: 'p', noPrefix: true, prefix: 'owner-repo-abc1234/pre/fix' }]]) },
    { name: 'escapes', gz: tarball([['../evil.txt', { content: 'x' }], ['ok.txt', { content: 'ok' }], ['a/../../b.txt', { content: 'x' }], ['C:/win.txt', { content: 'x' }], ['out', { type: '2', link: '../../outside' }], ['abs', { type: '2', link: '/etc/passwd' }], ['in', { type: '2', link: 'ok.txt' }], ['sub/up', { type: '2', link: '../ok.txt' }]]) },
    { name: 'symlink-dir', gz: tarball([['shared/SKILL.md', { content: 's' }], ['skills/link', { type: '2', link: '../shared' }]]) },
    { name: 'exec-bit', gz: tarball([['bin/tool', { content: '#!/bin/sh', mode: 0o755 }], ['plain', { content: 'x' }], ['grp', { content: 'g', mode: 0o710 }]]) },
    { name: 'types', gz: tarball([['hard', { type: '1', link: 'x' }], ['fifo', { type: '6' }], ['contig', { type: '7', content: 'c' }], ['dot/./x.txt', { content: 'dot' }], ['dup.txt', { content: 'first' }], ['dup.txt', { content: 'second' }]]) },
    { name: 'root-only', gz: tarball([['', { type: '5' }]]) },
    { name: 'bad-size', gz: tarball([['a.txt', { content: 'a' }], ['nan.txt', { sizeText: 'zz\0', content: '' }], ['after.txt', { content: 'never' }]]) },
    { name: 'pax-linkpath', gz: tarball([['t.txt', { content: 't' }], ['l', { type: '2', link: 'zzz', pax: { linkpath: 't.txt', comment: 'x=y' } }]]) },
    { name: 'not-gzip', gz: Buffer.from('plain text, not gzip') },
    { name: 'truncated', gz: zlib.gzipSync(Buffer.alloc(2048, 1)).subarray(0, 20) },
    { name: 'empty', gz: Buffer.alloc(0) },
];

// ---------------------------------------------------------------------------
// Cases
// ---------------------------------------------------------------------------

const names = ['a', 'A1', 'my-plugin', 'my.plugin_2', 'x'.repeat(64), 'x'.repeat(65), '-a', 'a-', 'a..b', 'a.b', '', ' a', 'a b', 'é', 'K', 'ab', 'a_', '_a', '9', 'Github/x'];
const repos = ['acme/tool', ' acme/tool.git ', 'acme/tool.git.git', 'https://github.com/acme/tool.git', 'http://github.com/acme/tool/', 'git@github.com:acme/tool', 'https://github.com/acme/tool//', 'https://GITHUB.com/a/b', 'https://github.com/a', 'a/b/c', 'a_b/c', 'a/b c', '', 'https://github.com:443/a/b', 'git@github.com/a/b', 'a/.git'];
const repoPaths = ['./plugins\\one/', '', '.', '/a//b/', 'a/./b', '..', '\\x\\y'];
const sources = [
    'acme/tool', './local', '/abs', '.hidden/x', 'plain', 'a/../b', '..\\up', '', 'https://github.com/o/r',
    null, false, 0, 7, 'x', [], [1], {}, { source: 'github' }, { source: 'github', repo: '  acme/r  ', ref: ' main ', sha: ' ', path: ' tools/x/ ' },
    { source: 'github', repo: 'not a repo' }, { source: 'url', url: 'git@github.com:o/r.git', path: '.' }, { source: 'git-subdir', url: 'o/r', path: 'a/../b' },
    { source: 'local', path: './p' }, { source: 'local' }, { source: 'local', path: '../p' }, { source: '  ', repo: 'a/b' }, { source: 'npm' }, { source: 1 },
];
const roots = ['', 'plugins', 'plugins/sub'];
const specs = [
    'acme/market', 'acme/market#stable', 'acme/market#', 'acme/mono:tools/x#v1', 'acme/mono:./tools//x/', 'acme/mono:', 'acme/mono.git', ' acme/m ',
    'https://github.com/acme/mono.git', 'https://github.com/acme/mono/tree/main/tools/x', 'https://github.com/acme/mono/tree/main', 'https://github.com/acme/mono/tree/main#other',
    'https://GHE.Example.com/Acme/Mono', 'https://github.com/acme/mono/blob/main/x', 'https://github.com/acme', 'https://github.com/ac_me/x', 'https://github.com/a/b%20c',
    'http://github.com/acme/mono', 'not a spec', '', 'a/b:c://x', 'https://github.com/a/b/tree//x', 'https://github.com/a/b/tree/feat%2Fx/p%20q', 'a/b/c', 'x@y', 'a/.git',
];
const sourceUrls = [
    [{ kind: 'github', host: 'ghe.test', owner: 'o', repo: 'r', sha: 'abc', path: 'tools/x y' }],
    [{ kind: 'github', owner: 'o', repo: 'r' }],
    [{ kind: 'github', owner: 'o', repo: 'r', ref: 'v1' }],
    [{ kind: 'github', owner: 'o', repo: 'r', path: '' , ref: '' }],
    [{ kind: 'github', owner: 'o', repo: 'r', ref: 'feat/x#1' }, { source: { kind: 'github', host: 'm.test', owner: 'm', repo: 'mk' } }],
    [{ kind: 'path', path: 'plugins/a' }, { sha: 'mmm', source: { kind: 'github', host: 'github.com', owner: 'm', repo: 'mk' } }],
    [{ kind: 'path', path: 'plugins/a' }, { source: { kind: 'local', path: '/x' } }],
    [{ kind: 'path', path: '' }, { source: { kind: 'github', host: 'github.com', owner: 'm', repo: 'mk' } }],
    [{ kind: 'marketplace', path: 'p', sha: 's1' }, { sha: 'other', source: { kind: 'github', host: 'github.com', owner: 'm', repo: 'mk' } }],
    [{ kind: 'local', path: '/x' }, { source: { kind: 'github', host: 'github.com', owner: 'm', repo: 'mk' } }],
    [{ kind: 'unsupported', type: 'npm' }],
];
const dataKeys = ['p@m', 'a.b@c d', 'x/y', 'emoji😀@m', '', 'ok_-'];
const localSpecs = ['/abs', './rel', '../up', '.', '~', '~/x', '~\\y', '~z', 'C:\\x', 'c:/x', 'C:x', 'acme/x', 'x@m'];
const comp = (o) => ({ components: { skills: [], agents: [], commands: [], mcpServers: [], hooks: false, lspServers: false, bin: false, ...o } });
const risks = [
    [comp({}), comp({})], [comp({}), comp({ hooks: true })], [comp({ hooks: true }), comp({ hooks: true })], [comp({}), comp({ lspServers: true })],
    [comp({}), comp({ bin: true })], [comp({ mcpServers: ['a'] }), comp({ mcpServers: ['a'] })], [comp({ mcpServers: ['a'] }), comp({ mcpServers: ['b'] })],
    [comp({ mcpServers: ['a', 'b'] }), comp({ mcpServers: [] })], [comp({ hooks: true, bin: true }), comp({})],
];
const rawStates = [
    null, '', 'not json', '[]', '"x"', '5', 'null', '{}',
    JSON.stringify({ version: 3, extra: 1, marketplaces: [{ name: 'm' }], plugins: 'no', enablement: { global: null, projects: { p: { 'a@b': false } } }, settings: { autoUpdate: 'yes' } }),
    JSON.stringify({ settings: { autoUpdate: true, other: 1 }, enablement: [], plugins: [{ id: 'z@y' }] }),
    JSON.stringify({ enablement: { chats: { '2': { 'a@b': true }, c: {} }, global: { 'a@b': true } }, settings: null }),
];

async function main() {
    const cases = [];
    const push = (op, args, result) => cases.push({ op, args: plain(args), result: plain(result) });

    for (const n of names) push('isValidPluginName', [n], manifest.isValidPluginName(n));
    for (const r of repos) push('parseGitHubRepo', [r], manifest.parseGitHubRepo(r));
    for (const p of repoPaths) push('normalizeRepoPath', [p], tar.normalizeRepoPath(p));
    for (const s of sources) for (const root of roots) push('parsePluginSource', [s, root], manifest.parsePluginSource(s, root));
    push('parsePluginSource', [null, ''], manifest.parsePluginSource(undefined));
    for (const s of specs) push('parseGitHubSpec', [s], service.parseGitHubSpec(s));
    for (const [src, m] of sourceUrls) push('pluginSourceUrl', [src, m ?? null], service.pluginSourceUrl(src, m));
    for (const k of dataKeys) push('pluginDataKey', [k], service.pluginDataKey(k));
    for (const s of localSpecs) push('isLocalSpec', [s], service.isLocalSpec(s));
    for (const [a, b] of risks) push('addsRisk', [a, b], service.addsRisk(a, b));

    // Path rules: the working directory is `/`, the home folder `/home/u`.
    const cwd = process.cwd();
    const realHome = os.homedir;
    os.homedir = () => '/home/u';
    process.chdir('/');
    const svc = new service.PluginService('/data', { tokenFor: async () => ({}) });
    for (const s of [...localSpecs.filter((x) => service.isLocalSpec(x) && !/^[a-zA-Z]:/.test(x)), 'acme/m', 'acme/m#r', 'https://ghe.test/o/r.git#v', 'acme/m:sub', 'bad spec', 'x@y']) {
        let result;
        try { result = { ok: svc.parseMarketplaceSpec(s) }; } catch (e) { result = errorOf(e); }
        cases.push({ op: 'parseMarketplaceSpec', args: [s], cwd: '/', home: '/home/u', result: plain(result) });
    }
    const market = (source, sha) => ({ name: 'mk', source, ...(sha ? { sha } : {}), fetchedAt: 'x', catalog: [] });
    for (const [m, rel] of [
        [market({ kind: 'github', host: 'github.com', owner: 'o', repo: 'r' }), 'plugins/a'],
        [market({ kind: 'github', host: 'github.com', owner: 'o', repo: 'r' }), '/a//b/'],
        [market({ kind: 'github', host: 'github.com', owner: 'o', repo: 'r' }), ''],
        [market({ kind: 'local', path: '/mk' }), 'plugins/a'],
        [market({ kind: 'local', path: '/mk' }), ''],
        [market({ kind: 'local', path: '/mk' }), '../x'],
        [market({ kind: 'local', path: '/mk' }), '..x'],
        [market({ kind: 'local', path: '/mk' }), '/elsewhere'],
    ]) {
        let result;
        try { result = { ok: svc.entryDir(m, 'pl', rel) }; } catch (e) { result = errorOf(e); }
        cases.push({ op: 'entryDir', args: [m, 'pl', rel], root: '/data/plugins', result: plain(result) });
    }
    os.homedir = realHome;
    process.chdir(cwd);

    // Records, through the service's own `record`.
    const fixedSvc = new service.PluginService('/data', { tokenFor: async () => ({}), now: () => new Date('2026-12-12T00:00:00Z') });
    const summary = (version) => ({ name: 'p', ...(version !== undefined ? { version } : {}), format: 'claude', components: comp({}).components, providers: ['claude', 'copilot'] });
    for (const [name, mk, version, entryVersion] of [['p', 'm', '1.0.0', '0.9'], ['p', 'direct', undefined, '2.0'], ['p', 'm', undefined, undefined], ['bad name', 'm', undefined, undefined], ['p', 'm', '', '']]) {
        let result;
        const source = { kind: 'github', host: 'github.com', owner: 'o', repo: 'r', sha: 'a'.repeat(40) };
        try { result = { ok: fixedSvc.record(name, mk, source, '/data/plugins/cache/x', summary(version), entryVersion) }; } catch (e) { result = errorOf(e); }
        cases.push({ op: 'record', args: plain([name, mk, source, '/data/plugins/cache/x', summary(version), entryVersion ?? null, '2026-12-12T00:00:00.000Z']), result: plain(result) });
    }

    // State files: normalize, then the bytes `write` puts on disk.
    for (const raw of rawStates) {
        const root = tempRoot();
        try {
            const s = new service.PluginService(root, { tokenFor: async () => ({}) });
            if (raw !== null) { fs.mkdirSync(path.join(root, 'plugins')); fs.writeFileSync(path.join(root, 'plugins', 'state.json'), raw); }
            const state = await s.read();
            await s.write(state);
            cases.push({ op: 'state', raw, result: plain(state), written: fs.readFileSync(path.join(root, 'plugins', 'state.json'), 'utf8') });
        } finally { fs.rmSync(root, { recursive: true, force: true }); }
    }
    cases.push({ op: 'stateText', state: { a: 'quote"\\\n\t\u0001é😀', n: [1.5, 1e21, -0, 0.000001, 1e-7], e: {}, l: [], o: { x: [{}] } }, written: JSON.stringify({ a: 'quote"\\\n\t\u0001é😀', n: [1.5, 1e21, -0, 0.000001, 1e-7], e: {}, l: [], o: { x: [{}] } }, null, 2) });

    // Enablement: a sequence of setEnabled calls through the service, and remove.
    {
        const root = tempRoot();
        try {
            const s = new service.PluginService(root, { tokenFor: async () => ({}) });
            const pl = (id) => ({ id, name: id.split('@')[0], marketplace: id.split('@')[1], source: { kind: 'local', path: '/x' }, dir: '/x', installedAt: 'x', updatedAt: 'x', manifest: summary() });
            await s.write({ version: 1, marketplaces: [], plugins: [pl('a@m'), pl('b@m')], enablement: { global: {}, projects: {}, chats: {} }, settings: { autoUpdate: false } });
            const steps = [
                ['a@m', 'global', false], ['b@m', 'global', true], ['a@m', 'project', true, 'p1'], ['a@m', 'chat', false, 'c1'], ['b@m', 'chat', true, 'c1'],
                ['b@m', 'project', false, 'p1'], ['a@m', 'chat', null, 'c1'], ['zz@m', 'chat', true, 'c2'], ['zz@m', 'chat', true, 'c2', true], ['zz@m', 'global', true, undefined, true],
                ['global@coc', 'global', false], ['a@m', 'project', true], ['a@m', 'project', true, ''], ['a@m', 'other', true, 'o1'], ['a@m', 'global', null], ['b@m', 'project', null, 'p1'],
                ['a@m', 'project', false, 'p2'], ['b@m', 'chat', false, 'c3'],
            ];
            for (const [id, scope, enabled, key, allow] of steps) {
                let result = { ok: null };
                try { await s.setEnabled(id, scope, enabled, key, allow ?? false); } catch (e) { result = errorOf(e); }
                const state = await s.read();
                const checks = [];
                for (const pid of ['a@m', 'b@m', 'zz@m', 'global@coc']) for (const ctx of [{}, { projectId: 'p1' }, { chatId: 'c1' }, { projectId: 'p1', chatId: 'c1' }, { projectId: 'p2', chatId: 'c3' }, { projectId: '', chatId: '' }]) {
                    checks.push([pid, ctx.projectId ?? null, ctx.chatId ?? null, service.PluginService.isEnabled(state, pid, ctx)]);
                }
                cases.push({ op: 'setEnabled', args: plain([id, scope, enabled ?? null, key ?? null, allow ?? false]), installed: state.plugins.some((p) => p.id === id), result: plain(result), enablement: plain(state.enablement), checks });
            }
            const before = (await s.read()).enablement;
            await s.remove('a@m');
            cases.push({ op: 'dropEnablement', args: ['a@m'], before: plain(before), enablement: plain((await s.read()).enablement) });
            let err; try { await s.remove('nope@m'); } catch (e) { err = errorOf(e); }
            cases.push({ op: 'removeMissing', result: err });
        } finally { fs.rmSync(root, { recursive: true, force: true }); }
    }

    // Browse.
    {
        const root = tempRoot();
        try {
            const s = new service.PluginService(root, { tokenFor: async () => ({}) });
            const state = {
                version: 1,
                marketplaces: [
                    { name: 'm1', source: { kind: 'local', path: '/x' }, fetchedAt: 'x', catalog: [
                        { name: 'a', source: { kind: 'path', path: 'a' } },
                        { name: 'b', description: 'B', source: { kind: 'unsupported', type: 'npm' } },
                        { name: 'c', marketplace: 'old', id: 'old', source: { kind: 'github', owner: 'o', repo: 'r' }, supported: 'x' },
                    ] },
                    { name: 'm2', source: { kind: 'local', path: '/y' }, fetchedAt: 'x', catalog: [{ name: 'a', source: { kind: 'path', path: 'a' } }] },
                ],
                plugins: [{ id: 'a@m2' }], enablement: { global: {}, projects: {}, chats: {} }, settings: { autoUpdate: false },
            };
            await s.write(state);
            for (const m of [undefined, '', 'm1', 'm2', 'none']) {
                let result; try { result = { ok: await s.browse(m) }; } catch (e) { result = errorOf(e); }
                cases.push({ op: 'browse', state, args: [m ?? null], result: plain(result) });
            }
        } finally { fs.rmSync(root, { recursive: true, force: true }); }
    }

    // Manifests and marketplaces over folders.
    for (const [tree, fallbacks] of Object.entries({
        claude: [undefined], agentPlugins: [undefined], agentPluginsBadSchema: [undefined], copilotRoot: [undefined], copilotDotPlugin: [undefined], copilotGithub: [undefined],
        codex: [undefined], claudeBeatsRoot: [undefined], noManifest: [undefined, 'from-entry', ''], skillOnly: [undefined, 'named'], notPlugin: [undefined], badJson: [undefined],
        badName: [undefined, 'adv-sec', 'bad name', ''], blankName: [undefined, 'fb'], copilotHooksDir: [undefined], binOnly: [undefined], linked: [undefined], mcpInlineArray: [undefined],
    })) {
        for (const fb of fallbacks) {
            const root = tempRoot();
            try {
                const dir = path.join(root, 'my-plugin');
                fs.mkdirSync(dir);
                build(dir, trees[tree]);
                let result; try { result = { ok: await manifest.readPluginManifest(dir, fb) }; } catch (e) { result = errorOf(e); }
                cases.push({ op: 'readPluginManifest', tree, args: [fb ?? null], result: unsub(result, root) });
            } finally { fs.rmSync(root, { recursive: true, force: true }); }
        }
    }
    for (const tree of ['marketClaude', 'marketCopilot', 'marketRoot', 'marketCodex', 'marketBadName', 'marketSkipsBadJson', 'marketNone']) {
        const root = tempRoot();
        try {
            build(root, trees[tree]);
            let result; try { result = { ok: await manifest.readMarketplace(root) }; } catch (e) { result = errorOf(e); }
            cases.push({ op: 'readMarketplace', tree, result: unsub(result, root) });
        } finally { fs.rmSync(root, { recursive: true, force: true }); }
    }

    // Skill folders.
    {
        const root = tempRoot();
        try {
            build(root, { 'a/skills/x/SKILL.md': 'x', 'b/SKILL.md': 'x', 'c/README.md': 'x', 'd/skills/x/SKILL.md': 'x' });
            const input = [{ dir: path.join(root, 'a'), hasSkills: true }, { dir: path.join(root, 'b'), hasSkills: true }, { dir: path.join(root, 'c'), hasSkills: true }, { dir: path.join(root, 'd'), hasSkills: false }, { dir: path.join(root, 'none'), hasSkills: true }];
            // index.ts's skillDirectoriesForPlugins, inlined (index.ts pulls in the accounts service).
            const dirs = [];
            for (const plugin of input) {
                if (!plugin.hasSkills) continue;
                const skillsDir = path.join(plugin.dir, 'skills');
                if (await fs.promises.access(skillsDir).then(() => true).catch(() => false)) { dirs.push(skillsDir); continue; }
                if (await fs.promises.access(path.join(plugin.dir, 'SKILL.md')).then(() => true).catch(() => false)) dirs.push(plugin.dir);
            }
            cases.push({ op: 'skillDirectories', tree: { 'a/skills/x/SKILL.md': 'x', 'b/SKILL.md': 'x', 'c/README.md': 'x', 'd/skills/x/SKILL.md': 'x' }, args: unsub(input, root), result: unsub(dirs, root) });
        } finally { fs.rmSync(root, { recursive: true, force: true }); }
    }

    // Tarballs.
    for (const t of tarCases) {
        const root = tempRoot();
        try {
            const dest = path.join(root, 'out');
            let result; try { result = { ok: await tar.extractGitHubTarball(t.gz, dest, { subdir: t.subdir }) }; } catch (e) { result = errorOf(e); }
            cases.push({ op: 'extractGitHubTarball', name: t.name, gz: t.gz.toString('base64'), subdir: t.subdir ?? null, result: unsub(result, root), snapshot: snapshot(root) });
        } finally { fs.rmSync(root, { recursive: true, force: true }); }
    }

    // Preview outlines from a tree listing; JSON files read as `content:<path>`.
    const treeOf = (paths) => paths.map(([p, type, mode]) => ({ path: p, mode: mode ?? (type === 'tree' ? '040000' : '100644'), type }));
    const outlines = [
        { tree: treeOf([['plugin.json', 'blob'], ['.claude-plugin', 'tree'], ['.claude-plugin/plugin.json', 'blob'], ['skills', 'tree'], ['skills/a', 'tree'], ['skills/a/SKILL.md', 'blob'], ['skills/a/deep', 'tree'], ['skills/a/deep/x.md', 'blob'], ['.github/mcp.json', 'blob'], ['sub', 'commit']]) },
        { subdir: 'tools/p', tree: treeOf([['README.md', 'blob'], ['tools', 'tree'], ['tools/p', 'tree'], ['tools/p/.mcp.json', 'blob'], ['tools/p/commands/x.md', 'blob'], ['tools/pp/plugin.json', 'blob']]) },
        { tree: treeOf([['a', 'blob'], ['link', 'blob', '120000']]) },
        { subdir: 'none', tree: treeOf([['a', 'blob']]) },
        { tree: [] },
        { tree: treeOf([['a/../b', 'blob']]) },
    ];
    for (const o of outlines) {
        const root = tempRoot();
        try {
            const s = new service.PluginService(root, { tokenFor: async () => ({}) });
            s.github = { tree: async () => o.tree, file: async (_repo, _sha, p) => Buffer.from(`content:${p}`) };
            const dest = path.join(root, 'outline');
            const ok = await s.stageOutline({ host: 'github.com', owner: 'o', repo: 'r' }, 'a'.repeat(40), dest, o.subdir);
            cases.push({ op: 'stageOutline', tree: o.tree, subdir: o.subdir ?? null, result: ok, snapshot: snapshot(root) });
        } finally { fs.rmSync(root, { recursive: true, force: true }); }
    }

    fs.writeFileSync(path.join(__dirname, 'golden.json'), JSON.stringify({ trees, cases }, null, 2) + '\n');
    console.log(`wrote ${cases.length} cases`);
}

main().catch((e) => { console.error(e); process.exit(1); });
