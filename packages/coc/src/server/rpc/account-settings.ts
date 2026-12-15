/**
 * SettingService account RPCs (ListAccounts ... DeleteAccount) over the
 * server's AccountsService. Tokens never leave the server.
 */

import { create } from '@bufbuild/protobuf';
import { Code, ConnectError, type ServiceImpl } from '@connectrpc/connect';
import {
    AccountBindingScope, AccountBindingSchema, AccountProvider, AccountRuleSchema, AccountSchema, AccountSignInSchema,
    AccountSignInState, AccountSource, AzureCliAccountSchema, type Account, type AccountSignIn, type SettingService,
} from '@plusplusoneplusplus/coc-api';
import { GitHubAuthError, type ConnectedAccount } from '@plusplusoneplusplus/coc-git-providers';
import { getAccountsService, type AccountsService, type SignInSession } from '../accounts/accounts-service';
import { readProvidersConfig } from '../providers/providers-config';

type AccountRpcs = Pick<ServiceImpl<typeof SettingService>,
    'listAccounts' | 'createAccount' | 'getAccountSignIn' | 'deleteAccountSignIn' | 'updateAccounts' | 'deleteAccount'>;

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

export function createAccountRpcs(dataDir: string, accounts?: AccountsService): AccountRpcs {
    const service = () => accounts ?? getAccountsService(dataDir);
    const list = async () => toState(await service().list());

    return {
        listAccounts: req => call(async () => {
            await service().importLegacyGitHubToken(async () => (await readProvidersConfig(dataDir)).providers.github?.token);
            if (req.verify) {await service().verifyGitHubAccounts();}
            const state = await list();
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
                    return { account: toAccount(await service().addGitHubToken(token, trimmed(source.value.host)?.toLowerCase())) };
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

        async getAccountSignIn(req) {
            const session = service().getSignIn(req.id);
            if (!session) {throw new ConnectError('Unknown sign-in', Code.NotFound);}
            return { signIn: toSignIn(session) };
        },

        async deleteAccountSignIn(req) {
            if (!service().cancelSignIn(req.id)) {throw new ConnectError('Unknown sign-in', Code.NotFound);}
            return {};
        },

        updateAccounts: req => call(async () => {
            const paths = req.updateMask?.paths ?? [];
            if (paths.length === 0) {throw new ConnectError('update_mask is required', Code.InvalidArgument);}
            for (const p of paths) {
                if (p === 'rules') {
                    const { invalid } = await service().setRules(req.rules.map(r => ({ pattern: r.pattern, login: r.login })));
                    if (invalid.length) {throw new ConnectError(`Invalid rule patterns: ${invalid.join(', ')}`, Code.InvalidArgument);}
                } else if (p === 'binding') {
                    const b = req.binding;
                    const scope = b?.scope === AccountBindingScope.REPO ? 'repo' : b?.scope === AccountBindingScope.PROJECT ? 'project' : undefined;
                    const key = trimmed(b?.key ?? '');
                    const host = trimmed(b?.host ?? '');
                    if (!scope || !key || !host) {throw new ConnectError('binding scope (repo|project), key and host are required', Code.InvalidArgument);}
                    await service().setBinding(scope, key, host, trimmed(b?.login ?? '') ?? null);
                } else if (p === 'default_account_id' || p === 'defaultAccountId') {
                    if (!await service().setDefault(req.defaultAccountId)) {throw new ConnectError('Unknown account', Code.NotFound);}
                } else {
                    throw new ConnectError(`unknown update_mask path: ${p}`, Code.InvalidArgument);
                }
            }
            return list();
        }),

        deleteAccount: req => call(async () => {
            if (!await service().remove(req.id)) {throw new ConnectError('Unknown account', Code.NotFound);}
            return {};
        }),
    };
}

