// Generates golden.json from the TypeScript MCP OAuth stores this module
// replaced (packages/coc-mcp-oauth before the Rust port, commit be2dc36):
//   git worktree add <tmp> be2dc36 && build packages/coc-mcp-oauth there, then
//   node generate-golden.cjs golden.json <tmp>/packages/coc-mcp-oauth/dist
// Rust's tests/mcp_oauth.rs replays every case against the native stores.
const fs = require('fs');
const os = require('os');
const path = require('path');
const D = path.resolve(process.argv[3]);
const { createClaudeMcpOAuthStore } = require(`${D}/claude/store.js`);
const { createCodexMcpOAuthStore } = require(`${D}/codex/store.js`);
const { mcpServerStoreKey } = require(`${D}/shared.js`);
const { decodeKeychainValue } = require(`${D}/os-secret.js`);
const tc = require(`${D}/copilot/token-cache.js`);

const out = process.argv[2];
const NOW = 1_797_000_000_000;
const URL = 'http://127.0.0.1:8765/mcp';
const OTHER = 'https://other.example/mcp';
const KEY = 'fixture|c52143f84584caf9';

const golden = {};

golden.storeKeys = [
    ['fixture', 'http', URL, {}],
    ['fixture', 'sse', URL, { 'X-A': '1' }],
    ['café', 'http', 'https://例え.jp/mcp?q="x"\\', { b: '2', a: '1', 10: 'ten', 2: 'two', ctl: '\u0001\u001f\t\n ', emoji: '😀' }],
    ['', '', '', { '': '' }],
].map(([name, type, url, headers]) => ({
    name, type, url, headers: Object.entries(headers),
    key: mcpServerStoreKey(name, { type, url, headers }),
}));

golden.decode = ['{"mcpOAuth":{}}', Buffer.from('{"a":"é"}').toString('hex'), 'abcd', 'ABCDEF', '7b', '7B7D', '', '7g'].map(value => ({
    value, decoded: decodeKeychainValue(value),
}));

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-gen-')); }

