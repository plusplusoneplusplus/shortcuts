// Generates golden.json from the TypeScript Dev Tunnels module this Rust port
// replaced (packages/devtunnel before the port, commit 29866ff):
//   git worktree add <tmp> 29866ff && npm run build -w packages/devtunnel there, then
//   node generate-golden.cjs golden.json <tmp>/packages/devtunnel/dist
// Rust's tests/devtunnel.rs replays every case against the native module, and
// packages/devtunnel/test/native-parity.test.ts replays it through the wrapper.
// Inputs are representative `devtunnel` CLI outputs (no real service is called).
const fs = require('fs');
const path = require('path');
const D = path.resolve(process.argv[3]);
const cli = require(`${D}/cli.js`);
const host = require(`${D}/host.js`);
const config = require(`${D}/config.js`);

const out = process.argv[2];
const golden = {};

// ---- CLI outputs ----------------------------------------------------------
const URL4000 = 'https://k0n84s8w-4000.usw2.devtunnels.ms';
const outputs = {
    tableOne: 'Found 1 tunnel port.\n\nPort Number  Protocol  Current Upload Rate (total)  Current Download Rate (total)\n4000         http      0 MB/s (0 MB)                0 MB/s (0 MB)\n',
    tableTwo: 'Found 2 tunnel ports.\r\n\r\nPort Number  Protocol\r\n----------   --------\r\n4000         http\r\n5173         http\r\n',
    tableMixed: 'Port Number  Protocol\n22  ssh\n443 https\n4000 HTTP\n8080 tcp\n99999 http\n0 http\n3000 auto\n 7000   Http, https\n| 8000 | http |\n',
    tableNone: 'Found 0 tunnel ports.\n',
    tableDuplicates: '4000 http\n4000 http\n4001 http\n',
    tableUnicode: '\u00a04000\u00a0http\u2028\n5000\u3000ＨＴＴＰ\n6000 kHttp\n',
    jsonPorts: JSON.stringify({ ports: [{ portNumber: 4000, protocol: 'http', portForwardingUris: [`${URL4000}/`] }, { portNumber: 22, protocol: 'ssh' }] }),
    jsonItems: JSON.stringify({ items: [{ port: '4000', protocols: ['https', 'http'] }, { number: 5000, protocol: 'HTTP' }] }),
    jsonArray: JSON.stringify([{ portNumber: 4000, protocol: 'http' }, { portNumber: 4000, protocol: 'http' }, { portNumber: 5000, protocol: 'tcp' }]),
    jsonOdd: JSON.stringify([
        { portNumber: null, port: 4000, protocol: 'http' }, { portNumber: ' 0x1F90 ', protocol: 'http' },
        { portNumber: [5001], protocol: ['http', null] }, { portNumber: true, protocol: 'http' },
        { portNumber: 4.5, protocol: 'http' }, { portNumber: -1, protocol: 'http' }, { portNumber: 1e3, protocol: '' },
        { portNumber: '12px', protocol: 'http' }, { portNumber: 70000, protocol: 'http' }, { portNumber: {}, protocol: 'http' },
        [4000], 'x', null, { portNumber: '', protocol: 'http' }, { portNumber: 6000, protocol: 7 }, { portNumber: 6001, protocols: 'http' },
    ]),
    jsonNoRows: JSON.stringify({ tunnel: { ports: 3 } }),
    jsonScalar: '4000',
    jsonWithStderr: `${JSON.stringify({ ports: [{ portNumber: 4000, protocol: 'http' }] })}\nwarning: something`,
    hostOutput: `Hosting port: 4000\nConnect via browser: https://k0n84s8w.usw2.devtunnels.ms:4000, ${URL4000}\nInspect network activity: https://k0n84s8w-4000-inspect.usw2.devtunnels.ms\n\nReady to accept connections for tunnel: box-coc.usw2\n`,
    hostOutputOtherPort: 'Connect via browser: https://abcd1234-5173.euw.devtunnels.ms.\nInspect: https://abcd1234-5173-inspect.euw.devtunnels.ms;',
    hostOutputOldShape: 'Connect via browser: https://abcd1234.euw.devtunnels.ms:4000).\n',
    hostOutputLabelOnly: 'url https://box-4000-coc.devtunnels.ms] and https://Other.Devtunnels.ms',
    show: 'Tunnel ID             : box-coc.usw2\nDescription           :\nAccess control        : {}\nHost connections      : 1\nClient connections    : 0\nTunnel Expiration     : 30 days\n',
    showZero: 'Host connections: 0\n',
    showJson: JSON.stringify({ tunnel: { tunnelId: 'box-coc', hostConnectionCount: 3 } }),
    showJsonPlain: '{"hostConnections" : 2}',
    showNone: 'Tunnel ID : box-coc\n',
    empty: '',
    notLoggedIn: 'Error: Not logged in. Run `devtunnel user login`.',
    notFound: 'Tunnel not found: box-coc.',
    unauthorizedAccess: 'Unauthorized tunnel access.',
    forbidden: 'Request failed: 403 Forbidden',
    http401: 'status 401',
    loginWord: 'Please login first',
    loginEmbedded: 'relogin needed',
    alreadyExists: 'Tunnel already exists: box-coc',
    conflict: 'Conflict with existing entity',
    created: 'Created tunnel: box-coc.usw2',
    portCreated: 'Created tunnel port: 4000 http',
};
golden.outputs = outputs;

