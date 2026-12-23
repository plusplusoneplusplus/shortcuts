// Records golden.json from the TypeScript account rules Rust replaced.
// Usage: node generate-golden.cjs <bundle of the old modules>
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const old = require(path.resolve(process.argv[2]));

let seed = 20261223;
const random = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
};
const pick = list => list[Math.floor(random() * list.length)];
const some = (list, max) => Array.from({ length: Math.floor(random() * (max + 1)) }, () => pick(list));
const chance = p => random() < p;
const plain = value => (value === undefined ? null : JSON.parse(JSON.stringify(value)));

const cases = [];
const record = (op, value) => cases.push(plain({ op, value: plain(value) }));

const HOSTS = ['github.com', 'ghe.example.test', 'dev.azure.com'];
const LOGINS = ['alice', 'Alice', 'bob', 'İo', 'octo-cat'];

function account() {
    const host = pick(HOSTS);
    const login = pick(LOGINS);
    const ado = host === 'dev.azure.com';
    return {
        id: `${ado ? 'ado' : 'github'}:${host}:${login.toLowerCase()}`, provider: ado ? 'ado' : 'github', host, login,
        displayName: pick([undefined, 'A name', '']), ...(chance(0.7) ? { avatarUrl: pick([undefined, 'https://a.test/1']) } : {}),
        source: ado ? 'azure-cli' : pick(['pat', 'oauth', 'gh-cli']), ...(ado ? { tenant: 't', subscription: pick([undefined, 's']) } : { scopes: some(['repo', 'gist'], 2) }),
        addedAt: `2026-01-0${1 + Math.floor(random() * 9)}T00:00:00Z`,
    };
}

const azure = () => some([0, 1, 2, 3, 4], 4).map(n => ({ upn: pick(['a@x.test', 'A@x.test', 'b@x.test']), tenant: pick(['T1', 't1', 't2']), subscription: `s${n}`, isActive: chance(0.3) }))
    // The old code passed on only these two, so they must name one entry.
    .filter((a, i, all) => all.findIndex(b => b.upn === a.upn && b.tenant === a.tenant) === i);

async function registry() {
    for (let round = 0; round < 25; round++) {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'accounts-golden-'));
        let asked;
        const service = new old.AccountsService(dir, {
            fetch: async () => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => ({ login: 'x' }), text: async () => '{"login":"x"}' }),
            clientId: () => undefined,
        });
        service.store.tokenStore = { delete: async () => undefined };
        // A token only for the account asked about; the others say nothing about their sign-in.
        service.store.secret = async id => { if (id !== asked?.id) throw new Error('locked'); return asked.token; };
        if (chance(0.3)) fs.writeFileSync(path.join(dir, 'accounts.json'), JSON.stringify({ later: { z: 1, a: 2 }, version: 1, accounts: [{ note: 'kept', ...account(), needsSignIn: true }], defaults: {}, rules: [], bindings: [] }));
        for (let step = 0; step < 14; step++) {
            const file = await service.store.read();
            const after = () => JSON.parse(fs.readFileSync(path.join(dir, 'accounts.json'), 'utf8'));
            const ids = file.accounts.map(a => a.id).concat('github:github.com:nobody');
            const id = pick(ids);
            const kind = random();
            if (kind < 0.4) {
                const added = account();
                const cleared = Object.keys(added).filter(key => added[key] === undefined);
                const result = plain(await service.save(added));
                record({ op: 'save', file, account: added, cleared }, { file: after(), result });
            } else if (kind < 0.5) {
                const result = await service.remove(id);
                record({ op: 'remove', file, id }, { file: after(), result });
            } else if (kind < 0.6) {
                const result = await service.setDefault(id);
                record({ op: 'setDefault', file, id }, { file: after(), result });
            } else if (kind < 0.8) {
                const binding = { scope: pick(['repo', 'project']), key: pick(['k1', 'k2']), host: pick([' GitHub.com ', 'github.com', 'dev.azure.com']), login: pick(['alice', ' bob ', null, '']) };
                await service.setBinding(binding.scope, binding.key, binding.host, binding.login);
                record({ op: 'setBinding', file, ...binding }, { file: after(), result: null });
            } else {
                const github = file.accounts.filter(a => a.provider === 'github');
                if (!github.length) continue;
                asked = { id: pick(github).id, token: pick([undefined, 'fake']) };
                await service.verifyGitHubAccounts();
                record({ op: 'setNeedsSignIn', file, id: asked.id, value: !asked.token }, { file: after(), result: null });
            }
            const now = await service.store.read();
            if (chance(0.3)) record({ op: 'list', file: now }, (await service.list()).accounts);
            if (chance(0.4)) {
                const [host, login] = [pick(HOSTS), pick(LOGINS)];
                let found = null;
                service.store.secret = async accountId => { found = now.accounts.find(a => a.id === accountId); return 'fake'; };
                await service.githubCredential(host, {}, login).catch(() => undefined);
                service.store.secret = async accountId => { if (accountId !== asked?.id) throw new Error('locked'); return asked.token; };
                record({ op: 'githubAccount', file: now, host, login }, found);
            }
        }
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

