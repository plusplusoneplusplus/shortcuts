import { create } from '@bufbuild/protobuf';
import { Code, ConnectError, type ServiceImpl } from '@connectrpc/connect';
import {
    AccountBindingSchema, AccountProvider, AccountRuleSchema, AccountSchema, AccountSignInSchema, AccountSignInState, AccountSource,
    AzureCliAccountSchema, type Account, type AccountBinding, type AccountRule, type AccountSignIn,
} from '../gen/coc/v1/account_pb';
import type { SettingService } from '../gen/coc/v1/setting_pb';

export type MockAccountRpcs = Pick<ServiceImpl<typeof SettingService>,
    'listAccounts' | 'createAccount' | 'getAccountSignIn' | 'deleteAccountSignIn' | 'updateAccounts' | 'deleteAccount'>;

/**
 * Connected accounts in memory, answering like the server: a GitHub token
 * becomes the account "octocat", the Azure CLI holds one account, sign-ins
 * wait for a device code until GetAccountSignIn sees them a second time.
 */
export function createMockAccounts(): MockAccountRpcs {
    const accounts: Account[] = [];
    let rules: AccountRule[] = [];
    let bindings: AccountBinding[] = [];
    const signIns = new Map<string, { signIn: AccountSignIn; reads: number }>();
    let nextSignIn = 1;
    const azure = create(AzureCliAccountSchema, { upn: 'dev@contoso.test', tenant: 'tenant-1', subscription: 'sub-1', label: 'Contoso', isActive: true });

    const add = (account: Account) => {
        const i = accounts.findIndex(a => a.id === account.id);
        if (i >= 0) {accounts[i] = account;} else {accounts.push(account);}
        if (!accounts.some(a => a.host === account.host && a.isDefault)) {account.isDefault = true;}
        return account;
    };
    const github = (login: string, host: string, source: AccountSource) => add(create(AccountSchema, {
        id: `github:${host}:${login}`, provider: AccountProvider.GITHUB, host, login, source,
    }));
    const state = () => ({ accounts: [...accounts], rules: [...rules], bindings: [...bindings], githubSignIn: true });

    return {
        async listAccounts(req) {
            return { ...state(), ...(req.azureCli ? { azureCliAccounts: [azure] } : {}) };
        },
        async createAccount(req) {
            const source = req.source;
            switch (source.case) {
                case 'githubToken':
                    if (!source.value.token.trim()) {throw new ConnectError('token must be a non-empty string', Code.InvalidArgument);}
                    return { account: github('octocat', source.value.host || 'github.com', AccountSource.PAT) };
                case 'azureCli':
                    if (!source.value.upn || !source.value.tenant) {throw new ConnectError('upn and tenant are required', Code.InvalidArgument);}
                    return {
                        account: add(create(AccountSchema, {
                            id: `ado:${source.value.upn}:${source.value.tenant}`, provider: AccountProvider.ADO, host: 'dev.azure.com',
                            login: source.value.upn, tenant: source.value.tenant, source: AccountSource.AZURE_CLI,
                        })),
                    };
                case 'githubSignIn':
                case 'azureCliSignIn': {
                    const isGitHub = source.case === 'githubSignIn';
                    const signIn = create(AccountSignInSchema, {
                        id: `sign-in-${nextSignIn++}`, provider: isGitHub ? AccountProvider.GITHUB : AccountProvider.ADO,
                        host: isGitHub ? (source.value as { host: string }).host || 'github.com' : 'dev.azure.com',
                        state: AccountSignInState.WAITING, userCode: 'ABCD-1234', verificationUri: 'https://github.com/login/device',
                        expiresAt: BigInt(Date.now() + 15 * 60_000),
                    });
                    signIns.set(signIn.id, { signIn, reads: 0 });
                    return { signIn };
                }
                case 'githubCliImport':
                    return { imported: [github('octocat', 'github.com', AccountSource.GH_CLI)], failed: [] };
                default:
                    throw new ConnectError('source is required', Code.InvalidArgument);
            }
        },
        async getAccountSignIn(req) {
            const entry = signIns.get(req.id);
            if (!entry) {throw new ConnectError('Unknown sign-in', Code.NotFound);}
            entry.reads++;
            if (entry.reads > 1 && entry.signIn.state === AccountSignInState.WAITING) {
                const account = entry.signIn.provider === AccountProvider.GITHUB
                    ? github('octocat', entry.signIn.host, AccountSource.OAUTH)
                    : add(create(AccountSchema, { id: `ado:${azure.upn}:${azure.tenant}`, provider: AccountProvider.ADO, host: 'dev.azure.com', login: azure.upn, tenant: azure.tenant, source: AccountSource.AZURE_CLI }));
                entry.signIn = create(AccountSignInSchema, { ...entry.signIn, state: AccountSignInState.DONE, userCode: '', verificationUri: '', expiresAt: 0n, account });
            }
            return { signIn: entry.signIn };
        },
        async deleteAccountSignIn(req) {
            if (!signIns.delete(req.id)) {throw new ConnectError('Unknown sign-in', Code.NotFound);}
            return {};
        },
        async updateAccounts(req) {
            const paths = req.updateMask?.paths ?? [];
            if (paths.length === 0) {throw new ConnectError('update_mask is required', Code.InvalidArgument);}
            for (const p of paths) {
                if (p === 'rules') {
                    const invalid = req.rules.filter(r => !/^[^/\s]+\/[^/\s]+(\/\*)?$/.test(r.pattern)).map(r => r.pattern);
                    if (invalid.length) {throw new ConnectError(`Invalid rule patterns: ${invalid.join(', ')}`, Code.InvalidArgument);}
                    rules = req.rules.map(r => create(AccountRuleSchema, { pattern: r.pattern, login: r.login }));
                } else if (p === 'binding') {
                    const b = req.binding;
                    if (!b || !b.scope || !b.key || !b.host) {throw new ConnectError('binding scope (repo|project), key and host are required', Code.InvalidArgument);}
                    bindings = bindings.filter(x => !(x.scope === b.scope && x.key === b.key && x.host === b.host));
                    if (b.login) {bindings.push(create(AccountBindingSchema, { scope: b.scope, key: b.key, host: b.host, login: b.login }));}
                } else if (p === 'default_account_id' || p === 'defaultAccountId') {
                    const target = accounts.find(a => a.id === req.defaultAccountId);
                    if (!target) {throw new ConnectError('Unknown account', Code.NotFound);}
                    for (const a of accounts) {if (a.host === target.host) {a.isDefault = a === target;}}
                } else {
                    throw new ConnectError(`unknown update_mask path: ${p}`, Code.InvalidArgument);
                }
            }
            return state();
        },
        async deleteAccount(req) {
            const i = accounts.findIndex(a => a.id === req.id);
            if (i < 0) {throw new ConnectError('Unknown account', Code.NotFound);}
            const [removed] = accounts.splice(i, 1);
            if (removed.isDefault) {const next = accounts.find(a => a.host === removed.host); if (next) {next.isDefault = true;}}
            return {};
        },
    };
}
