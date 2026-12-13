/**
 * Connected accounts API client (`/api/accounts`). The server never returns
 * tokens; these shapes mirror `coc/src/server/accounts`.
 */

import type { CocClient } from '@plusplusoneplusplus/coc-client';

export interface ConnectedAccountView {
    id: string;
    provider: 'github' | 'ado';
    host: string;
    login: string;
    displayName?: string;
    avatarUrl?: string;
    source: 'oauth' | 'pat' | 'gh-cli' | 'azure-cli';
    tenant?: string;
    scopes?: string[];
    needsSignIn?: boolean;
    isDefault: boolean;
}

export interface AccountRuleView { pattern: string; login: string }
export interface AccountBindingView { scope: 'repo' | 'project'; key: string; host: string; login: string }

export interface AccountsState {
    accounts: ConnectedAccountView[];
    rules: AccountRuleView[];
    bindings: AccountBindingView[];
    /** False when the server has no GitHub OAuth App client id (tokens still work). */
    githubSignIn: boolean;
}

export type SignInStatus =
    | { state: 'starting' }
    | { state: 'waiting'; userCode: string; verificationUri: string; expiresAt: number }
    | { state: 'done'; account: ConnectedAccountView }
    | { state: 'failed'; error: string };

export interface SignInSession { id: string; provider: 'github' | 'ado'; host: string; status: SignInStatus }

export interface AzureCliAccountView { upn: string; tenant: string; subscription: string; label?: string; isActive: boolean }

const enc = encodeURIComponent;

export function accountsApi(client: CocClient) {
    return {
        list: () => client.request<AccountsState>('/accounts'),
        startGitHubSignIn: (host?: string) => client.request<SignInSession>('/accounts/github/sign-in', { method: 'POST', body: host ? { host } : {} }),
        addGitHubToken: (token: string, host?: string) => client.request<ConnectedAccountView>('/accounts/github/token', { method: 'POST', body: { token, host } }),
        importGitHubCli: () => client.request<{ imported: ConnectedAccountView[]; failed: Array<{ host: string; login: string; error: string }> }>(
            '/accounts/github/import-gh-cli', { method: 'POST', body: {} }),
        listAzureCliAccounts: () => client.request<{ accounts: AzureCliAccountView[]; error?: string }>('/accounts/ado/cli-accounts'),
        addAzureCliAccount: (upn: string, tenant: string) => client.request<ConnectedAccountView>('/accounts/ado', { method: 'POST', body: { upn, tenant } }),
        startAzureCliSignIn: () => client.request<SignInSession>('/accounts/ado/sign-in', { method: 'POST', body: {} }),
        getSignIn: (id: string) => client.request<SignInSession>(`/accounts/sign-in/${enc(id)}`),
        cancelSignIn: (id: string) => client.request<void>(`/accounts/sign-in/${enc(id)}`, { method: 'DELETE' }),
        verify: () => client.request<AccountsState>('/accounts/verify', { method: 'POST', body: {} }),
        setRules: (rules: AccountRuleView[]) => client.request<AccountsState>('/accounts/rules', { method: 'PUT', body: { rules } }),
        setBinding: (binding: { scope: 'repo' | 'project'; key: string; host: string; login: string | null }) =>
            client.request<AccountsState>('/accounts/bindings', { method: 'PUT', body: binding }),
        setDefault: (id: string) => client.request<AccountsState>(`/accounts/${enc(id)}/default`, { method: 'POST', body: {} }),
        remove: (id: string) => client.request<void>(`/accounts/${enc(id)}`, { method: 'DELETE' }),
    };
}

export type AccountsApi = ReturnType<typeof accountsApi>;