async function rulesAndAzure() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'accounts-golden-'));
    const patterns = ['github.com/Acme', 'https://github.com/acme/*', 'contoso.visualstudio.com', 'github.com', '', 'a b', 'github.com/a/b', '*/x'];
    for (let i = 0; i < 80; i++) {
        const service = new old.AccountsService(dir, {});
        const rules = some(patterns.slice(0, chance(0.5) ? 4 : 8), 3).map(pattern => ({ pattern, login: pick(['alice', ' Bob\u00a0', chance(0.2) ? ' ' : 'x']) }));
        const { invalid } = await service.setRules(rules);
        record({ op: 'setRules', rules }, invalid.length ? { invalid } : { rules: (await service.store.read()).rules });
    }
    for (let i = 0; i < 80; i++) {
        const [before, after] = [azure(), azure()];
        let finish;
        let list = before;
        const service = new old.AccountsService(dir, { azLogin: () => ({ done: new Promise(resolve => { finish = resolve; }), cancel() {} }) });
        service.listAzureCliAccounts = async () => list;
        let picked = null;
        service.addAzureCliAccount = async (upn, tenant) => { picked = after.find(a => a.upn === upn && a.tenant === tenant); return {}; };
        service.startAzureCliSignIn();
        list = after;
        finish();
        await new Promise(resolve => setTimeout(resolve, 2));
        record({ op: 'newAzureAccount', before, after }, picked);

        const finder = new old.AccountsService(dir, {});
        finder.listAzureCliAccounts = async () => after;
        finder.save = async saved => saved;
        const [upn, tenant] = [pick(['a@X.test', 'b@x.test', 'c@x.test']), pick(['T1', 't2'])];
        const saved = await finder.addAzureCliAccount(upn, tenant).catch(() => null);
        record({ op: 'azureAccount', accounts: after, upn, tenant }, saved && after.find(a => a.upn === saved.login && a.tenant === saved.tenant && a.subscription === saved.subscription));
    }
    fs.rmSync(dir, { recursive: true, force: true });
}