// ---- Claude -----------------------------------------------------------------
const ENTRY = {
    serverName: 'fixture', serverUrl: URL, accessToken: 'fixture-access',
    discoveryState: { authorizationServerUrl: 'http://127.0.0.1:8765', oauthMetadataFound: true, authServerMetadataUrl: null },
    clientId: 'fixture-client', issuer: 'http://127.0.0.1:8765', redirectUri: 'http://localhost:54615/callback',
    refreshToken: 'fixture-refresh', expiresAt: NOW + 3_600_000, scope: 'mcp.read',
};
const claudeFiles = {
    basic: JSON.stringify({ claudeAiOauth: { accessToken: 'login' }, mcpOAuth: { [KEY]: ENTRY } }),
    // Hand-written text: duplicate keys, integer-like keys, odd numbers and escapes.
    tricky: `{"claudeAiOauth":{"accessToken":"login","expiresAt":1.8e12},"10":"ten","mcpOAuth":{"zeta|1":{"serverName":"zeta","serverUrl":"${OTHER}","accessToken":"z","expiresAt":"${NOW + 9e6}"},"${KEY}":${JSON.stringify(ENTRY)},"7":{"serverName":"seven","serverUrl":"${URL}","accessToken":"seven-access","expiresAt":null},"late|2":{"serverName":"late","serverUrl":"${URL}","accessToken":"late-access","refreshToken":"","expiresAt":${NOW + 7_200_000}},"stub|3":{"serverName":"stub","serverUrl":"${URL}","accessToken":""},"str|4":{"serverName":"str","serverUrl":"${URL}","accessToken":"str-access","expiresAt":"${NOW + 30_000}"},"noexp|5":{"serverName":"noexp","serverUrl":"${URL}","accessToken":"noexp-access"}},"num":1.50,"big":1e21,"small":0.0000001,"neg0":-0,"int":100000000000000000000,"uni":"caf\\u00e9 \\u2028 \\ud83d\\ude00 \\u0001\\"","dup":1,"dup":2,"1":"one"}`,
    stubOnly: JSON.stringify({ mcpOAuth: { [KEY]: { serverName: 'fixture', serverUrl: URL, accessToken: '' } } }),
    notObject: JSON.stringify([1, 2]),
    badJson: '{"mcpOAuth":',
    mcpNotObject: JSON.stringify({ mcpOAuth: [ENTRY] }),
    expiredNumber: JSON.stringify({ mcpOAuth: { [KEY]: { ...ENTRY, expiresAt: NOW + 30_000 } } }),
};
const keychains = {
    none: undefined,
    empty: '',
    emptyBlob: JSON.stringify({ mcpOAuth: {} }),
    hit: JSON.stringify({ mcpOAuth: { [KEY]: { ...ENTRY, accessToken: 'from-keychain' } } }),
    stub: JSON.stringify({ mcpOAuth: { [KEY]: { serverName: 'fixture', serverUrl: URL, accessToken: '' } } }),
    truthyNonObject: JSON.stringify({ mcpOAuth: { [KEY]: 'x' } }),
    invalid: '{not json',
    nullBlob: 'null',
};
const queries = [
    { serverUrl: URL },
    { serverUrl: URL, transport: 'http', name: 'fixture' },
    { serverUrl: URL, transport: 'sse', name: 'fixture' },
    { serverUrl: URL, name: 'fixture', headers: { 'X-A': '1' } },
    { serverUrl: URL, name: 'other' },
    { serverUrl: URL, name: 'seven' },
    { serverUrl: URL, name: 'late' },
    { serverUrl: URL, name: 'stub' },
    { serverUrl: URL, name: 'str' },
    { serverUrl: URL, name: 'noexp' },
    { serverUrl: OTHER },
    { serverUrl: OTHER, name: 'zeta' },
    { serverUrl: URL, transport: 'stdio' },
    { serverUrl: URL, transport: '' },
    { transport: 'http' },
    { serverUrl: '' },
];
golden.claude = [];
for (const [fileName, text] of Object.entries(claudeFiles)) {
    for (const [keychainName, raw] of Object.entries(keychains)) {
        if (keychainName !== 'none' && fileName !== 'basic' && fileName !== 'tricky') continue;
        const platform = keychainName === 'none' ? 'linux' : 'darwin';
        const home = tmp();
        fs.mkdirSync(path.join(home, '.claude'));
        fs.writeFileSync(path.join(home, '.claude', '.credentials.json'), text);
        const reads = [];
        const store = createClaudeMcpOAuthStore({
            homeDir: home, platform, env: { USER: 'u' }, now: () => NOW,
            readSecret: (service, account) => { reads.push([service, account]); return raw; },
        });
        const results = queries.map(q => {
            const server = q.name !== undefined || q.headers ? { name: q.name, headers: q.headers } : undefined;
            return {
                query: { ...q, headers: q.headers ? Object.entries(q.headers) : undefined },
                info: store.getAuthInfo(q.serverUrl, q.transport, server),
                accessToken: q.serverUrl === undefined ? undefined : store.getAccessToken(q.serverUrl, server),
            };
        });
        golden.claude.push({ file: fileName, keychain: keychainName, platform, reads: reads.length > 0, results });
        fs.rmSync(home, { recursive: true, force: true });
    }
}
golden.claudeFiles = claudeFiles;
golden.claudeKeychains = keychains;

golden.claudeServices = ['/tmp/custom', '/tmp/café', '/tmp/café'].map(dir => {
    let seen;
    createClaudeMcpOAuthStore({ platform: 'darwin', env: { CLAUDE_CONFIG_DIR: dir, USER: 'a b' }, readSecret: (s, a) => { seen = [s, a]; } })
        .getAuthInfo(URL);
    return { configDir: dir, service: seen[0], account: seen[1] };
});
golden.claudeAccounts = [['someone', 'someone'], ['a.b_c-d', 'a.b_c-d'], ['a b', 'claude-code-user'], ['', 'claude-code-user'], ['ü', 'claude-code-user']]
    .map(([user]) => {
        let seen;
        createClaudeMcpOAuthStore({ platform: 'darwin', env: { USER: user || 'x y' }, readSecret: (s, a) => { seen = a; } }).getAuthInfo(URL);
        return { user: user || 'x y', account: seen };
    });

