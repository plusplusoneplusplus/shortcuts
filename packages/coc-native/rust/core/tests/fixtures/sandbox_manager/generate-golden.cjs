#!/usr/bin/env node
// Records what the pre-port TypeScript sandbox manager (packages/coc-sandboxes,
// before it moved to coc-native) answered for the cases in this file, as
// golden.json. Run with that package's build:
//   node generate-golden.cjs <path to packages/coc-sandboxes/dist>
// Private methods are called on a manager with stub ports (TypeScript
// `private` is compile-time only). Paths are POSIX and fake, so the golden is
// replayed on Unix only.
// `networkEnv` was edited by hand since: Git now gets no other sign-in.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const dist = process.argv[2];
if (!dist) throw new Error('usage: generate-golden.cjs <coc-sandboxes dist dir>');
const lib = require(path.resolve(dist, 'index.js'));
const manager = require(path.resolve(dist, 'manager.js'));

process.env.HOME = '/home/golden';
const DATA = '/data/coc';
const NOW = '2026-12-01T00:00:00.000Z';

function makeManager(over = {}) {
    const records = new Map((over.records ?? []).map(r => [r.id, r]));
    return new manager.SandboxManager({
        dataDir: DATA,
        records: { get: id => records.get(id), put: r => records.set(r.id, r), list: () => [...records.values()] },
        activity: { isBusy: async () => false, lastActivity: async r => over.activity?.[r.id] ?? 0, isResolved: over.resolved ? async r => over.resolved.includes(r.id) : undefined },
        maxSandboxes: () => over.maxSandboxes ?? 3,
        maxPerRepo: over.maxPerRepo === undefined ? undefined : () => over.maxPerRepo,
        repoLimits: () => over.repoLimits,
        minFreeBytes: () => over.minFreeBytes ?? 0,
        freeBytes: async () => over.freeBytes,
        machine: () => ({ cpus: over.cpus ?? 8, loadAvg1m: 1, totalMemBytes: 100 }),
        maxBusy: over.maxBusy === undefined ? undefined : () => over.maxBusy,
        minAvailableMemBytes: over.minAvail === undefined ? undefined : () => over.minAvail,
        location: () => over.location ?? '/nonexistent/sandboxes',
        now: () => over.now ?? NOW,
        parkDays: over.parkDays,
        credentials: over.credentials,
        git: over.git ?? (async () => ''),
        runSetup: over.runSetup,
        setupEnv: async () => undefined,
    });
}

const URLS = [
    'https://github.com/Acme/App.git', 'https://github.com/acme/app', 'git@github.com:acme/app.git',
    'https://git.example.test/acme/lib.git', 'ssh://git@host.test:2222/team/tool.git',
    'https://dev.azure.com/org/proj/_git/repo', 'https://dev.azure.com/org/proj/_git/repo/_optimized',
];

