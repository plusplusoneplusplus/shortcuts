import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AccountsFileError, AuthError, GitHubTokenError, type AccountsFetch, type AuthErrorCode } from '@plusplusoneplusplus/coc-native';
import { AccountNotSignedInError, AccountsService, githubClientId, githubTokenFor, type AzLoginRunner, type GitHubSignInFlow } from '../../../src/server/accounts/accounts-service';
import { onAccountsChanged } from '../../../src/server/accounts/accounts-store';
import { usesSystemSecretStore } from '../../../src/server/accounts/github-tokens';

function reply(status: number, body: unknown, headers: Record<string, string> = {}) {
    return { ok: status >= 200 && status < 300, status, headers: { get: (n: string) => headers[n.toLowerCase()] ?? null }, json: async () => body };
}

/** Fake GitHub: /user by token. */
function fakeGitHub(options: { users?: Record<string, string> } = {}) {
    const users = options.users ?? { 'gho_work': 'work-login', 'ghp_pat': 'me' };
    return vi.fn<AccountsFetch>(async (url, init) => {
        if (url.endsWith('/user')) {
            const token = init?.headers?.Authorization?.replace('Bearer ', '') ?? '';
            const login = users[token];
            return login ? reply(200, { login, name: login.toUpperCase(), avatar_url: `https://a/${login}` }, { 'x-oauth-scopes': 'repo' }) : reply(401, {});
        }
        return reply(404, {});
    });
}

/** A sign-in the user approves at once, or that ends with `failure`. */
function fakeSignIn(failure?: AuthErrorCode): GitHubSignInFlow {
    return {
        begin: async () => ({ userCode: 'ABCD-1234', verificationUri: 'https://github.com/login/device', expiresAt: 1 }),
        wait: async () => {
            if (failure) throw new AuthError(failure);
            return { token: 'gho_work', scopes: ['repo', 'read:org', 'workflow'] };
        },
        saveTo: (store, id) => store.save(id, 'github.com', 'gho_work'),
        cancel: vi.fn(),
    };
}

const azList = JSON.stringify([
    { id: 'sub-a', tenantId: 'tenant-a', name: 'A', isDefault: true, user: { name: 'alice@contoso.test', type: 'user' } },
    { id: 'tenant-b', tenantId: 'tenant-b', name: 'B', isDefault: false, user: { name: 'bob@fabrikam.test', type: 'user' } },
]);