golden.claudeClear = [];
for (const [fileName, text] of Object.entries(claudeFiles)) {
    for (const call of [{ serverUrl: URL }, { serverUrl: URL, name: 'late' }, { serverUrl: OTHER }, { serverUrl: 'https://none' }]) {
        const home = tmp();
        const file = path.join(home, '.claude', '.credentials.json');
        fs.mkdirSync(path.dirname(file));
        fs.writeFileSync(file, text);
        const store = createClaudeMcpOAuthStore({ homeDir: home, platform: 'linux', env: {}, now: () => NOW });
        const removed = store.clear(call.serverUrl, call.name ? { name: call.name } : undefined);
        golden.claudeClear.push({ file: fileName, call, removed, after: fs.readFileSync(file, 'utf8') });
        fs.rmSync(home, { recursive: true, force: true });
    }
}

// ---- Codex -------------------------------------------------------------------
const FILE_ENTRY = {
    server_name: 'fixture', server_url: URL, issuer: 'http://127.0.0.1:8765', client_id: 'fixture-client',
    access_token: 'fixture-access', expires_at: NOW + 3_600_000, refresh_token: 'fixture-refresh', scopes: ['mcp.read'],
};
const codexFiles = {
    basic: JSON.stringify({ [KEY]: FILE_ENTRY }),
    tricky: `{"zeta|1":{"server_name":"zeta","server_url":"${OTHER}","access_token":"z"},"${KEY}":${JSON.stringify(FILE_ENTRY)},"3":{"server_name":"three","server_url":"${URL}","access_token":"three","expires_at":${NOW + 9_000_000}},"old|2":{"server_name":"old","server_url":"${URL}","access_token":"old","expires_at":${NOW - 1}},"x":1.0,"x":[1e21,-0,0.1]}`,
    missing: undefined,
    badJson: '[',
};
const keyrings = {
    none: undefined,
    hit: JSON.stringify({ server_name: 'fixture', url: URL, client_id: 'c', token_response: { access_token: 'from-keyring', token_type: 'bearer', refresh_token: 'r' }, expires_at: NOW + 3_600_000 }),
    otherUrl: JSON.stringify({ url: OTHER, token_response: { access_token: 'k' } }),
    nullUrl: JSON.stringify({ url: null, token_response: { access_token: 'k' } }),
    noUrl: JSON.stringify({ token_response: { access_token: 'k' }, expires_at: null }),
    nullTokens: JSON.stringify({ url: URL, token_response: null }),
    number: '5',
    nullValue: 'null',
    array: '[]',
    invalid: '{',
    empty: '',
};
const codexQueries = [
    { serverUrl: URL },
    { serverUrl: URL, name: 'fixture' },
    { serverUrl: URL, transport: 'sse', name: 'fixture' },
    { serverUrl: URL, name: 'three' },
    { serverUrl: URL, name: 'old' },
    { serverUrl: OTHER },
    { serverUrl: URL, transport: 'stdio', name: 'fixture' },
    { transport: 'http' },
];
golden.codex = [];
for (const [fileName, text] of Object.entries(codexFiles)) {
    for (const [keyringName, raw] of Object.entries(keyrings)) {
        if (keyringName !== 'none' && fileName !== 'basic' && fileName !== 'tricky') continue;
        for (const platform of keyringName === 'none' ? ['win32'] : ['linux']) {
            const home = tmp();
            if (text !== undefined) {
                fs.mkdirSync(path.join(home, '.codex'));
                fs.writeFileSync(path.join(home, '.codex', '.credentials.json'), text);
            }
            const reads = [];
            const store = createCodexMcpOAuthStore({
                homeDir: home, platform, env: {}, now: () => NOW,
                readSecret: (service, account) => { reads.push([service, account]); return raw; },
            });
            const results = codexQueries.map(q => {
                const server = q.name ? { name: q.name } : undefined;
                return {
                    query: q,
                    info: store.getAuthInfo(q.serverUrl, q.transport, server),
                    accessToken: q.serverUrl === undefined ? undefined : store.getAccessToken(q.serverUrl, server),
                };
            });
            golden.codex.push({ file: fileName, keyring: keyringName, platform, reads, results });
            fs.rmSync(home, { recursive: true, force: true });
        }
    }
}
golden.codexFiles = codexFiles;
golden.codexKeyrings = keyrings;
golden.codexClear = [];
for (const [fileName, text] of Object.entries(codexFiles)) {
    if (text === undefined) continue;
    for (const call of [{ serverUrl: URL }, { serverUrl: URL, name: 'three' }, { serverUrl: 'https://none' }]) {
        const home = tmp();
        const file = path.join(home, '.codex', '.credentials.json');
        fs.mkdirSync(path.dirname(file));
        fs.writeFileSync(file, text);
        const store = createCodexMcpOAuthStore({ homeDir: home, platform: 'win32', env: {}, now: () => NOW });
        const removed = store.clear(call.serverUrl, call.name ? { name: call.name } : undefined);
        golden.codexClear.push({ file: fileName, call, removed, after: fs.readFileSync(file, 'utf8') });
        fs.rmSync(home, { recursive: true, force: true });
    }
}