golden.httpPorts = Object.entries(outputs).map(([name, text]) => ({ name, ports: cli.parseDevTunnelHttpPorts(text) }));
golden.hostConnections = Object.entries(outputs).map(([name, text]) => ({
    name, count: host.parseDevTunnelHostConnections(text) ?? null,
}));
golden.selectUrl = [];
for (const [name, text] of Object.entries(outputs)) {
    for (const port of [4000, 5173, 1234]) {
        golden.selectUrl.push({ name, port, url: host.selectDevTunnelUrl(text, port) ?? null });
    }
}

// ---- Messages -----------------------------------------------------------
golden.messages = ['cli-missing', 'unauthenticated', 'not-owned', 'multiple-http-ports', 'reconcile-failed', 'url-timeout', 'unexpected-exit', 'host-disconnected']
    .map((category) => ({ category, message: cli.defaultDevTunnelMessage(category) }));

// ---- Reconcile ------------------------------------------------------------
const r = (exitCode, stdout = '', stderr = '', spawnCode) => ({
    exitCode, stdout, stderr, ...(spawnCode !== undefined ? { spawnError: Object.assign(new Error('spawn'), { code: spawnCode }) } : {}),
});
const big = 'x'.repeat(2500) + '😀';
const scenarios = {
    fresh: [r(0, outputs.created), r(0, outputs.tableNone), r(0, outputs.portCreated)],
    reuse: [r(1, '', outputs.alreadyExists), r(0, outputs.tableOne)],
    stale: [r(1, '', outputs.conflict), r(0, '5000 http\n'), r(0), r(0)],
    staleDeleteFails: [r(0), r(0, '5000 http\n'), r(2, 'boom')],
    multiple: [r(0), r(0, outputs.tableTwo)],
    multipleJson: [r(0), r(0, outputs.jsonItems)],
    missing: [r(-1, '', '', 'ENOENT')],
    eacces: [r(-1, '', '', 'EACCES'), r(0, outputs.tableOne)],
    unauth: [r(1, outputs.notLoggedIn)],
    notOwned: [r(1, '', outputs.unauthorizedAccess)],
    createFails: [r(3, 'weird', 'failure')],
    listFails: [r(0), r(1, 'nope')],
    listUnauth: [r(0), r(1, '', outputs.forbidden)],
    bindExists: [r(0), r(0, ''), r(1, outputs.alreadyExists)],
    bindFails: [r(0), r(0, ''), r(1, big)],
    bindNotOwned: [r(0), r(0, ''), r(1, outputs.notFound)],
    detailUnicode: [r(9, `  ${'é'.repeat(1998)}😀tail  `)],
    successWithLoginWord: [r(0, outputs.loginWord)],
};
golden.reconcile = [];
for (const [name, responses] of Object.entries(scenarios)) {
    for (const port of [4000, 5000]) {
        const calls = [];
        let i = 0;
        const runner = async (cliPath, args) => {
            calls.push(args);
            return responses[i++] ?? r(0);
        };
        // eslint-disable-next-line no-await-in-loop
        golden.reconcile.push({ name, port, responses, calls, result: null, _promise: cli.configureDevTunnel({ tunnelId: 'box-coc', port, cliPath: '/x', runner }) });
    }
}
golden.singlePort = [r(0, outputs.tableOne), r(0, outputs.tableTwo), r(1, outputs.tableOne), r(-1, '', '', 'ENOENT'), r(0, outputs.jsonPorts), r(0, '')]
    .map((result) => ({ result, _promise: cli.readDevTunnelHttpPort({ tunnelId: 'box-coc', cliPath: '/x', runner: async () => result }) }));
