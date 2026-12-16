import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import * as fs from 'fs';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as os from 'os';
import * as path from 'path';
import { Code, ConnectError } from '@connectrpc/connect';
import {
    AccountBindingScope, AccountProvider, AccountSource, SettingScopeKind, SettingService, createCocClient, createCocTransport,
} from '@plusplusoneplusplus/coc-api';
import { fromJson, toJson, type JsonValue } from '@bufbuild/protobuf';
import { ValueSchema } from '@bufbuild/protobuf/wkt';
import { AccountsService } from '../../../src/server/accounts/accounts-service';
import { createRpcHandler } from '../../../src/server/rpc/rpc-handler';
import { registerSettingService } from '../../../src/server/rpc/setting-service';

describe('SettingService accounts RPCs', () => {
    let dataDir: string;
    let server: http.Server;
    let client: ReturnType<typeof createCocClient<typeof SettingService>>;
    let inspect: MockInstance;
    let githubReply: () => Promise<unknown>;

    beforeEach(async () => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-accounts-rpc-'));
        const accounts = new AccountsService(dataDir, {
            fetch: (async () => githubReply()) as never,
            runAz: async () => JSON.stringify([{ id: 's', tenantId: 't', isDefault: true, user: { name: 'a@b.test', type: 'user' } }]),
            clientId: () => undefined,
            listGhAccounts: async () => [{ host: 'github.com', login: 'me' }],
            readGhToken: async () => 'gho_cli',
        });
        githubReply = async () => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => ({ login: 'me' }) });
        inspect = vi.spyOn(accounts, 'inspectGitHubToken');
        const handle = createRpcHandler(router => registerSettingService(router, {
            dataDir, accounts, runtimeConfig: { getSnapshot: () => ({ config: {}, sources: {}, revision: 0 }), updateConfig: async () => ({}), defaults: {} } as never,
        }));
        server = http.createServer((req, res) => { if (!handle(req, res)) { res.writeHead(404); res.end(); } });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        client = createCocClient(SettingService, createCocTransport({ baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }));
    });

    afterEach(async () => {
        await new Promise(resolve => server.close(resolve));
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    const v = (json: JsonValue) => fromJson(ValueSchema, json);
    const code = (p: Promise<unknown>) => p.then(() => Code.Ok, e => ConnectError.from(e).code);

    it('adds, lists, binds (as settings), sets rules (as a setting) and removes accounts without exposing tokens', async () => {
        expect(await client.listAccounts({})).toMatchObject({ accounts: [], rules: [], bindings: [], githubSignIn: false });
        const added = await client.createAccount({ source: { case: 'githubToken', value: { token: 'ghp_secret', host: '' } } });
        expect(added.account).toMatchObject({ login: 'me', provider: AccountProvider.GITHUB, source: AccountSource.PAT });
        expect(await code(client.createAccount({ source: { case: 'githubToken', value: { token: ' ', host: '' } } }))).toBe(Code.InvalidArgument);
        expect((await client.listAccounts({ azureCli: true })).azureCliAccounts).toEqual([expect.objectContaining({ upn: 'a@b.test' })]);
        await client.createAccount({ source: { case: 'azureCli', value: { upn: 'a@b.test', tenant: 't' } } });

        const server = { kind: SettingScopeKind.SERVER };
        const rules = await client.updateSettings({ scope: server, values: { 'accounts.rules': v([{ pattern: 'github.com/acme', login: 'me' }]) } });
        expect(toJson(ValueSchema, rules.values['accounts.rules']!)).toEqual([{ pattern: 'github.com/acme', login: 'me' }]);
        expect((await client.listAccounts({})).rules).toEqual([expect.objectContaining({ pattern: 'github.com/acme', login: 'me' })]);
        expect(await code(client.updateSettings({ scope: server, values: { 'accounts.rules': v([{ pattern: '', login: 'me' }]) } }))).toBe(Code.InvalidArgument);
        expect(await code(client.updateSettings({ scope: server, values: { 'accounts.rules': v('nope') } }))).toBe(Code.InvalidArgument);

        const ws = { kind: SettingScopeKind.WORKSPACE, id: 'ws' };
        const bound = await client.updateSettings({ scope: ws, values: { 'accounts.bindings.github.com': v('me') } });
        expect(toJson(ValueSchema, bound.values['accounts.bindings.github.com']!)).toBe('me');
        expect((await client.listAccounts({})).bindings).toEqual([expect.objectContaining({ scope: AccountBindingScope.REPO, key: 'ws', host: 'github.com', login: 'me' })]);
        expect(await code(client.updateSettings({ scope: { kind: SettingScopeKind.WORKSPACE }, values: { 'accounts.bindings.github.com': v('me') } }))).toBe(Code.InvalidArgument);
        await client.updateSettings({ scope: ws, removeKeys: ['accounts.bindings.github.com'] });
        expect((await client.listAccounts({})).bindings).toEqual([]);
        await client.updateSettings({ scope: { kind: SettingScopeKind.PROJECT, id: 'p' }, values: { 'accounts.bindings.github.com': v('me') } });
        expect((await client.listAccounts({})).bindings).toEqual([expect.objectContaining({ scope: AccountBindingScope.PROJECT, key: 'p' })]);

        const list = await client.listAccounts({});
        expect(JSON.stringify(list.accounts, (_k, v) => typeof v === 'bigint' ? String(v) : v)).not.toContain('ghp_secret');
        expect(list.accounts.map(a => [a.id, a.isDefault])).toEqual([
            ['github:github.com:me', true],
            ['ado:dev.azure.com:a@b.test:t', true],
        ]);

        const isDefault = (id: string) => ({ account: { id, isDefault: true }, updateMask: { paths: ['is_default'] } });
        expect((await client.updateAccount(isDefault('ado:dev.azure.com:a@b.test:t'))).account).toMatchObject({ id: 'ado:dev.azure.com:a@b.test:t', isDefault: true });
        expect(await code(client.updateAccount(isDefault('nope')))).toBe(Code.NotFound);
        expect(await code(client.updateAccount({ account: { id: 'github:github.com:me' }, updateMask: { paths: ['is_default'] } }))).toBe(Code.InvalidArgument);
        expect(await code(client.updateAccount({ account: { id: 'github:github.com:me', isDefault: true } }))).toBe(Code.InvalidArgument);
        await client.deleteAccount({ id: 'github:github.com:me' });
        expect(await code(client.deleteAccount({ id: 'unknown' }))).toBe(Code.NotFound);
        expect(await code(client.getAccountSignIn({ id: 'nope' }))).toBe(Code.NotFound);
        expect(await code(client.deleteAccountSignIn({ id: 'nope' }))).toBe(Code.NotFound);
    });

    it('explains that GitHub sign-in is not set up', async () => {
        const error = await client.createAccount({ source: { case: 'githubSignIn', value: { host: '' } } }).catch(e => ConnectError.from(e));
        expect(error.code).toBe(Code.Unavailable);
        expect(error.rawMessage).toMatch(/COC_GITHUB_CLIENT_ID/);
    });

    it('imports GitHub CLI sign-ins without returning tokens', async () => {
        const res = await client.createAccount({ source: { case: 'githubCliImport', value: {} } });
        expect(res.imported).toEqual([expect.objectContaining({ login: 'me', source: AccountSource.GH_CLI })]);
        expect(res.failed).toEqual([]);
        expect(JSON.stringify(res, (_k, v) => typeof v === 'bigint' ? String(v) : v)).not.toContain('gho_cli');
    });

    it('lists without creating an account from the old providers.json token, and imports it on request', async () => {
        fs.writeFileSync(path.join(dataDir, 'providers.json'), JSON.stringify({ providers: { github: { token: 'ghp_old' } } }));
        expect(await client.listAccounts({})).toMatchObject({ accounts: [], legacyGithubToken: true });
        expect(await client.listAccounts({ verify: true })).toMatchObject({ accounts: [], legacyGithubToken: true });
        expect(fs.existsSync(path.join(dataDir, 'accounts.json'))).toBe(false);

        const res = await client.createAccount({ source: { case: 'githubLegacyImport', value: {} } });
        expect(res.account).toMatchObject({ login: 'me', source: AccountSource.PAT });
        expect(res.access?.tokenKind).toBe('classic');
        expect(JSON.stringify(res, (_k, v) => typeof v === 'bigint' ? String(v) : v)).not.toContain('ghp_old');
        expect(await client.listAccounts({})).toMatchObject({ legacyGithubToken: false });
        expect(await code(client.createAccount({ source: { case: 'githubLegacyImport', value: {} } }))).toBe(Code.FailedPrecondition);
    });

    it('does not offer the old token when none is stored', async () => {
        expect(await client.listAccounts({})).toMatchObject({ legacyGithubToken: false });
        expect(await code(client.createAccount({ source: { case: 'githubLegacyImport', value: {} } }))).toBe(Code.FailedPrecondition);
    });

    describe('CheckAccountAccess', () => {
        const ok = (scopes: string) => ({ ok: true, status: 200, headers: { get: () => scopes }, json: async () => ({ login: 'me' }) });
        const add = async () => (await client.createAccount({ source: { case: 'githubToken', value: { token: 'ghp_secret', host: '' } } })).account!;

        it('asks GitHub on request only, reads the scopes now, saves nothing and never returns the token', async () => {
            const account = await add();
            const before = fs.readFileSync(path.join(dataDir, 'accounts.json'), 'utf8');
            inspect.mockClear();
            await client.listAccounts({});
            await client.listAccounts({ verify: false });
            expect(inspect).not.toHaveBeenCalled();

            githubReply = async () => ok('public_repo');
            const res = await client.checkAccountAccess({ id: account.id });
            expect(res.access).toMatchObject({ tokenKind: 'classic', scopes: ['public_repo'] });
            expect(res.access?.warnings.join(' ')).toContain('repo');
            expect(JSON.stringify(res, (_k, v) => typeof v === 'bigint' ? String(v) : v)).not.toContain('ghp_secret');
            expect(fs.readFileSync(path.join(dataDir, 'accounts.json'), 'utf8')).toBe(before);
            expect(await code(client.checkAccountAccess({ id: 'github:github.com:nobody' }))).toBe(Code.NotFound);
        });

        it('says plainly that GitHub refuses the token (401)', async () => {
            const account = await add();
            githubReply = async () => ({ ok: false, status: 401, headers: { get: () => null }, json: async () => ({}) });
            const error = await client.checkAccountAccess({ id: account.id }).catch(e => ConnectError.from(e));
            expect(error).toMatchObject({ code: Code.FailedPrecondition, rawMessage: 'GitHub no longer accepts this token. Add a new one.' });
        });

        it('says GitHub could not be reached on a network failure, not that the token is bad', async () => {
            const account = await add();
            githubReply = async () => { throw new TypeError('fetch failed'); };
            const error = await client.checkAccountAccess({ id: account.id }).catch(e => ConnectError.from(e));
            expect(error).toMatchObject({ code: Code.Unavailable });
            expect(error.rawMessage).toContain('GitHub could not be reached');
            expect(error.rawMessage).not.toContain('token');
        });
    });

    it('requires a source', async () => {
        expect(await code(client.createAccount({}))).toBe(Code.InvalidArgument);
    });
});
