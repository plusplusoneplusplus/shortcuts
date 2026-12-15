import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as os from 'os';
import * as path from 'path';
import { Code, ConnectError } from '@connectrpc/connect';
import {
    AccountBindingScope, AccountProvider, AccountSource, SettingService, createCocClient, createCocTransport,
} from '@plusplusoneplusplus/coc-api';
import { AccountsService } from '../../../src/server/accounts/accounts-service';
import { createRpcHandler } from '../../../src/server/rpc/rpc-handler';
import { registerSettingService } from '../../../src/server/rpc/setting-service';

describe('SettingService accounts RPCs', () => {
    let dataDir: string;
    let server: http.Server;
    let client: ReturnType<typeof createCocClient<typeof SettingService>>;

    beforeEach(async () => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-accounts-rpc-'));
        const accounts = new AccountsService(dataDir, {
            fetch: async () => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => ({ login: 'me' }) }),
            runAz: async () => JSON.stringify([{ id: 's', tenantId: 't', isDefault: true, user: { name: 'a@b.test', type: 'user' } }]),
            clientId: () => undefined,
            listGhAccounts: async () => [{ host: 'github.com', login: 'me' }],
            readGhToken: async () => 'gho_cli',
        });
        const handle = createRpcHandler(router => registerSettingService(router, {
            dataDir, accounts, runtimeConfig: { getSnapshot: () => ({}), updateConfig: async () => ({}), defaults: {} } as never,
        }));
        server = http.createServer((req, res) => { if (!handle(req, res)) { res.writeHead(404); res.end(); } });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        client = createCocClient(SettingService, createCocTransport({ baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }));
    });

    afterEach(async () => {
        await new Promise(resolve => server.close(resolve));
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    const code = (p: Promise<unknown>) => p.then(() => Code.Ok, e => ConnectError.from(e).code);

    it('adds, lists, binds, sets rules and removes accounts without exposing tokens', async () => {
        expect(await client.listAccounts({})).toMatchObject({ accounts: [], rules: [], bindings: [], githubSignIn: false });
        const added = await client.createAccount({ source: { case: 'githubToken', value: { token: 'ghp_secret', host: '' } } });
        expect(added.account).toMatchObject({ login: 'me', provider: AccountProvider.GITHUB, source: AccountSource.PAT });
        expect(await code(client.createAccount({ source: { case: 'githubToken', value: { token: ' ', host: '' } } }))).toBe(Code.InvalidArgument);
        expect((await client.listAccounts({ azureCli: true })).azureCliAccounts).toEqual([expect.objectContaining({ upn: 'a@b.test' })]);
        await client.createAccount({ source: { case: 'azureCli', value: { upn: 'a@b.test', tenant: 't' } } });

        const rules = await client.updateAccounts({ updateMask: { paths: ['rules'] }, rules: [{ pattern: 'github.com/acme', login: 'me' }] });
        expect(rules.rules).toEqual([expect.objectContaining({ pattern: 'github.com/acme', login: 'me' })]);
        expect(await code(client.updateAccounts({ updateMask: { paths: ['rules'] }, rules: [{ pattern: '', login: 'me' }] }))).toBe(Code.InvalidArgument);

        const bound = await client.updateAccounts({ updateMask: { paths: ['binding'] }, binding: { scope: AccountBindingScope.REPO, key: 'ws', host: 'github.com', login: 'me' } });
        expect(bound.bindings).toEqual([expect.objectContaining({ scope: AccountBindingScope.REPO, key: 'ws', host: 'github.com', login: 'me' })]);
        expect(await code(client.updateAccounts({ updateMask: { paths: ['binding'] }, binding: { key: 'ws' } }))).toBe(Code.InvalidArgument);
        expect(await code(client.updateAccounts({}))).toBe(Code.InvalidArgument);

        const list = await client.listAccounts({});
        expect(JSON.stringify(list.accounts, (_k, v) => typeof v === 'bigint' ? String(v) : v)).not.toContain('ghp_secret');
        expect(list.accounts.map(a => [a.id, a.isDefault])).toEqual([
            ['github:github.com:me', true],
            ['ado:dev.azure.com:a@b.test:t', true],
        ]);

        await client.updateAccounts({ updateMask: { paths: ['default_account_id'] }, defaultAccountId: 'ado:dev.azure.com:a@b.test:t' });
        expect(await code(client.updateAccounts({ updateMask: { paths: ['default_account_id'] }, defaultAccountId: 'nope' }))).toBe(Code.NotFound);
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

    it('requires a source', async () => {
        expect(await code(client.createAccount({}))).toBe(Code.InvalidArgument);
    });
});
