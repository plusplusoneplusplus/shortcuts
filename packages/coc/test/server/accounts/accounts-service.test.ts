import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { AccountsFetch } from '@plusplusoneplusplus/coc-git-providers';
import { AccountNotSignedInError, AccountsService, githubClientId, type AzLoginRunner } from '../../../src/server/accounts/accounts-service';

function reply(status: number, body: unknown, headers: Record<string, string> = {}) {
    return { ok: status >= 200 && status < 300, status, headers: { get: (n: string) => headers[n.toLowerCase()] ?? null }, json: async () => body };
}

/** Fake GitHub: device code, then `pending` polls before approval, and /user by token. */
function fakeGitHub(options: { pendingPolls?: number; users?: Record<string, string>; deny?: boolean } = {}) {
    let polls = 0;
    const users = options.users ?? { 'gho_work': 'work-login', 'ghp_pat': 'me' };
    return vi.fn<AccountsFetch>(async (url, init) => {
        if (url.endsWith('/login/device/code')) {
            return reply(200, { device_code: 'dc', user_code: 'ABCD-1234', verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 5 });
        }
        if (url.endsWith('/login/oauth/access_token')) {
            polls++;
            if (options.deny) return reply(200, { error: 'access_denied' });
            if (polls <= (options.pendingPolls ?? 1)) return reply(200, { error: 'authorization_pending' });
            return reply(200, { access_token: 'gho_work', scope: 'repo,read:org,workflow' });
        }
        if (url.endsWith('/user')) {
            const token = init?.headers?.Authorization?.replace('Bearer ', '') ?? '';
            const login = users[token];
            return login ? reply(200, { login, name: login.toUpperCase(), avatar_url: `https://a/${login}` }, { 'x-oauth-scopes': 'repo' }) : reply(401, {});
        }
        return reply(404, {});
    });
}

const azList = JSON.stringify([
    { id: 'sub-a', tenantId: 'tenant-a', name: 'A', isDefault: true, user: { name: 'alice@contoso.test', type: 'user' } },
    { id: 'tenant-b', tenantId: 'tenant-b', name: 'B', isDefault: false, user: { name: 'bob@fabrikam.test', type: 'user' } },
]);

