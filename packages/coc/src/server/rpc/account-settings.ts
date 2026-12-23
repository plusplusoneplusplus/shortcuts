/**
 * SettingService account RPCs (ListAccounts ... DeleteAccount) over the
 * server's AccountsService. Tokens never leave the server. Rules and
 * bindings are written as settings (`setting-keys.ts`).
 */

import { create } from '@bufbuild/protobuf';
import { Code, ConnectError, type ServiceImpl } from '@connectrpc/connect';
import {
    AccountBindingScope, AccountBindingSchema, AccountProvider, AccountRuleSchema, AccountSchema, AccountSignInSchema,
    AccountAccessSchema, AccountSignInState, AccountSource, AzureCliAccountSchema, TokenPushState, TokenRepoAccessSchema, type Account, type AccountAccess, type AccountSignIn, type SettingService,
} from '@plusplusoneplusplus/coc-api';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { GitHubAuthError, githubRepoOfRemote, type ConnectedAccount, type GitHubTokenAccess, type RepoPushState } from '@plusplusoneplusplus/coc-native';
import { AccountNotSignedInError, getAccountsService, LegacyTokenUnavailableError, type AccountsService, type SignInSession } from '../accounts/accounts-service';
import { readProvidersConfig } from '../providers/providers-config';

type AccountRpcs = Pick<ServiceImpl<typeof SettingService>,
    'listAccounts' | 'createAccount' | 'checkAccountAccess' | 'getAccountSignIn' | 'deleteAccountSignIn' | 'updateAccount' | 'deleteAccount'>;

const PROVIDER: Record<string, AccountProvider> = { github: AccountProvider.GITHUB, ado: AccountProvider.ADO };
const SOURCE: Record<string, AccountSource> = {
    oauth: AccountSource.OAUTH, pat: AccountSource.PAT, 'gh-cli': AccountSource.GH_CLI, 'azure-cli': AccountSource.AZURE_CLI,
};
const SCOPE: Record<string, AccountBindingScope> = { repo: AccountBindingScope.REPO, project: AccountBindingScope.PROJECT };

export function toAccount(a: ConnectedAccount & { isDefault?: boolean }): Account {
    return create(AccountSchema, {
        id: a.id, provider: PROVIDER[a.provider] ?? AccountProvider.UNSPECIFIED, host: a.host, login: a.login,
        displayName: a.displayName ?? '', avatarUrl: a.avatarUrl ?? '', source: SOURCE[a.source] ?? AccountSource.UNSPECIFIED,
        tenant: a.tenant ?? '', scopes: a.scopes ?? [], needsSignIn: a.needsSignIn === true, isDefault: a.isDefault === true,
    });
}

export function toSignIn(s: SignInSession): AccountSignIn {
    const status = s.status;
    return create(AccountSignInSchema, {
        id: s.id, provider: PROVIDER[s.provider] ?? AccountProvider.UNSPECIFIED, host: s.host,
        state: status.state === 'waiting' ? AccountSignInState.WAITING
            : status.state === 'done' ? AccountSignInState.DONE
                : status.state === 'failed' ? AccountSignInState.FAILED : AccountSignInState.STARTING,
        ...(status.state === 'waiting' ? { userCode: status.userCode, verificationUri: status.verificationUri, expiresAt: BigInt(status.expiresAt) } : {}),
        ...(status.state === 'done' ? { account: toAccount(status.account) } : {}),
        ...(status.state === 'failed' ? { error: status.error } : {}),
    });
}

function toState(list: Awaited<ReturnType<AccountsService['list']>>) {
    return {
        accounts: list.accounts.map(toAccount),
        rules: list.rules.map(r => create(AccountRuleSchema, r)),
        bindings: list.bindings.map(b => create(AccountBindingSchema, { scope: SCOPE[b.scope], key: b.key, host: b.host, login: b.login })),
        githubSignIn: list.githubSignIn,
    };
}

const PUSH: Record<RepoPushState, TokenPushState> = {
    'can-push': TokenPushState.CAN_PUSH, 'read-only': TokenPushState.READ_ONLY, unknown: TokenPushState.UNKNOWN,
};

export function toAccess(a: GitHubTokenAccess): AccountAccess {
    return create(AccountAccessSchema, {
        tokenKind: a.tokenKind, scopes: a.scopes, perRepository: a.perRepository, warnings: a.warnings,
        repos: a.repos.map(r => create(TokenRepoAccessSchema, { repo: r.repo, push: PUSH[r.push] })),
    });
}

const trimmed = (s: string) => s.trim() || undefined;

/** GitHub refusing a token is the caller's error; GitHub failing is Unavailable. */
async function call<T>(fn: () => Promise<T>): Promise<T> {
    try {
        return await fn();
    } catch (error) {
        if (error instanceof ConnectError) {throw error;}
        if (error instanceof GitHubAuthError) {throw new ConnectError(error.message, error.status === 401 ? Code.InvalidArgument : Code.Unavailable);}
        throw new ConnectError(error instanceof Error ? error.message : String(error), Code.Internal);
    }
}

/** Repos of this server (every registered workspace) that use `host`. */
export async function githubReposOn(store: Pick<ProcessStore, 'getWorkspaces'> | undefined, host: string): Promise<string[]> {
    const workspaces = await store?.getWorkspaces().catch(() => []) ?? [];
    return workspaces.flatMap(ws => ws.remoteUrl ? [githubRepoOfRemote(ws.remoteUrl, host)] : []).filter((r): r is string => Boolean(r));
}

