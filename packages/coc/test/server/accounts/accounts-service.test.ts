import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AccountsFileError, GitHubTokenError } from '@plusplusoneplusplus/coc-native';
import { AccountNotSignedInError, AccountsService } from '../../../src/server/accounts/accounts-service';
import { onAccountsChanged } from '../../../src/server/accounts/accounts-store';
import { usesSystemSecretStore } from '../../../src/server/accounts/github-tokens';

const github = (login: string) => ({ id: `github:github.com:${login}`, provider: 'github', host: 'github.com', login, source: 'pat', addedAt: '' });
const azure = (login: string, tenant: string) => ({ id: login, provider: 'ado', host: 'dev.azure.com', login, tenant, subscription: `sub-${tenant}`, source: 'azure-cli', addedAt: '' });

describe('AccountsService', () => {
    let dataDir: string;

    beforeEach(() => { dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-accounts-')); });
    afterEach(() => fs.rmSync(dataDir, { recursive: true, force: true }));

    const service = () => new AccountsService(dataDir);
    /** The files as coc-server leaves them. */
    const save = (file: object, tokens: Record<string, string> = {}) => {
        fs.writeFileSync(path.join(dataDir, 'accounts.json'), JSON.stringify({ version: 1, accounts: [], defaults: {}, rules: [], bindings: [], ...file }));
        fs.writeFileSync(path.join(dataDir, 'accounts-secrets.json'), JSON.stringify(tokens), { mode: 0o600 });
    };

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

    it('tells an ended sign-in from a secret store that is locked', async () => {
        save({ accounts: [github('me')], defaults: { 'github.com': 'me' } });
        const svc = service();
        const token = vi.spyOn(svc.store.tokens, 'token');
        const remoteUrl = 'https://github.com/a/b';
        token.mockRejectedValue(new GitHubTokenError('StorageLocked'));
        await expect(svc.credentialsFor({ remoteUrl })).rejects.toThrow(/StorageLocked/);
        token.mockRejectedValue(new GitHubTokenError('InteractionRequired'));
        await expect(svc.credentialsFor({ remoteUrl })).rejects.toBeInstanceOf(AccountNotSignedInError);
    });

    it('uses the system secret store except on headless Linux or when told not to', () => {
        expect(usesSystemSecretStore({}, 'darwin')).toBe(true);
        expect(usesSystemSecretStore({}, 'win32')).toBe(true);
        expect(usesSystemSecretStore({}, 'linux')).toBe(false);
        expect(usesSystemSecretStore({ DISPLAY: ':0' }, 'linux')).toBe(true);
        expect(usesSystemSecretStore({ WAYLAND_DISPLAY: 'wayland-0' }, 'linux')).toBe(true);
        expect(usesSystemSecretStore({ COC_SECRET_STORE: 'file' }, 'darwin')).toBe(false);
    });

    it('picks credentials by repo binding, rule and default', async () => {
        const accounts = { accounts: [github('me'), github('work-login')], defaults: { 'github.com': 'me' } };
        const tokens = { 'github:github.com:me': 'ghp_pat', 'github:github.com:work-login': 'gho_work' };
        const rules = [{ pattern: 'github.com/microsoft/*', login: 'work-login' }];
        const bindings = [{ scope: 'repo', key: 'ws-1', host: 'github.com', login: 'me' }];
        const context = { remoteUrl: 'https://github.com/microsoft/vscode', repoId: 'ws-1' };
        const svc = service();
        save(accounts, tokens);
        expect(await svc.credentialsFor(context)).toMatchObject({ githubToken: 'ghp_pat' });
        save({ ...accounts, rules }, tokens);
        expect(await svc.credentialsFor(context)).toMatchObject({ githubToken: 'gho_work' });
        save({ ...accounts, rules, bindings }, tokens);
        expect(await svc.credentialsFor(context)).toMatchObject({ githubToken: 'ghp_pat' });
        save({ ...accounts, accounts: [github('me')], rules }, tokens);
        await expect(svc.credentialsFor(context)).rejects.toBeInstanceOf(AccountNotSignedInError);
    });

    it('returns no credentials when nothing is configured for the host', async () => {
        expect(await service().credentialsFor({ remoteUrl: 'https://github.com/a/b' })).toEqual({});
    });

    it('refuses to work with a damaged accounts file', async () => {
        const file = path.join(dataDir, 'accounts.json');
        const context = { remoteUrl: 'https://github.com/a/b' };
        const changes: string[] = [];
        const svc = service();
        const stop = onAccountsChanged(dataDir, () => { changes.push('changed'); });
        for (const damaged of ['', '{"accounts":[{"id":', 'null', '[]', '{"accounts":{}}', '{"defaults":[]}']) {
            fs.writeFileSync(file, damaged);
            await expect(svc.credentialsFor(context), damaged).rejects.toThrow(AccountsFileError);
            await expect(svc.githubCredential('github.com', context)).rejects.toThrow(/accounts\.json in CoC's data folder is damaged/);
        }
        fs.rmSync(file);
        fs.mkdirSync(file);
        await expect(svc.credentialsFor(context)).rejects.toThrow(/can't be read \(EISDIR\)/);
        fs.rmdirSync(file);
        expect(changes).toEqual(['changed']);

        // Repaired: works again without a restart, and listeners hear of it.
        fs.writeFileSync(file, JSON.stringify({ accounts: [], defaults: { 'github.com': 'me' } }));
        await expect(svc.credentialsFor(context)).rejects.toThrow(AccountNotSignedInError);
        expect(changes).toEqual(['changed', 'changed']);
        stop();
    });

    it('never asks az for the active account in place of the chosen one', async () => {
        fs.writeFileSync(path.join(dataDir, 'accounts.json'), JSON.stringify({
            accounts: [{ id: 'a', provider: 'ado', host: 'dev.azure.com', login: 'alice@contoso.test', source: 'azure-cli', addedAt: '' }],
            defaults: { 'dev.azure.com': 'alice@contoso.test' },
        }));
        await expect(service().credentialsFor({ remoteUrl: 'https://dev.azure.com/contoso/p/_git/r' })).rejects.toThrow(AccountNotSignedInError);
    });

    it('names the Azure CLI account of each org', async () => {
        save({
            accounts: [azure('alice@contoso.test', 'a'), azure('bob@fabrikam.test', 'b')],
            defaults: { 'dev.azure.com': 'alice@contoso.test' }, rules: [{ pattern: 'fabrikam.visualstudio.com', login: 'bob@fabrikam.test' }],
        });
        expect(await service().credentialsFor({ remoteUrl: 'https://dev.azure.com/contoso/p/_git/r' }))
            .toMatchObject({ adoAccount: { upn: 'alice@contoso.test', tenant: 'a', subscription: 'sub-a' } });
        expect(await service().credentialsFor({ remoteUrl: 'https://fabrikam.visualstudio.com/p/_git/r' }))
            .toMatchObject({ adoAccount: { upn: 'bob@fabrikam.test', tenant: 'b', subscription: 'sub-b' } });
    });
});