describe('AccountsService', () => {
    let dataDir: string;
    let now: number;

    beforeEach(() => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-accounts-'));
        now = Date.parse('2026-12-12T00:00:00Z');
    });
    afterEach(() => fs.rmSync(dataDir, { recursive: true, force: true }));

    function service(fetch = fakeGitHub(), extra: { azLogin?: AzLoginRunner; runAz?: (args: string[]) => Promise<string>; clientId?: string | undefined } = {}) {
        return new AccountsService(dataDir, {
            fetch,
            runAz: extra.runAz ?? (async () => azList),
            azLogin: extra.azLogin,
            clientId: () => ('clientId' in extra ? extra.clientId : 'cid'),
            now: () => now,
            sleep: async ms => { now += ms; },
        });
    }

    async function waitFor(svc: AccountsService, id: string) {
        for (let i = 0; i < 100; i++) {
            const s = svc.getSignIn(id)!;
            if (s.status.state === 'done' || s.status.state === 'failed') return s;
            await new Promise(r => setTimeout(r, 5));
        }
        throw new Error('sign-in did not finish');
    }

    it('signs in to GitHub with the device flow and stores the token apart from metadata', async () => {
        const svc = service(fakeGitHub({ pendingPolls: 2 }));
        const session = await svc.startGitHubSignIn();
        expect(session.status).toMatchObject({ state: 'waiting', userCode: 'ABCD-1234', verificationUri: 'https://github.com/login/device' });
        const done = await waitFor(svc, session.id);
        expect(done.status).toMatchObject({ state: 'done', account: { login: 'work-login', source: 'oauth', scopes: ['repo', 'read:org', 'workflow'] } });

        const metadata = fs.readFileSync(path.join(dataDir, 'accounts.json'), 'utf8');
        expect(metadata).not.toContain('gho_work');
        const secretsPath = path.join(dataDir, 'accounts-secrets.json');
        expect(JSON.parse(fs.readFileSync(secretsPath, 'utf8'))).toEqual({ 'github:github.com:work-login': 'gho_work' });
        if (process.platform !== 'win32') expect(fs.statSync(secretsPath).mode & 0o777).toBe(0o600);

        const list = await svc.list();
        expect(list.accounts).toEqual([expect.objectContaining({ login: 'work-login', isDefault: true })]);
        expect(JSON.stringify(list)).not.toContain('gho_work');
    });

    it('reports a denied sign-in', async () => {
        const svc = service(fakeGitHub({ deny: true }));
        const session = await svc.startGitHubSignIn();
        expect((await waitFor(svc, session.id)).status).toEqual({ state: 'failed', error: 'Sign-in was denied on GitHub.' });
    });

    it('refuses GitHub sign-in without a client id', async () => {
        await expect(service(fakeGitHub(), { clientId: undefined }).startGitHubSignIn()).rejects.toThrow(/COC_GITHUB_CLIENT_ID/);
        expect((await service(fakeGitHub(), { clientId: undefined }).list()).githubSignIn).toBe(false);
    });

    it('reads the client id override from the environment', () => {
        expect(githubClientId({ COC_GITHUB_CLIENT_ID: ' Iv1.abc ' })).toBe('Iv1.abc');
    });

    it('adds a pasted token after checking it, and rejects a bad one', async () => {
        const svc = service();
        await expect(svc.addGitHubToken('ghp_pat')).resolves.toMatchObject({ login: 'me', source: 'pat' });
        await expect(svc.addGitHubToken('nope')).rejects.toThrow(/invalid or was revoked/);
    });

    it('picks credentials by repo binding, rule and default, and keeps defaults sane on remove', async () => {
        const svc = service();
        const me = await svc.addGitHubToken('ghp_pat');
        const session = await svc.startGitHubSignIn();
        await waitFor(svc, session.id);
        const remote = 'https://github.com/microsoft/vscode';

        expect(await svc.credentialsFor({ remoteUrl: remote })).toMatchObject({ githubToken: 'ghp_pat' });
        expect(await svc.setRules([{ pattern: 'https://github.com/Microsoft/*', login: 'work-login' }])).toEqual({ invalid: [] });
        expect(await svc.credentialsFor({ remoteUrl: remote })).toMatchObject({ githubToken: 'gho_work' });
        await svc.setBinding('repo', 'ws-1', 'github.com', 'me');
        expect(await svc.credentialsFor({ remoteUrl: remote, repoId: 'ws-1' })).toMatchObject({ githubToken: 'ghp_pat' });
        await svc.setBinding('repo', 'ws-1', 'github.com', null);
        expect(await svc.credentialsFor({ remoteUrl: remote, repoId: 'ws-1' })).toMatchObject({ githubToken: 'gho_work' });

        expect(await svc.setRules([{ pattern: 'a/b/c', login: 'x' }])).toEqual({ invalid: ['a/b/c'] });

        await svc.remove('github:github.com:work-login');
        await expect(svc.credentialsFor({ remoteUrl: remote })).rejects.toBeInstanceOf(AccountNotSignedInError);
        expect((await svc.list()).accounts).toEqual([expect.objectContaining({ id: me.id, isDefault: true })]);
        expect(JSON.parse(fs.readFileSync(path.join(dataDir, 'accounts-secrets.json'), 'utf8'))).toEqual({ [me.id]: 'ghp_pat' });
    });

    it('returns no credentials when nothing is configured for the host', async () => {
        expect(await service().credentialsFor({ remoteUrl: 'https://github.com/a/b' })).toEqual({});
    });

    it('connects Azure CLI accounts and resolves an explicit az account per org', async () => {
        const svc = service();
        expect(await svc.listAzureCliAccounts()).toHaveLength(2);
        await svc.addAzureCliAccount('alice@contoso.test', 'tenant-a');
        await svc.addAzureCliAccount('BOB@fabrikam.test', 'TENANT-B');
        await expect(svc.addAzureCliAccount('carol@x.test', 't')).rejects.toThrow(/Run az login/);
        await svc.setRules([{ pattern: 'fabrikam.visualstudio.com', login: 'bob@fabrikam.test' }]);

        expect(await svc.credentialsFor({ remoteUrl: 'https://dev.azure.com/contoso/p/_git/r' }))
            .toMatchObject({ adoAccount: { upn: 'alice@contoso.test', tenant: 'tenant-a', subscription: 'sub-a' } });
        expect(await svc.credentialsFor({ remoteUrl: 'https://fabrikam.visualstudio.com/p/_git/r' }))
            .toMatchObject({ adoAccount: { upn: 'bob@fabrikam.test', tenant: 'tenant-b', subscription: 'tenant-b' } });
        expect(JSON.parse(fs.readFileSync(path.join(dataDir, 'accounts.json'), 'utf8')).defaults).toEqual({ 'dev.azure.com': 'alice@contoso.test' });
    });

    it('runs az login with the device code and connects the new account', async () => {
        let list = '[]';
        let finish!: () => void;
        const azLogin: AzLoginRunner = onOutput => {
            onOutput('To sign in, use a web browser to open the page https://microsoft.com/devicelogin and enter the code XYZ789 to authenticate.');
            return { done: new Promise<void>(resolve => { finish = () => { list = azList; resolve(); }; }), cancel: vi.fn() };
        };
        const svc = service(fakeGitHub(), { azLogin, runAz: async () => list });
        const session = svc.startAzureCliSignIn();
        expect(session.status).toMatchObject({ state: 'waiting', userCode: 'XYZ789' });
        await new Promise(r => setTimeout(r, 5));
        finish();
        const done = await waitFor(svc, session.id);
        expect(done.status).toMatchObject({ state: 'done', account: { provider: 'ado', login: 'alice@contoso.test' } });
    });

    it('marks revoked GitHub tokens as needing sign-in', async () => {
        const users: Record<string, string> = { 'ghp_pat': 'me' };
        const svc = service(fakeGitHub({ users }));
        await svc.addGitHubToken('ghp_pat');
        delete users['ghp_pat'];
        await svc.verifyGitHubAccounts();
        expect((await svc.list()).accounts[0].needsSignIn).toBe(true);
    });

    it('offers the old providers.json GitHub token without importing it, and imports it on request', async () => {
        const svc = service();
        const read = vi.fn(async () => 'ghp_pat');
        expect(await svc.legacyGitHubTokenOffered(read)).toBe(true);
        expect(await svc.legacyGitHubTokenOffered(read)).toBe(true);
        expect((await svc.list()).accounts).toEqual([]);

        const { account } = await svc.importLegacyGitHubToken(read);
        expect(account).toMatchObject({ login: 'me', source: 'pat' });
        expect((await svc.list()).accounts).toEqual([expect.objectContaining({ login: 'me', source: 'pat', isDefault: true })]);
        expect(await svc.legacyGitHubTokenOffered(read)).toBe(false);
        await expect(svc.importLegacyGitHubToken(read)).rejects.toThrow(/already connected/);
        expect(await service().legacyGitHubTokenOffered(async () => undefined)).toBe(false);
    });

    it('does not bring a removed account back in a new process', async () => {
        const read = async () => 'ghp_pat';
        const first = service();
        await first.importLegacyGitHubToken(read);
        expect(await first.remove('github:github.com:me')).toBe(true);

        const restarted = service();
        expect(await restarted.legacyGitHubTokenOffered(read)).toBe(true);
        expect((await restarted.list()).accounts).toEqual([]);
    });

    it('imports every GitHub CLI sign-in it can verify and reports the rest', async () => {
        const svc = new AccountsService(dataDir, {
            fetch: fakeGitHub({ users: { gho_a: 'alice' } }),
            runAz: async () => azList,
            clientId: () => undefined,
            now: () => now,
            listGhAccounts: async () => [{ host: 'github.com', login: 'alice' }, { host: 'github.com', login: 'bob' }, { host: 'ghe.test', login: 'carol' }],
            readGhToken: async a => {
                if (a.login === 'carol') throw new Error('keychain locked');
                return a.login === 'alice' ? 'gho_a' : 'expired';
            },
        });
        const result = await svc.importGitHubCliAccounts();
        expect(result.imported).toEqual([expect.objectContaining({ id: 'github:github.com:alice', login: 'alice', source: 'gh-cli' })]);
        expect(result.failed.map(f => f.login)).toEqual(['bob', 'carol']);
        expect(result.failed[1].error).toBe('Could not read its token from the GitHub CLI sign-in.');
        expect(JSON.stringify(result)).not.toContain('gho_a');
        expect(JSON.parse(fs.readFileSync(path.join(dataDir, 'accounts-secrets.json'), 'utf8'))).toEqual({ 'github:github.com:alice': 'gho_a' });
        expect((await svc.credentialsFor({ remoteUrl: 'https://github.com/acme/app.git' })).githubToken).toBe('gho_a');
    });

    it('imports nothing when the GitHub CLI was never signed in', async () => {
        const svc = new AccountsService(dataDir, { fetch: fakeGitHub(), listGhAccounts: async () => [] });
        expect(await svc.importGitHubCliAccounts()).toEqual({ imported: [], failed: [] });
    });
});
