import { vi } from 'vitest';

// Connected accounts go over SettingService (admin/accounts/accountsApi).
// Component tests fake the old `/accounts` REST wire on the client they hand
// in (`client.request(path, { method, body })`); route `accountsApi(client)`
// for such a client (one without `options`) to those paths. Tests of
// accountsApi itself call `vi.unmock` on this module.
vi.mock('../../src/react/admin/accounts/accountsApi', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/react/admin/accounts/accountsApi')>();
    type Client = { options?: unknown; request?: <T>(path: string, init?: { method?: string; body?: unknown }) => Promise<T> };
    const enc = encodeURIComponent;
    return {
        ...actual,
        accountsApi: ((client: Client) => {
            if (client.options || typeof client.request !== 'function') {return actual.accountsApi(client as never);}
            const r = client.request.bind(client);
            return {
                list: () => r('/accounts'),
                startGitHubSignIn: (host?: string) => r('/accounts/github/sign-in', { method: 'POST', body: host ? { host } : {} }),
                addGitHubToken: (token: string, host?: string) => r('/accounts/github/token', { method: 'POST', body: { token, host } }),
                importGitHubCli: () => r('/accounts/github/import-gh-cli', { method: 'POST', body: {} }),
                listAzureCliAccounts: () => r('/accounts/ado/cli-accounts'),
                addAzureCliAccount: (upn: string, tenant: string) => r('/accounts/ado', { method: 'POST', body: { upn, tenant } }),
                startAzureCliSignIn: () => r('/accounts/ado/sign-in', { method: 'POST', body: {} }),
                getSignIn: (id: string) => r(`/accounts/sign-in/${enc(id)}`),
                cancelSignIn: (id: string) => r(`/accounts/sign-in/${enc(id)}`, { method: 'DELETE' }),
                verify: () => r('/accounts/verify', { method: 'POST', body: {} }),
                setRules: (rules: unknown) => r('/accounts/rules', { method: 'PUT', body: { rules } }),
                setBinding: (binding: unknown) => r('/accounts/bindings', { method: 'PUT', body: binding }),
                setDefault: (id: string) => r(`/accounts/${enc(id)}/default`, { method: 'POST', body: {} }),
                remove: (id: string) => r(`/accounts/${enc(id)}`, { method: 'DELETE' }),
            };
        }) as unknown as typeof actual.accountsApi,
    };
});
