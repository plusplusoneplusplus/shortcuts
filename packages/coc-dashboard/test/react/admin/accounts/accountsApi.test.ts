import { describe, expect, it, vi } from 'vitest';

vi.unmock('../../../../src/react/admin/accounts/accountsApi');
const { accountsApi } = await import('../../../../src/react/admin/accounts/accountsApi');

type Call = { url: string; body: any };

function fakeClient(answer: (call: Call) => unknown) {
    const calls: Call[] = [];
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
        const raw = init?.body;
        const text = typeof raw === 'string' ? raw : raw ? new TextDecoder().decode(raw as Uint8Array) : '';
        const call = { url: String(url), body: text ? JSON.parse(text) : undefined };
        calls.push(call);
        return new Response(JSON.stringify(answer(call)), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
    return { client: { options: { baseUrl: 'https://owner.test', apiBasePath: '/api', fetch } } as any, calls };
}

const me = { id: 'github:github.com:me', provider: 'ACCOUNT_PROVIDER_GITHUB', host: 'github.com', login: 'me', source: 'ACCOUNT_SOURCE_PAT', isDefault: true };

describe('accountsApi over SettingService', () => {
    it('lists accounts in the view shapes the page uses', async () => {
        const { client, calls } = fakeClient(() => ({
            accounts: [me, { id: 'ado:a@b:t', provider: 'ACCOUNT_PROVIDER_ADO', host: 'dev.azure.com', login: 'a@b', source: 'ACCOUNT_SOURCE_AZURE_CLI', tenant: 't', needsSignIn: true }],
            rules: [{ pattern: 'github.com/acme', login: 'me' }],
            bindings: [{ scope: 'ACCOUNT_BINDING_SCOPE_PROJECT', key: 'p1', host: 'github.com', login: 'me' }],
            githubSignIn: true,
            legacyGithubToken: true,
        }));
        expect(await accountsApi(client).list()).toEqual({
            accounts: [
                { id: me.id, provider: 'github', host: 'github.com', login: 'me', source: 'pat', isDefault: true },
                { id: 'ado:a@b:t', provider: 'ado', host: 'dev.azure.com', login: 'a@b', source: 'azure-cli', tenant: 't', needsSignIn: true, isDefault: false },
            ],
            rules: [{ pattern: 'github.com/acme', login: 'me' }],
            bindings: [{ scope: 'project', key: 'p1', host: 'github.com', login: 'me' }],
            githubSignIn: true,
            legacyGithubToken: true,
        });
        expect(calls[0].url).toBe('https://owner.test/rpc/coc.v1.SettingService/ListAccounts');
    });

    it('adds a token, starts and reads a sign-in, and reads the Azure CLI accounts', async () => {
        const { client, calls } = fakeClient(call => {
            if (call.url.endsWith('/CreateAccount') && call.body.githubToken) {return { account: me };}
            if (call.url.endsWith('/CreateAccount')) {return { signIn: { id: 's1', provider: 'ACCOUNT_PROVIDER_GITHUB', host: 'github.com', state: 'ACCOUNT_SIGN_IN_STATE_WAITING', userCode: 'AB-12', verificationUri: 'https://github.com/login/device', expiresAt: '99' } };}
            if (call.url.endsWith('/GetAccountSignIn')) {return { signIn: { id: 's1', provider: 'ACCOUNT_PROVIDER_GITHUB', host: 'github.com', state: 'ACCOUNT_SIGN_IN_STATE_DONE', account: me } };}
            return { azureCliError: 'Could not run the Azure CLI: missing' };
        });
        const api = accountsApi(client);
        expect(await api.addGitHubToken('ghp_x')).toMatchObject({ login: 'me', source: 'pat' });
        expect(calls[0].body).toEqual({ githubToken: { token: 'ghp_x' } });
        expect(await api.startGitHubSignIn('ghe.test')).toEqual({
            id: 's1', provider: 'github', host: 'github.com', status: { state: 'waiting', userCode: 'AB-12', verificationUri: 'https://github.com/login/device', expiresAt: 99 },
        });
        expect(calls[1].body).toEqual({ githubSignIn: { host: 'ghe.test' } });
        expect((await api.getSignIn('s1')).status).toMatchObject({ state: 'done', account: { login: 'me' } });
        expect(await api.listAzureCliAccounts()).toEqual({ accounts: [], error: 'Could not run the Azure CLI: missing' });
        expect(calls[3].body).toEqual({ azureCli: true });
    });

    it('writes rules and a binding as settings and the default through UpdateAccount', async () => {
        const { client, calls } = fakeClient(() => ({ accounts: [], rules: [], bindings: [], githubSignIn: false }));
        const api = accountsApi(client);
        await api.setRules([{ pattern: 'github.com/acme', login: 'me' }]);
        await api.setBinding({ scope: 'repo', key: 'ws', host: 'github.com', login: null });
        await api.setDefault('github:github.com:me');
        await api.setBinding({ scope: 'project', key: 'p1', host: 'github.com', login: 'me' });
        const writes = calls.filter(c => !c.url.endsWith('/ListAccounts'));
        expect(writes.map(c => [c.url.split('/').pop(), c.body])).toEqual([
            ['UpdateSettings', { scope: { kind: 'SETTING_SCOPE_KIND_SERVER' }, values: { 'accounts.rules': [{ pattern: 'github.com/acme', login: 'me' }] } }],
            ['UpdateSettings', { scope: { kind: 'SETTING_SCOPE_KIND_WORKSPACE', id: 'ws' }, removeKeys: ['accounts.bindings.github.com'] }],
            ['UpdateAccount', { account: { id: 'github:github.com:me', isDefault: true }, updateMask: 'isDefault' }],
            ['UpdateSettings', { scope: { kind: 'SETTING_SCOPE_KIND_PROJECT', id: 'p1' }, values: { 'accounts.bindings.github.com': 'me' } }],
        ]);
        expect(calls.filter(c => c.url.endsWith('/ListAccounts'))).toHaveLength(4);
    });
});