async function git() {
    const remotes = ['https://github.com/acme/app.git', ' HTTPS://GitHub.com/acme/app ', 'git@github.com:acme/app', 'git@github.com:acme/app.git/x', 'https://user:pw@github.com:8443/a/b.git', 'ssh://git@github.com/a/b.git',
        'https://ghe.example.test/a/b', 'http://github.com/a/b', 'https://github.com/a', 'https://github.com//a//b.git', 'https://github.com/a/.git', 'github.com/a/b', 'not a url', '', 'a@b@github.com:x/y', 'git@github.com:/a/b',
        'https://dev.azure.com/o/p/_git/r', 'https://o.visualstudio.com/p', 'https://github.com/a%20b/c%2Fd', 'https://github.com/', 'https://', 'https:/github.com/a/b', 'git@github.com:a/b\nc', 'file:///github.com/a/b', 'https://github.com/a/b.git.git', 'https://github.com/a/b?x=1#y', 'https://bücher.example/a/b', '\u00a0https://github.com/a/b\ufeff', 'https://[::1]/a/b'];
    for (const remoteUrl of remotes) {
        for (const host of ['github.com', 'GHE.example.test', '[::1]']) record({ op: 'githubRepo', remoteUrl, host }, old.githubRepoOfRemote(remoteUrl, host));
        record({ op: 'headerKey', remoteUrl }, old.gitHeaderEnv(remoteUrl, 'h')?.GIT_CONFIG_KEY_0);
    }
    for (const text of ['', 'protocol=https\nhost=github.com\npath=a/b.git\n\n', 'a=1\r\nb=2\r', '=x\nk=\nk2\nk=a=b', 'a=1\na=2', 'x=é😀\r\r\ny=1', 'wwwauth[]=Basic\nwwwauth[]=Bearer']) record({ op: 'credentialRequest', text }, old.parseCredentialRequest(text));

    // The account lookup is stubbed on the shared service, to see the remote it is asked for.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'accounts-golden-'));
    const service = old.getAccountsService(dir);
    for (const protocol of ['https', 'http', 'HTTPS', undefined]) for (const host of ['github.com', 'h:8443', '', undefined]) for (const p of ['a/b.git', '//a/b', '/', '', undefined]) {
        let remote = null;
        service.credentialsFor = async context => { remote = context.remoteUrl; return {}; };
        await old.credentialForRequest(dir, { protocol, host, path: p }, dir, { topLevel: async () => undefined });
        record({ op: 'credentialRemote', request: { protocol, host, path: p } }, remote);
    }
    fs.rmSync(dir, { recursive: true, force: true });

    const helpers = [{ node: '/n/node', cli: "/c/it's/index.js", dataDir: '/d d' }, { node: 'C:\\n.exe', cli: "''", dataDir: '', electron: true }, { node: 'n', cli: 'c', dataDir: 'é', electron: false }];
    for (const helper of helpers) for (const hosts of [[], ['github.com'], ['github.com', 'a.test', 'github.com', 'B.test']]) for (const count of [undefined, '0', '2', ' 3x', '-4', '+5', 'x', '', '1.9', '\u00a07'])
        record({ op: 'helperEnv', hosts, helper, count }, old.agentGitConfigEnv(hosts, helper, { GIT_CONFIG_COUNT: count }));
}

async function tokens() {
    // Fake tokens: a prefix GitHub uses and a letter.
    for (const [token, prefix] of [['github_pat_x', 'github_pat_'], ['ghp_x', 'ghp_'], ['gho_x', 'gho_'], ['ghu_x', 'ghu_'], ['ghs_x', 'ghs_'], ['ghr_x', 'ghr_'], ['x', ''], ['', ''], ['GHP_x', ''], ['github_x', 'github_'], ['ghp_pat_x', 'ghp_pat_']]) {
        for (let i = 0; i < 8; i++) {
            const states = Object.fromEntries(some(['a/one', 'b/two', 'c/three'], 3).map(repo => [repo, pick(['can-push', 'read-only', 'unknown'])]));
            const scopes = some(['repo', 'workflow', 'public_repo'], 3);
            const fetch = async url => ({ ok: false, status: { 'can-push': 200, 'read-only': 403 }[states[Object.keys(states).find(repo => url.includes(repo))]] ?? 404 });
            const access = await old.inspectGitHubToken({ token, host: 'github.com', scopes, repos: Object.keys(states), fetch });
            record({ op: 'tokenAccess', prefix, scopes, repos: Object.entries(states).map(([repo, push]) => ({ repo, push })) }, access);
        }
    }
}