export function createAccountRpcs(
    dataDir: string,
    accounts?: AccountsService,
    store?: Pick<ProcessStore, 'getWorkspaces'>,
): AccountRpcs {
    const service = () => accounts ?? getAccountsService(dataDir);
    const legacyToken = async () => (await readProvidersConfig(dataDir)).providers.github?.token;
    const accessOf = async (token: string, account: ConnectedAccount) =>
        toAccess(await service().inspectGitHubToken(token, account, await githubReposOn(store, account.host)));
    const list = async () => toState(await service().list());

    return {
        listAccounts: req => call(async () => {
            if (req.verify) {await service().verifyGitHubAccounts();}
            // Listing changes nothing: the old token is only offered, and imported on a click.
            const state = { ...await list(), legacyGithubToken: await service().legacyGitHubTokenOffered(legacyToken) };
            if (!req.azureCli) {return state;}
            try {
                const azure = await service().listAzureCliAccounts();
                return { ...state, azureCliAccounts: azure.map(a => create(AzureCliAccountSchema, { ...a, label: a.label ?? '' })) };
            } catch (error) {
                return { ...state, azureCliError: `Could not run the Azure CLI: ${error instanceof Error ? error.message : String(error)}` };
            }
        }),

        createAccount: req => call(async () => {
            const source = req.source;
            switch (source.case) {
                case 'githubToken': {
                    const token = trimmed(source.value.token);
                    if (!token) {throw new ConnectError('token must be a non-empty string', Code.InvalidArgument);}
                    const account = await service().addGitHubToken(token, trimmed(source.value.host)?.toLowerCase());
                    return { account: toAccount(account), access: await accessOf(token, account) };
                }
                case 'githubLegacyImport': {
                    try {
                        const { account, token } = await service().importLegacyGitHubToken(legacyToken);
                        return { account: toAccount(account), access: await accessOf(token, account) };
                    } catch (error) {
                        if (error instanceof LegacyTokenUnavailableError) {throw new ConnectError(error.message, Code.FailedPrecondition);}
                        throw error;
                    }
                }
                case 'azureCli': {
                    const upn = trimmed(source.value.upn);
                    const tenant = trimmed(source.value.tenant);
                    if (!upn || !tenant) {throw new ConnectError('upn and tenant are required', Code.InvalidArgument);}
                    return { account: toAccount(await service().addAzureCliAccount(upn, tenant)) };
                }
                case 'githubSignIn':
                    return { signIn: toSignIn(await service().startGitHubSignIn(trimmed(source.value.host)?.toLowerCase())) };
                case 'azureCliSignIn':
                    return { signIn: toSignIn(service().startAzureCliSignIn()) };
                case 'githubCliImport': {
                    const result = await service().importGitHubCliAccounts();
                    return { imported: result.imported.map(toAccount), failed: result.failed };
                }
                default:
                    throw new ConnectError('source is required', Code.InvalidArgument);
            }
        }),

        async checkAccountAccess(req) {
            const repos = async () => { const a = (await service().list()).accounts.find(x => x.id === req.id); return a ? githubReposOn(store, a.host) : []; };
            try {
                const access = await service().checkGitHubAccount(req.id, await repos());
                if (!access) {throw new ConnectError('Unknown account', Code.NotFound);}
                return { access: toAccess(access) };
            } catch (error) {
                if (error instanceof ConnectError) {throw error;}
                if (error instanceof AccountNotSignedInError) {throw new ConnectError('This account has no token. Add a new one.', Code.FailedPrecondition);}
                if (error instanceof GitHubAuthError && error.status === 401) {
                    throw new ConnectError('GitHub no longer accepts this token. Add a new one.', Code.FailedPrecondition);
                }
                const why = error instanceof Error ? error.message : String(error);
                throw new ConnectError(`GitHub could not be reached: ${why}`, Code.Unavailable);
            }
        },

        async getAccountSignIn(req) {
            const session = service().getSignIn(req.id);
            if (!session) {throw new ConnectError('Unknown sign-in', Code.NotFound);}
            return { signIn: toSignIn(session) };
        },

        async deleteAccountSignIn(req) {
            if (!service().cancelSignIn(req.id)) {throw new ConnectError('Unknown sign-in', Code.NotFound);}
            return {};
        },

        updateAccount: req => call(async () => {
            const paths = req.updateMask?.paths ?? [];
            const unknown = paths.filter(p => p !== 'is_default' && p !== 'isDefault');
            if (paths.length === 0 || unknown.length) {throw new ConnectError('update_mask must be "is_default"', Code.InvalidArgument);}
            const id = req.account?.id ?? '';
            if (!id) {throw new ConnectError('account.id is required', Code.InvalidArgument);}
            if (req.account?.isDefault !== true) {throw new ConnectError('is_default can only be set; make another account the default instead', Code.InvalidArgument);}
            if (!await service().setDefault(id)) {throw new ConnectError('Unknown account', Code.NotFound);}
            const account = (await list()).accounts.find(a => a.id === id);
            if (!account) {throw new ConnectError('Unknown account', Code.NotFound);}
            return { account };
        }),

        deleteAccount: req => call(async () => {
            if (!await service().remove(req.id)) {throw new ConnectError('Unknown account', Code.NotFound);}
            return {};
        }),
    };
}