golden.portListUrl = [];
for (const [name, text] of Object.entries(outputs)) {
    for (const port of [4000, 5173]) {
        golden.portListUrl.push({ name, port, _promise: host.readDevTunnelPublicUrl({ tunnelId: 'box-coc', port, cliPath: '/x', runner: async () => r(0, text) }) });
    }
}

// ---- Resolution -----------------------------------------------------------
golden.resolve = [
    { platform: 'linux', PATH: '/usr/bin:/opt/dt', home: '/home/u', exists: ['/opt/dt/devtunnel'] },
    { platform: 'linux', PATH: ' /usr/bin/ : :/opt//dt/./x/..', home: '/home/u', exists: ['/opt/dt/devtunnel'] },
    { platform: 'linux', PATH: 'rel/bin:../up', home: '/home/u/', exists: ['../up/devtunnel'] },
    { platform: 'linux', PATH: '', home: '/home/u', exists: ['/home/u/.coc/bin/devtunnel'] },
    { platform: 'linux', PATH: '/a:/b', home: '/home/u', exists: ['/home/u/.coc/bin/devtunnel', '/b/devtunnel'] },
    { platform: 'linux', PATH: '/a', home: '/home/u', exists: [] },
    { platform: 'win32', PATH: 'C:\\Windows;C:\\tools', home: 'C:\\Users\\me', exists: ['C:\\tools/devtunnel.exe'] },
    { platform: 'win32', PATH: 'C:\\Windows', home: 'C:\\Users\\me', exists: ['C:\\Users\\me/.coc/bin/devtunnel.exe'] },
    { platform: 'win32', PATH: '/x:/y', home: '/h', exists: ['/x:/y/devtunnel.exe'] },
].map((c) => ({
    ...c,
    resolved: cli.resolveDevTunnelCliPath({
        platform: c.platform, env: { PATH: c.PATH }, homeDir: c.home, fileExists: (p) => c.exists.includes(p),
    }) ?? null,
}));

// ---- URLs -----------------------------------------------------------------
const urls = [
    URL4000, `${URL4000}/`, `${URL4000}/path?q=1`, 'https://k0n84s8w.usw2.devtunnels.ms:4000', ' https://K0N84S8W-4000.USW2.devtunnels.ms ',
    'https://k0n84s8w-4000-inspect.usw2.devtunnels.ms', 'https://k0n84s8w-inspect.usw2.devtunnels.ms:4000', 'https://k0n84s8w.devtunnels.ms:4000',
    'http://k0n84s8w-4000.usw2.devtunnels.ms', 'https://a.b.usw2.devtunnels.ms:4000', 'https://k0n84s8w-99999.usw2.devtunnels.ms',
    'https://k0n84s8w-0.usw2.devtunnels.ms', 'https://k0n84s8w.usw2.devtunnels.ms', 'https://k0n84s8w.usw2.devtunnels.ms:443',
    'https://-bad-4000.usw2.devtunnels.ms', 'https://k0n84s8w-4000.usw_2.devtunnels.ms', 'https://k0n84s8w-4000.usw2.devtunnels.ms.evil.com',
    'https://example.com:4000', 'not a url', '', 'https://ab-12-4000.euw.devtunnels.ms', 'https://box-4000-coc.devtunnels.ms',
    'https://[::1]:4000', 'https://xn--bcher-kva.usw2.devtunnels.ms:4000', 'https://bücher-4000.usw2.devtunnels.ms',
];
golden.publicUrls = urls.map((url) => ({
    url,
    parts: host.parseDevTunnelPublicUrl(url) ?? null,
    canonical: host.canonicalDevTunnelPublicUrl(url) ?? null,
    matches4000: host.devTunnelUrlMatchesPort(url, 4000),
    matches443: host.devTunnelUrlMatchesPort(url, 443),
    derived: [undefined, 4000, 5173, 0, 70000, 4.5].map((port) => host.deriveDevTunnelPublicUrl({ knownUrl: url, port }) ?? null),
}));

