/**
 * ProjectService.ListRemoteRepos asked directly and through the Node server,
 * which passes it on: the same answers and the same requests to GitHub and Azure
 * DevOps, with the token of the same account, as in the snapshots. No real provider or token: both providers are one local
 * server, and the Azure CLI is a script. Runs with
 * COC_CONFORMANCE_TARGET=rust-front.
 */
import * as fs from 'fs';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { getAccountsService } from '../../src/server/accounts/accounts-service';
import { expectLogged } from './answer-log';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const selected = (process.env.COC_CONFORMANCE_TARGET ?? '').split(',').map(n => n.trim().toLowerCase()).includes('rust-front');
const why = !selected ? 'COC_CONFORMANCE_TARGET does not include rust-front' : rustFrontUnavailable();

const ADDED = { source: 'pat', addedAt: '2026-01-01T00:00:00Z' };
/** The Azure ids of a user, whose number the `az` script reads back. */
const guid = (kind: 'a' | 'b', user: number) => `${kind.repeat(8)}-0000-4000-8000-00000000000${user}`;
const USERS = ['ann', 'bob'];
const ado = (login: string) => ({
    ...ADDED, id: `ado:dev.azure.com:${login}`, provider: 'ado', host: 'dev.azure.com', login, source: 'azure-cli', ...(USERS.includes(login) ? { tenant: guid('a', USERS.indexOf(login)), subscription: guid('b', USERS.indexOf(login)) } : {}),
});
const ACCOUNTS = [
    { ...ADDED, id: 'github:github.com:octo', provider: 'github', host: 'github.com', login: 'Octo' },
    { ...ADDED, id: 'github:github.com:hubot', provider: 'github', host: 'github.com', login: 'hubot' },
    { ...ADDED, id: 'github:github.com:ended', provider: 'github', host: 'github.com', login: 'ended' },
];
const ghRepo = (name: string, more: object = {}) => ({ full_name: name, clone_url: `https://github.com/${name}.git`, html_url: `https://github.com/${name}`, default_branch: 'main', private: true, pushed_at: '2026-01-01T00:00:00Z', ...more });
const adoRepo = (name: string, more: object = {}) => ({ name, remoteUrl: `https://contoso@dev.azure.com/contoso/My%20Web/_git/${name}`, webUrl: `https://dev.azure.com/contoso/My%20Web/_git/${name}`, defaultBranch: 'refs/heads/dev', ...more });
const ANSWERS: Record<string, unknown> = {
    '/user/repos?per_page=100&sort=pushed': [ghRepo('octo/app'), ghRepo('Octo/Site', { private: false, default_branch: null }), ghRepo('acme/é😀'), { full_name: 'no/url' }],
    '/repos/other/lib': ghRepo('other/lib'),
    '/_apis/profile/profiles/me?api-version=7.1': { id: 'member 1' },
    '/_apis/accounts?memberId=member%201&api-version=7.1': { value: [{ accountName: 'fabrikam' }, { accountName: 'Contoso' }, {}] },
    '/contoso/_apis/projects?$top=500&api-version=7.1': { value: [{ name: 'web' }, { name: 'My Web' }, { name: 'Éa' }] },
    '/contoso/My%20Web/_apis/git/repositories?api-version=7.1': { value: [
        ...['svc-10', 'svc-2', 'web', 'old-web', 'Web-api', 'ß', 'ss'].map(name => adoRepo(name)), adoRepo('off', { isDisabled: true }), adoRepo('bare', { defaultBranch: undefined, webUrl: undefined }),
    ] },
};

interface Side { front: RustFront; requests: string[]; close(): Promise<void> }