function kusto() {
    const answer = fn => { try { const value = fn(); return value === undefined ? {} : { value }; } catch (error) { if (error.name !== 'KustoCredentialError') throw error; return { error: error.message }; } };
    const guid = '11111111-1111-4111-8111-11111111111a';
    const accounts = ['me@x.test', 'a:b/c_d-e.f', '-x', ' x', 'x ', 'é', 'a b', 'x'.repeat(2048), 'x'.repeat(2049), 'x\n', ''];
    const guids = [guid, guid.toUpperCase(), `${guid} `, `${guid}\n`, guid.slice(1), '{' + guid + '}', 'ſ' + guid.slice(1), '', undefined];
    for (const account of accounts) record({ op: 'kustoIdentity', azureCli: { account, tenant: guid, subscription: guid } }, answer(() => old.validateKustoAuthConfig({ azureCli: { account, tenant: guid, subscription: guid } })));
    for (const tenant of guids) for (const azureCli of [{ account: 'me', tenant, subscription: guid }, { account: 'me', tenant: guid, subscription: tenant }, { tenant }]) record({ op: 'kustoIdentity', azureCli }, answer(() => old.validateKustoAuthConfig({ azureCli })));
    record({ op: 'kustoIdentity' }, answer(() => old.validateKustoAuthConfig({})));

    const suffixes = ['.kusto.windows.net', '.kustomfa.windows.net', '.kustodev.windows.net', '.kusto.usgovcloudapi.net', '.kustomfa.usgovcloudapi.net', '.kusto.chinacloudapi.cn', '.kustomfa.chinacloudapi.cn', '.kusto.azuresynapse.net', '.kusto.azuresynapse.azure.cn', '.kusto.data.microsoft.com', '.kusto.fabric.microsoft.com', '.kusto.windows.net.evil.test', '.kusto.windows.net.', '.evil.test'];
    const shapes = [h => `https://${h}`, h => `https://${h}/`, h => `HTTPS://${h.toUpperCase()}/`, h => `https://${h}:443`, h => `https://${h}:444`, h => `https://u@${h}`, h => `https://:p@${h}`, h => `https://@${h}`, h => `https://:@${h}`, h => `https://${h}/db`, h => `https://${h}/.`, h => `https://${h}/?`, h => `https://${h}/?q`, h => `https://${h}/#`, h => `https://${h}/#f`, h => `http://${h}`, h => h, h => ` https://${h}\n`, h => `https:\\\\${h}`, h => `https:${h}`, h => `https://x_y${h}`, h => `https://é${h}`, h => `https://a%2eb${h}`, h => `https://evil.test/${h}`, h => `https://evil.test#${h}`, h => `https://a\t${h}`, h => `ftp://${h}`, () => ''];
    const urls = suffixes.flatMap(s => [shapes[0](`c${s}`), shapes[1](`c.region${s}`)]).concat(shapes.flatMap(shape => [shape('c.kusto.windows.net')]), suffixes.slice(0, 11).map(s => `https://${s.slice(1)}`));
    for (const clusterUrl of urls) record({ op: 'kustoCluster', clusterUrl }, answer(() => old.validateKustoCluster(clusterUrl)));

    const audiences = [...urls, guid, guid.toUpperCase(), 'https://kusto.kusto.windows.net/x/y/', 'https://a//b', 'https://', 'https://-', 'https:///x', 'https://a..b', 'https://xn--', 'https://1.2.3.999', 'https://h/' + 'x'.repeat(2038), 'https://h/' + 'x'.repeat(2039), 'https://h:99999', 'https://h:', 'https://h:443/'];
    for (const audience of audiences) record({ op: 'kustoResource', scopes: `${audience}/.default` }, answer(() => old.kustoResourceFromScopes(`${audience}/.default`)));
    for (const scopes of [[], ['https://h/.default'], ['https://h/.default', 'https://h/.default'], 'https://h', '/.default', '', null, 5, [5], {}]) record({ op: 'kustoResource', scopes }, answer(() => old.kustoResourceFromScopes(scopes)));
}

(async () => {
    await registry();
    await rulesAndAzure();
    await git();
    await tokens();
    kusto();
    fs.writeFileSync(path.join(__dirname, 'golden.json'), `[\n${cases.map(entry => JSON.stringify(entry)).join(',\n')}\n]\n`);
    const counts = {};
    for (const { op } of cases) counts[op.op] = (counts[op.op] ?? 0) + 1;
    console.log(counts);
})();