async function main() {
    const out = {};

    out.location = [undefined, '', '  ', '~', '~/x', '~\\y', '~user', 'rel/dir', '../up', '/abs/path/', '/abs//double/./x', ' /trim/me '].map(location =>
        ({ location: location ?? null, resolved: lib.resolveSandboxLocation(DATA, location) }));

    out.clonePath = [...URLS, 'not a url', 'file:///tmp/x', ''].map(url => {
        try { return { url, path: lib.clonePath('/loc', url) }; } catch (e) { return { url, error: e.message }; }
    });

    const limitTexts = [
        '', 'github.com/acme/app = 2', 'https://github.com/ACME/App.git=4\n# c\ngit@github.com:acme/app.git = 9',
        'bad\n=3\nhost.test/a/b=x\nhost.test/a/b = 1 # note\nssh://git@host.test:2222/team/tool.git=7',
        'dev.azure.com/org/proj/_git/repo = 3\nnot a url at all = 5\nlocalhost/x/y = 2\nfile:///tmp/x = 1',
    ];
    out.repoLimits = limitTexts.map(text => ({ text, limits: [...lib.parseRepoLimits(text).entries()] }));

    const lsTrees = [
        '', '100644 blob abc    123\tREADME.md\n100755 blob def 7\tbin/run\n160000 commit 0123 -\tvendor/sub\n',
        '100644 blob a 1\tx\n\n100644 blob b 2\ty z\n040000 tree c -\td\n', 'garbage line\n1 2 3 4\n', '100644 blob a 1e3\tx\n100644 blob a 0x10\ty\n100644 blob a  12\tz\n',
    ];
    out.checkoutBytes = [];
    for (const text of lsTrees) {
        const m = makeManager({ git: async () => text });
        out.checkoutBytes.push({ text, bytes: await m.checkoutSize('/c', 'sha') });
    }

    out.reserve = [];
    const GB = 1024 ** 3;
    for (const [free, held, bytes, reserve] of [
        [undefined, 0, 10, 5], [100, 0, 10, 5], [100, 0, 96, 5], [10 * GB, 0, 2 * GB, 9 * GB], [GB / 8, 0, GB / 8 + 1, 0],
        [0.125 * GB, 0, 0.375 * GB, 0.625 * GB], [5 * GB, 6 * GB, 1, 0], [123456789012, 1000, 99999999999, 25000000000], [0, 0, 0, 0], [1.05 * GB, 0, 1.15 * GB, 1.25 * GB],
    ]) {
        const m = makeManager({ freeBytes: free, minFreeBytes: reserve });
        m.reservedBytes = held;
        try { await m.reserveSpace('/loc', bytes); out.reserve.push({ free: free ?? null, held, bytes, reserve, ok: true, heldAfter: m.reservedBytes }); }
        catch (e) { out.reserve.push({ free: free ?? null, held, bytes, reserve, error: e.message }); }
    }

    const rec = (id, status, urls, extra = {}) => ({ id, title: id, status, workspaceId: `sandbox-${id}`, rootPath: `/nonexistent/sandboxes/${id}`, branch: `coc/${id}`, repos: urls.map((url, i) => ({ url, name: `r${i}`, path: `/x/${i}`, readOnly: false })), createdAt: NOW, updatedAt: NOW, ...extra });
    const fleets = [
        [],
        [rec('a', 'ready', [URLS[0]]), rec('b', 'preparing', [URLS[1]]), rec('c', 'parked', [URLS[0]])],
        [rec('a', 'ready', [URLS[0], URLS[3]]), rec('b', 'failed', [URLS[3], 'bad url']), rec('d', 'removed', [URLS[3]])],
        [rec('a', 'ready', [URLS[5]]), rec('b', 'ready', [URLS[6]]), rec('c', 'ready', [URLS[4]])],
    ];
    out.fleets = fleets;
    out.admission = [];
    for (const [fi, records] of fleets.entries()) {
        for (const opts of [{}, { maxSandboxes: 1 }, { maxPerRepo: 1 }, { repoLimits: 'github.com/acme/app = 1' }, { repoLimits: 'git.example.test/acme/lib=0\ngithub.com/acme/app=2.5' }, { maxSandboxes: 2.5 }]) {
            for (const requested of [[URLS[0]], [URLS[3], URLS[1]], [URLS[6]], [URLS[4], URLS[4]]]) {
                const m = makeManager({ records, ...opts });
                const parsed = requested.map(u => lib.parseSandboxRepoUrl(u).value);
                try { m.assertCapacity(parsed); out.admission.push({ fleet: fi, opts, requested, ok: true }); }
                catch (e) { out.admission.push({ fleet: fi, opts, requested, status: e.status, error: e.message }); }
            }
        }
    }

    out.status = [];
    for (const [fi, records] of fleets.entries()) {
        for (const opts of [{ enabled: true }, { enabled: false }, { enabled: true, freeBytes: 10, minFreeBytes: 20 }, { enabled: true, maxSandboxes: 1, repoLimits: 'github.com/acme/app=4', maxPerRepo: 2 }, { enabled: true, freeBytes: 20, minFreeBytes: -5, maxBusy: 3, minAvail: -1, cpus: 1 }, { enabled: true, maxBusy: 2.7, minAvail: 77, cpus: 7 }]) {
            const m = makeManager({ records, ...opts });
            out.status.push({ fleet: fi, opts, status: await m.status(opts.enabled) });
        }
    }

    out.networkEnv = [];
    for (const url of [URLS[0], 'http://plain.test/a/b', URLS[2], URLS[4], 'HTTPS://GitHub.com/a/b']) {
        for (const header of [undefined, '', 'AUTHORIZATION: bearer x']) {
            const m = makeManager({ credentials: { headerFor: async () => header, check: async host => ({ host, ok: true }) } });
            const parsed = lib.parseSandboxRepoUrl(url);
            out.networkEnv.push({ url, header: header ?? null, env: parsed.ok ? (await m.networkEnv(parsed.value)) ?? null : 'unparsed' });
        }
    }

    // Sweep decisions: which sandboxes are released and how.
    out.sweep = [];
    const DAY = 86400000;
    const ago = days => new Date(Date.parse(NOW) - days * DAY).toISOString();
    const sweepRecords = [
        rec('p1', 'parked', [URLS[0]], { parkedAt: ago(31) }), rec('p2', 'parked', [URLS[0]], { parkedAt: ago(29) }),
        rec('p3', 'parked', [URLS[0]], { updatedAt: ago(40) }), rec('p4', 'parked', [URLS[0]], { parkedAt: 'garbage' }),
        rec('r1', 'ready', [URLS[0]], { updatedAt: ago(10) }), rec('r2', 'ready', [URLS[0]], { updatedAt: ago(1) }),
        rec('r3', 'failed', [URLS[0]], { updatedAt: ago(10) }), rec('r4', 'ready', [URLS[0]], { updatedAt: 'bad' }),
        rec('r5', 'preparing', [URLS[0]], { updatedAt: ago(100) }), rec('r6', 'ready', [URLS[0]], { updatedAt: ago(1) }),
        rec('r7', 'ready', [URLS[0]], { updatedAt: ago(1) }), rec('x', 'removed', [URLS[0]], { updatedAt: ago(100) }),
    ];
    out.sweepRecords = sweepRecords;
    out.sweepActivity = { r6: Date.parse(ago(5)), r7: 'Infinity' };
    out.sweepResolved = ['r2'];
    for (const idleDays of [0, 3, 7, -1]) {
        for (const parkDays of [undefined, 10, 0]) {
            const m = makeManager({ records: sweepRecords, parkDays, activity: { r6: Date.parse(ago(5)), r7: Infinity }, resolved: ['r2'] });
            const calls = [];
            m.release = async (id, options) => { calls.push({ id, options }); };
            m.collectCache = async () => undefined;
            m.collectTrash = async () => undefined;
            const released = await m.sweepIdle(idleDays);
            out.sweep.push({ idleDays, parkDays: parkDays ?? null, released, calls });
        }
    }

    // Setup outcomes: copy errors, warm spares, run results.
    out.setup = [];
    const spareCases = [
        undefined,
        { setup: { command: 'npm ci', ok: true, output: ' warm out \n' }, baseSha: 'b1', environmentId: 'env' },
        { setup: { command: 'npm ci', ok: true }, baseSha: 'b1' },
        { setup: { command: 'npm ci', ok: false, output: 'x' }, baseSha: 'b1', environmentId: 'env' },
        { setup: { command: 'other', ok: true, output: 'o' }, baseSha: 'b1', environmentId: 'env' },
        { setup: { command: 'npm ci', ok: true, output: 'o' }, baseSha: 'b2', environmentId: 'env' },
    ];
    out.spareCases = spareCases;
    const longOut = 'x'.repeat(3990) + '\n  tail\u00e9 \u2028';
    for (const command of [undefined, 'npm ci']) {
        for (const copyFails of [false, true]) {
            for (const [si, spare] of spareCases.entries()) {
                for (const run of [{ ok: true, output: '  done\n' }, { ok: false, output: '' }, { ok: true, output: longOut }, 'throw']) {
                    const m = makeManager({ runSetup: async () => { if (run === 'throw') throw new Error('spawn failed'); return run; } });
                    m.copyIgnored = async () => { if (copyFails) throw new Error('EACCES: denied'); return ['a']; };
                    const repo = { url: URLS[0], name: 'app', path: '/nonexistent/app', readOnly: false, baseSha: 'b1' };
                    const planned = { parsed: lib.parseSandboxRepoUrl(URLS[0]).value, name: 'app', readOnly: false, ...(command ? { setupCommand: command } : {}), copy: { from: '/src', patterns: ['x'] } };
                    const sandbox = { id: 's', rootPath: '/nonexistent/s', environmentId: si === 1 || si >= 3 ? 'env' : undefined };
                    const steps = [];
                    const result = await m.setUp(repo, planned, sandbox, steps, spare);
                    out.setup.push({ command: command ?? null, copyFails, spare: si, run, setup: result.setup ?? null, copied: result.copied ?? null, steps: steps.map(s => [s.step, !!s.failed]) });
                }
            }
        }
    }

    // Ignored-file copies: which listed entries are copied, in order.
    out.copy = [];
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-golden-'));
    try {
        const listings = [
            ['node_modules/', '.env', 'dist/', 'a/.git/x', '.git/', 'sub/node_modules/', 'build//', '', 'notes.txt', 'deep/a/b.log'],
            Array.from({ length: 205 }, (_, i) => `f${i}.log`),
            ['exists.env', 'new.env', 'nested/.env.local'],
        ];
        const patternSets = [['node_modules', '.env*'], ['**/*.log', 'dist'], ['*'], ['../x', '/abs'], ['.env*', 'nested/**']];
        for (const [li, listing] of listings.entries()) {
            for (const patterns of patternSets) {
                const from = fs.mkdtempSync(path.join(tmp, 'from-'));
                const target = fs.mkdtempSync(path.join(tmp, 'to-'));
                for (const entry of listing) {
                    const rel = entry.replace(/\/+$/, '');
                    if (!rel) continue;
                    const p = path.join(from, rel);
                    if (entry.endsWith('/')) { fs.mkdirSync(p, { recursive: true }); fs.writeFileSync(path.join(p, 'f'), 'x'); }
                    else { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, 'x'); }
                }
                fs.writeFileSync(path.join(target, 'exists.env'), 'keep');
                const m = makeManager({ git: async () => listing.join('\0') + '\0' });
                const copied = await m.copyIgnored({ from, patterns }, target);
                out.copy.push({ listing: li, patterns, copied });
            }
        }
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }

    out.title = [];
    for (const title of [undefined, '', '   ', '  Fix login  ', 'x'.repeat(130), 42, 'é'.repeat(121)]) {
        for (const environmentId of [undefined, '', '  env-1  ', 7]) {
            const m = makeManager({ location: '/nonexistent/sandboxes' });
            m.prepare = async () => undefined;
            const created = await m.acquire({ repos: [{ url: URLS[0] }], available: [{ url: URLS[3], name: 'lib-x', setupCommand: 'make' }], title, environmentId });
            out.title.push({ title: title ?? null, environmentId: environmentId ?? null, recordTitle: created.title, recordEnv: created.environmentId ?? null, available: created.available ?? null, repoNames: created.repos.map(r => [r.name, path.relative(created.rootPath, r.path)]) });
        }
    }

    fs.writeFileSync(path.join(__dirname, 'golden.json'), JSON.stringify(out, null, 1) + '\n');
}

main().catch(e => { console.error(e); process.exit(1); });