describe.skipIf(why !== undefined)(`Rust front remote repos${why ? ` [skipped: ${why}]` : ''}`, () => {
    /** Asked through its Node server, and directly. */
    let node: Side;
    let rust: Side;
    let log: unknown[];
    const tools = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-remote-repos-tools-'));

    async function start(): Promise<Side> {
        const requests: string[] = [];
        const provider = http.createServer((req, res) => {
            requests.push(`${req.headers.authorization} ${req.headers.accept} ${req.headers['user-agent']} ${req.url}`);
            const answer = ANSWERS[req.url!];
            const status = answer ? 200 : /broken/.test(req.url!) ? 500 : 404;
            res.writeHead(status, { 'content-type': 'application/json' });
            res.end(answer ? JSON.stringify(answer) : `{"message":"${'é'.repeat(300)}"}`);
        });
        await new Promise<void>(resolve => provider.listen(0, '127.0.0.1', resolve));
        const url = `http://127.0.0.1:${(provider.address() as AddressInfo).port}`;
        const front = await startRustFront('127.0.0.1', {
            COC_STORE_OWNER_SQLITE: 'server',
            COC_TEST_GITHUB_API: url, COC_TEST_ADO_API: url, COC_SECRET_STORE: 'file',
            NODE_OPTIONS: `--import=${pathToFileURL(path.join(__dirname, '../helpers/provider-fetch-stand-in.mjs')).href}`,
            ...(process.platform === 'win32' ? {} : { PATH: `${tools}:${process.env.PATH}` }),
        });
        return {
            front, requests,
            async close() {
                await front.close();
                provider.closeAllConnections();
                await new Promise(resolve => provider.close(resolve));
            },
        };
    }

    beforeAll(async () => {
        // `az account show` and `az account get-access-token`, for any subscription.
        fs.writeFileSync(path.join(tools, 'az'), `#!/bin/sh
command=$2; sub=${guid('b', 9)}
while [ $# -gt 0 ]; do [ "$1" = --subscription ] && sub=$2; shift; done
tenant="${'a'.repeat(8)}-\${sub#*-}"
case $sub in *0) user=ann;; *1) user=bob;; *) user=active;; esac
if [ "$command" = show ]; then
  echo "{\\"id\\":\\"$sub\\",\\"tenantId\\":\\"$tenant\\",\\"user\\":{\\"name\\":\\"$user\\",\\"type\\":\\"user\\"}}"
else
  echo "{\\"accessToken\\":\\"az-$user\\",\\"tokenType\\":\\"Bearer\\",\\"tenant\\":\\"$tenant\\",\\"subscription\\":\\"$sub\\",\\"expires_on\\":4102444800}"
fi
`, { mode: 0o755 });
        const saved = process.env.COC_SECRET_STORE;
        process.env.COC_SECRET_STORE = 'file';
        try {
            [node, rust] = await Promise.all([start(), start()]);
            for (const { front } of [node, rust]) {
                const { store } = getAccountsService(front.dataDir);
                const accounts = [...ACCOUNTS, ado('ann'), ado('bob'), ado('cat')];
                for (const account of accounts) {
                    if (account.provider === 'github' && account.login !== 'ended') {await store.tokens.save(account.id, 'github.com', `gh-${account.login}`);}
                }
                fs.writeFileSync(path.join(front.dataDir, 'accounts.json'), JSON.stringify({ version: 1, accounts, defaults: { 'github.com': 'Octo', 'dev.azure.com': 'ann' } }));
            }
        } finally {
            if (saved === undefined) {delete process.env.COC_SECRET_STORE;} else {process.env.COC_SECRET_STORE = saved;}
        }
    }, 180_000);
    afterAll(async () => {
        await Promise.all([node?.close(), rust?.close()]);
        fs.rmSync(tools, { recursive: true, force: true });
    });

    async function ask(side: Side, request: object) {
        const res = await fetch(`${side.front.url}/rpc/coc.v1.ProjectService/ListRemoteRepos${side === node ? '?node' : ''}`, {
            method: 'POST', headers: { 'content-type': 'application/json', 'accept-encoding': 'identity' }, body: JSON.stringify(request),
        });
        return { status: res.status, type: res.headers.get('content-type'), text: await res.text(), requests: side.requests.splice(0) };
    }
    /** Asks both servers, which must answer and ask the providers alike. */
    async function same(request: object, status = 200) {
        const [fromNode, fromRust] = [await ask(node, request), await ask(rust, request)];
        expect(fromRust, JSON.stringify(request)).toEqual(fromNode);
        expect(fromNode.status, fromNode.text).toBe(status);
        log.push([JSON.stringify(request), fromRust]);
        return { ...JSON.parse(fromNode.text), requests: fromNode.requests } as { entries?: { name: string }[]; nextPageToken?: string; message?: string; requests: string[] };
    }
    const names = (answer: { entries?: { name: string }[] }) => answer.entries?.map(entry => entry.name);

    beforeEach(() => { log = []; });
    afterEach(() => expectLogged(log));

    it('lists GitHub repos with the token of the chosen account', async () => {
        const all = await same({ github: {} });
        expect(names(all)).toEqual(['octo/app', 'Octo/Site', 'acme/é😀']);
        expect(all.requests).toEqual(['Bearer gh-Octo application/json coc /user/repos?per_page=100&sort=pushed']);
        const other = await same({ login: 'HUBOT', github: { host: 'GitHub.com', query: ' SITE ' } });
        expect(names(other)).toEqual(['Octo/Site']);
        expect(other.requests[0]).toContain('Bearer gh-hubot ');
        expect(names(await same({ github: { query: 'Other/Lib' } }))).toEqual(['other/lib']);
        expect((await same({ github: { query: 'other/none' } })).requests).toHaveLength(2);
        await same({ github: { query: 'other/broken' } }, 503);
        await same({ login: 'ended', github: {} }, 400);
        await same({ login: 'nobody', github: {} }, 400);
        await same({ github: { host: 'ghe.invalid' } }, 400);
        await same({}, 400);
    }, 60_000);

    it('refuses the same Azure DevOps requests', async () => {
        for (const request of [
            { adoProjects: {} }, { adoProjects: { org: 'a/b' } }, { ado: { org: 'contoso' } }, { ado: { org: 'contoso', project: 'My Web', pageToken: 'x' } },
            { login: 'nobody', adoOrgs: {} }, { login: 'cat', adoOrgs: {} },
        ]) {expect((await same(request, 400)).requests).toEqual([]);}
    }, 60_000);

    it.skipIf(process.platform === 'win32')('lists Azure DevOps organizations, projects and pages of repos', async () => {
        const orgs = await same({ login: 'ann', adoOrgs: {} });
        expect(names(orgs)).toEqual(['Contoso', 'fabrikam']);
        // Without a named or connected account it is the Azure CLI's active one.
        expect((await same({ adoOrgs: {} })).requests[0]).toContain('Bearer az-active ');
        expect(orgs.requests[0]).toBe('Bearer az-ann application/json coc /_apis/profile/profiles/me?api-version=7.1');
        const projects = await same({ login: 'BOB', adoProjects: { org: ' contoso ' } });
        expect(names(projects)).toEqual(['Éa', 'My Web', 'web']);
        expect(projects.requests[0]).toContain('Bearer az-bob ');
        const page = (more: object) => same({ ado: { org: 'contoso', project: 'My Web', ...more } });
        const first = await page({ pageSize: 3 });
        expect(first).toMatchObject({ nextPageToken: '3', totalCount: 8 });
        expect(first.requests).toHaveLength(1);
        for (const more of [{ pageSize: 3, pageToken: '3' }, { pageSize: 3, pageToken: '6' }, { pageToken: '99' }, { pageSize: -1 }, { query: 'none' }]) {
            expect((await page(more)).requests).toEqual([]);
        }
        expect(names(await page({ query: 'WEB' }))).toEqual(['web', 'Web-api', 'old-web']);
        expect((await same({ login: 'bob', ado: { org: 'contoso', project: 'My Web' } })).requests).toHaveLength(1);
        for (const project of ['broken', 'missing']) {
            await same({ ado: { org: 'contoso', project } }, 503);
        }
    }, 60_000);
});
