/**
 * Connected accounts over SettingService (ListAccounts ... DeleteAccount; rules and bindings are settings), aimed at
 * the server the given `CocClient` reaches. The server never returns tokens; these view shapes mirror
 * `coc/src/server/accounts`.
 */

import { fromJson } from '@bufbuild/protobuf';
import { ValueSchema } from '@bufbuild/protobuf/wkt';
import {
    AccountBindingScope, AccountProvider, AccountSignInState, AccountSource, SettingScopeKind, SettingService,
    TokenPushState, type Account, type AccountAccess, type AccountSignIn,
} from '@plusplusoneplusplus/coc-api';
import type { CocClient } from '../../api/coc-client';
import { createRpcClient } from '../../api/rpc';
import { tr } from '../../../i18n';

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
    /** An old providers.json GitHub token can be imported with a click (listing never imports it). */
    legacyGithubToken: boolean;
}

/** What a GitHub token can do, as far as GitHub tells. Warnings never block. */
export interface TokenAccessView {
    tokenKind: string;
    scopes: string[];
    /** Fine-grained token: GitHub checks access per repository. */
    perRepository: boolean;
    warnings: string[];
    repos: Array<{ repo: string; push: 'can-push' | 'read-only' | 'unknown' }>;
}

export type SignInStatus =
    | { state: 'starting' }
    | { state: 'waiting'; userCode: string; verificationUri: string; expiresAt: number }
    | { state: 'done'; account: ConnectedAccountView }
    | { state: 'failed'; error: string };

export interface SignInSession { id: string; provider: 'github' | 'ado'; host: string; status: SignInStatus }

export interface AzureCliAccountView { upn: string; tenant: string; subscription: string; label?: string; isActive: boolean }

const PROVIDER = { [AccountProvider.ADO]: 'ado' } as Partial<Record<AccountProvider, 'ado'>>;
const SOURCE: Partial<Record<AccountSource, ConnectedAccountView['source']>> = {
    [AccountSource.OAUTH]: 'oauth', [AccountSource.PAT]: 'pat', [AccountSource.GH_CLI]: 'gh-cli', [AccountSource.AZURE_CLI]: 'azure-cli',
};

function toView(a: Account): ConnectedAccountView {
    return {
        id: a.id, provider: PROVIDER[a.provider] ?? 'github', host: a.host, login: a.login,
        ...(a.displayName ? { displayName: a.displayName } : {}),
        ...(a.avatarUrl ? { avatarUrl: a.avatarUrl } : {}),
        source: SOURCE[a.source] ?? 'pat',
        ...(a.tenant ? { tenant: a.tenant } : {}),
        ...(a.scopes.length ? { scopes: [...a.scopes] } : {}),
        ...(a.needsSignIn ? { needsSignIn: true } : {}),
        isDefault: a.isDefault,
    };
}

function toSession(s: AccountSignIn | undefined): SignInSession {
    if (!s) {throw new Error(tr('admin.theServerDidNotAnswerA'));}
    const status: SignInStatus = s.state === AccountSignInState.WAITING
        ? { state: 'waiting', userCode: s.userCode, verificationUri: s.verificationUri, expiresAt: Number(s.expiresAt) }
        : s.state === AccountSignInState.DONE && s.account ? { state: 'done', account: toView(s.account) }
            : s.state === AccountSignInState.FAILED ? { state: 'failed', error: s.error } : { state: 'starting' };
    return { id: s.id, provider: PROVIDER[s.provider] ?? 'github', host: s.host, status };
}

function toState(r: { accounts: Account[]; rules: Array<{ pattern: string; login: string }>; bindings: Array<{ scope: AccountBindingScope; key: string; host: string; login: string }>; githubSignIn: boolean; legacyGithubToken?: boolean }): AccountsState {
    return {
        accounts: r.accounts.map(toView),
        rules: r.rules.map(x => ({ pattern: x.pattern, login: x.login })),
        bindings: r.bindings.map(b => ({ scope: b.scope === AccountBindingScope.PROJECT ? 'project' : 'repo', key: b.key, host: b.host, login: b.login })),
        githubSignIn: r.githubSignIn,
        legacyGithubToken: r.legacyGithubToken === true,
    };
}

const PUSH: Partial<Record<TokenPushState, TokenAccessView['repos'][number]['push']>> = {
    [TokenPushState.CAN_PUSH]: 'can-push', [TokenPushState.READ_ONLY]: 'read-only',
};

function toAccess(a: AccountAccess | undefined): TokenAccessView | undefined {
    if (!a) {return undefined;}
    return {
        tokenKind: a.tokenKind, scopes: [...a.scopes], perRepository: a.perRepository, warnings: [...a.warnings],
        repos: a.repos.map(r => ({ repo: r.repo, push: PUSH[r.push] ?? 'unknown' })),
    };
}