// ---- Copilot -----------------------------------------------------------------
// expiresAt values are far from any plausible test clock so results are stable.
const FAR = 4_000_000_000;
const copilotFiles = {
    'a.json': JSON.stringify({ serverUrl: URL, clientId: 'c' }),
    'a.tokens.json': JSON.stringify({ accessToken: 'a-access', expiresAt: FAR, refreshToken: 'r' }),
    'b.json': JSON.stringify({ serverUrl: URL }),
    'b.tokens.json': JSON.stringify({ accessToken: 'b-access', expiresAt: 1 }),
    'c.json': JSON.stringify({ serverUrl: OTHER }),
    'c.tokens.json': JSON.stringify({ accessToken: 'c-access', expiresAt: 1, refreshToken: 'r' }),
    'd.json': JSON.stringify({ serverUrl: 'https://no-tokens.example' }),
    'e.json': JSON.stringify({ serverUrl: 'https://bad-tokens.example' }),
    'e.tokens.json': '{',
    'f.json': JSON.stringify({ serverUrl: 'https://empty-token.example' }),
    'f.tokens.json': JSON.stringify({ accessToken: '', expiresAt: FAR }),
    'g.json': JSON.stringify({ serverUrl: 'https://string-expiry.example' }),
    'g.tokens.json': JSON.stringify({ accessToken: 'g', expiresAt: '1' }),
    'h.json': '[',
    'h.tokens.json': JSON.stringify({ accessToken: 'h' }),
    'i.tokens.json': JSON.stringify({ serverUrl: 'https://tokens-only.example', accessToken: 'i' }),
};
const copilotQueries = [
    { serverUrl: URL, type: 'http' }, { serverUrl: OTHER }, { serverUrl: 'https://no-tokens.example' },
    { serverUrl: 'https://bad-tokens.example' }, { serverUrl: 'https://empty-token.example' },
    { serverUrl: 'https://string-expiry.example' }, { serverUrl: 'https://tokens-only.example' },
    { serverUrl: URL, type: 'stdio' }, { serverUrl: URL, type: '' }, { type: 'sse' }, { serverUrl: 'https://missing' },
];
const home = tmp();
const dir = tc.getMcpOauthCacheDir(home);
fs.mkdirSync(dir, { recursive: true });
for (const [name, content] of Object.entries(copilotFiles)) fs.writeFileSync(path.join(dir, name), content);
golden.copilotFiles = copilotFiles;
golden.copilot = copilotQueries.map(q => ({
    query: q,
    info: tc.readMcpServerAuthInfo(q.serverUrl, q.type, home),
    accessToken: q.serverUrl === undefined ? undefined : tc.readMcpServerAccessToken(q.serverUrl, home),
}));
golden.copilotClear = [URL, 'https://no-tokens.example', 'https://missing'].map(url => {
    const removed = tc.clearMcpServerAuth(url, home);
    return { serverUrl: url, removed, remaining: fs.readdirSync(dir) };
});
fs.rmSync(home, { recursive: true, force: true });

golden.now = NOW;
fs.writeFileSync(out, JSON.stringify(golden) + '\n');