// ---- Timing ---------------------------------------------------------------
const raws = [undefined, '', '5', ' 12 ', '0', '-3', 'abc', '1.5', '007', '1e3', '\u00a09\u00a0', '99999999999999999999999'];
golden.durations = raws.map((raw) => ({
    raw: raw ?? null,
    cli: cli.resolveCliTimeoutMs(raw === undefined ? {} : { COC_DEVTUNNEL_CLI_TIMEOUT_SEC: raw }),
    url: host.resolveUrlTimeoutMs(raw === undefined ? {} : { COC_DEVTUNNEL_URL_TIMEOUT: raw }),
    restart: host.resolveRestartIntervalMs(raw === undefined ? {} : { COC_DEVTUNNEL_RESTART_INTERVAL_HOURS: raw }),
    liveness: host.resolveLivenessIntervalMs(raw === undefined ? {} : { COC_DEVTUNNEL_LIVENESS_INTERVAL_SEC: raw }),
}));
golden.backoff = [];
for (const index of [0, 1, 2, 3, 5, 6, 7, 30, 31, 1000, -1, 2.7]) {
    for (const random of [0, 0.25, 0.5, 0.75, 0.999999, 1, -5, 7]) {
        golden.backoff.push({ index, random, ms: host.computeBackoffMs(index, random) });
    }
}
golden.backoffSpecial = [[NaN, 0.5], [Infinity, 0.5], [3, NaN], [3, Infinity]]
    .map(([index, random]) => ({ index: String(index), random: String(random), ms: host.computeBackoffMs(index, random) }));

// ---- Config ---------------------------------------------------------------
golden.tunnelIds = [];
for (const name of ['MyBox', 'my-box.corp.example.com', 'DESKTOP_ABC 12', '--Weird--', '', '...', 'Ünïcødé', ' spaced ', 'a.b']) {
    for (const suffix of [undefined, '', 'coc', 'coccontainer', 'Odd Suffix!', '---']) {
        golden.tunnelIds.push({ name, suffix: suffix ?? null, id: config.defaultTunnelId(name, suffix) });
    }
}
const texts = [
    '{"tunnelId":"box-coc","enabled":true,"version":1}',
    '{"tunnelId":"  box-coc  ","enabled":false,"version":1.0,"publicUrl":"https://k0n84s8w.usw2.devtunnels.ms:4000"}',
    '{"tunnelId":"box-coc","enabled":true,"version":2,"publicUrl":"https://example.com","cluster":"usw2"}',
    '{"tunnelId":"box-coc","enabled":true,"version":1,"publicUrl":5}',
    '{"tunnelId":"\\u00e9\\"q\\u2028\\u0001","enabled":true,"version":1e21}',
    '{"tunnelId":"","enabled":true,"version":1}',
    '{"tunnelId":"   ","enabled":true,"version":1}',
    '{"tunnelId":5,"enabled":true,"version":1}',
    '{"enabled":true,"version":1}',
    '{"tunnelId":"x","enabled":"true","version":1}',
    '{"tunnelId":"x","enabled":true,"version":0}',
    '{"tunnelId":"x","enabled":true,"version":1.5}',
    '{"tunnelId":"x","enabled":true,"version":"1"}',
    '{"tunnelId":"x","enabled":true}',
    '{"tunnelId":"a","tunnelId":"b","enabled":true,"version":1}',
    '[]', '[1]', 'null', '5', '"str"', 'true', '{', '', '  {"tunnelId":"x","enabled":false,"version":3}\n\n',
];
golden.configs = texts.map((text) => {
    let parsed = null;
    let error = null;
    try {
        parsed = config.readDevTunnelConfig('/data', { readText: () => text });
    } catch (err) {
        error = err.message;
    }
    let written = null;
    let writeError = null;
    if (parsed) {
        config.writeDevTunnelConfig('/data', parsed, { ensureDir: () => {}, writeText: (p, data) => { written = data; }, rename: () => {} });
    } else {
        try {
            config.writeDevTunnelConfig('/data', JSON.parse(text), { ensureDir: () => {}, writeText: () => {}, rename: () => {} });
        } catch (err) {
            writeError = err.message;
        }
    }
    return { text, parsed, error, written, writeError };
});

(async () => {
    for (const list of [golden.reconcile, golden.singlePort, golden.portListUrl]) {
        for (const entry of list) {
            const value = await entry._promise;
            delete entry._promise;
            if (list === golden.reconcile) {
                entry.result = value;
            } else if (list === golden.singlePort) {
                entry.port = value ?? null;
            } else {
                entry.url = value ?? null;
            }
        }
    }
    // Spawn errors are recorded as their `code` alone.
    const plain = JSON.parse(JSON.stringify(golden, (key, value) =>
        key === 'spawnError' ? { code: value.code } : value));
    fs.writeFileSync(out, `${JSON.stringify(plain, null, 1)}\n`);
})();