const mask = (...paths: string[]) => ({ paths });

export function accountsApi(client: Pick<CocClient, 'options'>) {
    const { baseUrl, apiBasePath, fetch: clientFetch } = client.options;
    const rpc = createRpcClient(SettingService, { apiBase: `${baseUrl ?? ''}${apiBasePath ?? '/api'}`, fetch: clientFetch });
    const account = async (source: Parameters<typeof rpc.createAccount>[0]['source']) => {
        const answer = await rpc.createAccount({ source });
        if (!answer.account) {throw new Error(tr('admin.theServerDidNotAnswerAn'));}
        return toView(answer.account);
    };
    const withAccess = async (source: Parameters<typeof rpc.createAccount>[0]['source']) => {
        const answer = await rpc.createAccount({ source });
        if (!answer.account) {throw new Error(tr('admin.theServerDidNotAnswerAn'));}
        return { account: toView(answer.account), access: toAccess(answer.access) };
    };
    const signIn = async (source: Parameters<typeof rpc.createAccount>[0]['source']) => toSession((await rpc.createAccount({ source })).signIn);
    return {
        list: async () => toState(await rpc.listAccounts({})),
        startGitHubSignIn: (host?: string) => signIn({ case: 'githubSignIn', value: { host: host ?? '' } }),
        addGitHubToken: (token: string, host?: string) => account({ case: 'githubToken', value: { token, host: host ?? '' } }),
        /** Same as `addGitHubToken`, with what the token can do. */
        addGitHubTokenChecked: (token: string, host?: string) => withAccess({ case: 'githubToken', value: { token, host: host ?? '' } }),
        /** What a connected account's token can do; the server reads the token by id. */
        checkGitHubAccount: async (id: string) => toAccess((await rpc.checkAccountAccess({ id })).access),
        /** Turns the old providers.json token into an account, on a click. */
        importLegacyGitHubToken: () => withAccess({ case: 'githubLegacyImport', value: {} }),
        importGitHubCli: async () => {
            const answer = await rpc.createAccount({ source: { case: 'githubCliImport', value: {} } });
            return { imported: answer.imported.map(toView), failed: answer.failed.map(f => ({ host: f.host, login: f.login, error: f.error })) };
        },
        listAzureCliAccounts: async () => {
            const answer = await rpc.listAccounts({ azureCli: true });
            const accounts: AzureCliAccountView[] = answer.azureCliAccounts.map(a => ({
                upn: a.upn, tenant: a.tenant, subscription: a.subscription, ...(a.label ? { label: a.label } : {}), isActive: a.isActive,
            }));
            return answer.azureCliError ? { accounts, error: answer.azureCliError } : { accounts };
        },
        addAzureCliAccount: (upn: string, tenant: string) => account({ case: 'azureCli', value: { upn, tenant } }),
        startAzureCliSignIn: () => signIn({ case: 'azureCliSignIn', value: {} }),
        getSignIn: async (id: string) => toSession((await rpc.getAccountSignIn({ id })).signIn),
        cancelSignIn: async (id: string) => { await rpc.deleteAccountSignIn({ id }); },
        verify: async () => toState(await rpc.listAccounts({ verify: true })),
        /** Rules are the SERVER setting "accounts.rules". */
        setRules: async (rules: AccountRuleView[]) => {
            await rpc.updateSettings({ scope: { kind: SettingScopeKind.SERVER }, values: { 'accounts.rules': fromJson(ValueSchema, rules.map(r => ({ pattern: r.pattern, login: r.login }))) } });
            return toState(await rpc.listAccounts({}));
        },
        /** A binding is the repo's or project's "accounts.bindings.<host>" setting; a null login clears it. */
        setBinding: async (binding: { scope: 'repo' | 'project'; key: string; host: string; login: string | null }) => {
            const scope = { kind: binding.scope === 'project' ? SettingScopeKind.PROJECT : SettingScopeKind.WORKSPACE, id: binding.key };
            const key = `accounts.bindings.${binding.host}`;
            await rpc.updateSettings(binding.login ? { scope, values: { [key]: fromJson(ValueSchema, binding.login) } } : { scope, removeKeys: [key] });
            return toState(await rpc.listAccounts({}));
        },
        setDefault: async (id: string) => {
            await rpc.updateAccount({ account: { id, isDefault: true }, updateMask: mask('is_default') });
            return toState(await rpc.listAccounts({}));
        },
        remove: async (id: string) => { await rpc.deleteAccount({ id }); },
    };
}

export type AccountsApi = ReturnType<typeof accountsApi>;