describe('AccountsService', () => {
    let dataDir: string;
    let now: number;
    let signInOptions: unknown[];

    beforeEach(() => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-accounts-'));
        signInOptions = [];
        now = Date.parse('2026-12-12T00:00:00Z');
    });
    afterEach(() => fs.rmSync(dataDir, { recursive: true, force: true }));

    function service(fetch = fakeGitHub(), extra: { azLogin?: AzLoginRunner; runAz?: (args: string[]) => Promise<string>; clientId?: string | undefined; signIn?: GitHubSignInFlow } = {}) {
        return new AccountsService(dataDir, {
            fetch,
            runAz: extra.runAz ?? (async () => azList),
            azLogin: extra.azLogin,
            clientId: () => ('clientId' in extra ? extra.clientId : 'cid'),
            now: () => now,
            githubSignIn: options => { signInOptions.push(options); return extra.signIn ?? fakeSignIn(); },
        });
    }

    // Polls by elapsed time, not by tick count: Windows timers fire every
    // ~15 ms, and a busy runner can take over a second to finish the sign-in.
    async function waitFor(svc: AccountsService, id: string) {
        const deadline = Date.now() + 10_000;
        while (Date.now() < deadline) {
            const s = svc.getSignIn(id)!;
            if (s.status.state === 'done' || s.status.state === 'failed') return s;
            await new Promise(r => setTimeout(r, 5));
        }
        throw new Error('sign-in did not finish');
    }

    it('signs in to GitHub with the device flow and stores the token apart from metadata', async () => {
        const svc = service();
        const session = await svc.startGitHubSignIn();
        expect(signInOptions).toEqual([{ host: 'github.com', clientId: 'cid', scopes: ['repo', 'read:org', 'workflow'] }]);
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

    it.each<[AuthErrorCode, string]>([
        ['AccessDenied', 'Sign-in was denied on GitHub.'],
        ['TokenExpired', 'The code expired. Start again.'],
        ['Cancelled', 'Sign-in was cancelled.'],
        ['TimedOut', 'Authentication failed: TimedOut.'],
    ])('reports a sign-in that ended with %s', async (code, error) => {
        const svc = service(fakeGitHub(), { signIn: fakeSignIn(code) });
        const session = await svc.startGitHubSignIn();
        expect((await waitFor(svc, session.id)).status).toEqual({ state: 'failed', error });
        expect((await svc.list()).accounts).toEqual([]);
    });

    it('explains a sign-in GitHub does not start, and passes cancel on', async () => {
        const broken = { ...fakeSignIn(), begin: async () => { throw new AuthError('InvalidConfiguration'); } };
        await expect(service(fakeGitHub(), { signIn: broken }).startGitHubSignIn()).rejects.toThrow(/device flow on/);

        const flow = { ...fakeSignIn(), wait: () => new Promise<never>(() => { /* never approved */ }) };
        const svc = service(fakeGitHub(), { signIn: flow });
        expect(svc.cancelSignIn((await svc.startGitHubSignIn()).id)).toBe(true);
        expect(flow.cancel).toHaveBeenCalledOnce();
    });

    it('keeps using tokens an older version saved', async () => {
        const id = 'github:github.com:me';
        fs.writeFileSync(path.join(dataDir, 'accounts.json'), JSON.stringify({
            version: 1, defaults: { 'github.com': 'me' }, rules: [], bindings: [],
            accounts: [{ id, provider: 'github', host: 'github.com', login: 'me', source: 'pat', addedAt: '2026-01-01T00:00:00Z' }],
        }));
        fs.writeFileSync(path.join(dataDir, 'accounts-secrets.json'), JSON.stringify({ [id]: 'ghp_pat' }, null, 2), { mode: 0o600 });
        const svc = service();
        expect(await svc.store.tokens.moveToOsStore()).toBe(0);
        expect(await svc.credentialsFor({ remoteUrl: 'https://github.com/a/b' })).toMatchObject({ githubToken: 'ghp_pat' });
    });

    it('registers the selected GitHub account for shared request limits', async () => {
        const previous = process.env.COC_GITHUB_RATE_LIMIT_DIR;
        const dir = path.join(dataDir, 'limits');
        process.env.COC_GITHUB_RATE_LIMIT_DIR = dir;
        try {
            const svc = service();
            await svc.addGitHubToken('ghp_pat');
            await svc.credentialsFor({ remoteUrl: 'https://github.com/a/b' });
            await svc.githubCredential('github.com', { remoteUrl: 'https://github.com/a/b' }, 'me');
            const aliases = fs.readdirSync(dir).filter(name => name.startsWith('alias.'));
            expect(aliases).toHaveLength(1);
            expect(aliases[0]).not.toContain('ghp_pat');
            expect(fs.readFileSync(path.join(dir, aliases[0]), 'utf8')).toMatch(/^[a-f0-9]{64}$/);
        } finally {
            if (previous === undefined) delete process.env.COC_GITHUB_RATE_LIMIT_DIR;
            else process.env.COC_GITHUB_RATE_LIMIT_DIR = previous;
        }
    });

    it('tells an ended sign-in from a secret store that is locked', async () => {
        const svc = service();
        await svc.addGitHubToken('ghp_pat');
        const token = vi.spyOn(svc.store.tokens, 'token');
        const remoteUrl = 'https://github.com/a/b';

        token.mockRejectedValue(new GitHubTokenError('StorageLocked'));
        await expect(svc.credentialsFor({ remoteUrl })).rejects.toThrow(/StorageLocked/);
        await svc.verifyGitHubAccounts();
        expect((await svc.list()).accounts[0].needsSignIn).toBeUndefined();

        token.mockRejectedValue(new GitHubTokenError('InteractionRequired'));
        await expect(svc.credentialsFor({ remoteUrl })).rejects.toBeInstanceOf(AccountNotSignedInError);
        await svc.verifyGitHubAccounts();
        expect((await svc.list()).accounts[0].needsSignIn).toBe(true);
    });

    it('keeps the account listed when its token cannot be deleted', async () => {
        const svc = service();
        const { id } = await svc.addGitHubToken('ghp_pat');
        vi.spyOn(svc.store.tokens, 'delete').mockRejectedValue(new AuthError('StorageLocked'));
        await expect(svc.remove(id)).rejects.toThrow(/StorageLocked/);
        expect((await svc.list()).accounts).toHaveLength(1);
    });

    it('uses the system secret store except on headless Linux or when told not to', () => {
        expect(usesSystemSecretStore({}, 'darwin')).toBe(true);
        expect(usesSystemSecretStore({}, 'win32')).toBe(true);
        expect(usesSystemSecretStore({}, 'linux')).toBe(false);
        expect(usesSystemSecretStore({ DISPLAY: ':0' }, 'linux')).toBe(true);
        expect(usesSystemSecretStore({ WAYLAND_DISPLAY: 'wayland-0' }, 'linux')).toBe(true);
        expect(usesSystemSecretStore({ COC_SECRET_STORE: 'file' }, 'darwin')).toBe(false);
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

    it('refuses to work with a damaged accounts file, and leaves it as it is', async () => {
        const file = path.join(dataDir, 'accounts.json');
        const context = { remoteUrl: 'https://github.com/a/b' };
        const changes: string[] = [];
        const svc = service();
        const stop = onAccountsChanged(dataDir, () => { changes.push('changed'); });
        for (const damaged of ['', '{"accounts":[{"id":', 'null', '[]', '{"accounts":{}}', '{"defaults":[]}']) {
            fs.writeFileSync(file, damaged);
            await expect(svc.credentialsFor(context), damaged).rejects.toThrow(AccountsFileError);
            await expect(svc.githubCredential('github.com', context)).rejects.toThrow(/accounts\.json in CoC's data folder is damaged/);
            await expect(svc.list()).rejects.toThrow(AccountsFileError);
            await expect(svc.addGitHubToken('ghp_pat')).rejects.toThrow(AccountsFileError);
            await expect(svc.setRules([])).rejects.toThrow(AccountsFileError);
            await expect(githubTokenFor(dataDir, context)).rejects.toThrow(AccountsFileError);
            expect(fs.readFileSync(file, 'utf8')).toBe(damaged);
        }
        fs.rmSync(file);
        fs.mkdirSync(file);
        await expect(svc.list()).rejects.toThrow(/can't be read \(EISDIR\)/);
        fs.rmdirSync(file);
        expect(changes.length).toBeGreaterThan(0);

        // Repaired: works again without a restart, and listeners hear of it.
        changes.length = 0;
        fs.writeFileSync(file, JSON.stringify({ accounts: [], defaults: { 'github.com': 'me' } }));
        await expect(svc.credentialsFor(context)).rejects.toThrow(AccountNotSignedInError);
        expect(changes).toEqual(['changed']);
        stop();
    });

    it('never asks az for the active account in place of the chosen one', async () => {
        fs.writeFileSync(path.join(dataDir, 'accounts.json'), JSON.stringify({
            accounts: [{ id: 'a', provider: 'ado', host: 'dev.azure.com', login: 'alice@contoso.test', source: 'azure-cli', addedAt: '' }],
            defaults: { 'dev.azure.com': 'alice@contoso.test' },
        }));
        await expect(service().credentialsFor({ remoteUrl: 'https://dev.azure.com/contoso/p/_git/r' })).rejects.toThrow(AccountNotSignedInError);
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
