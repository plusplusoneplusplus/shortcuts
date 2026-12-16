import { create } from '@bufbuild/protobuf';
import { Code, ConnectError, type ServiceImpl } from '@connectrpc/connect';
import {
    AccountAccessSchema, AccountBindingSchema, AccountBindingScope, AccountProvider, AccountRuleSchema, AccountSchema, AccountSignInSchema, AccountSignInState, AccountSource,
    AzureCliAccountSchema, type Account, type AccountBinding, type AccountRule, type AccountSignIn,
} from '../gen/coc/v1/account_pb';
import { SettingScopeKind, type SettingScope, type SettingService } from '../gen/coc/v1/setting_pb';
import type { MockSettingKeys } from './mock-integrations';

export type MockAccountRpcs = Pick<ServiceImpl<typeof SettingService>,
    'listAccounts' | 'createAccount' | 'getAccountSignIn' | 'deleteAccountSignIn' | 'updateAccount' | 'deleteAccount'>;

/**
 * Connected accounts in memory, answering like the server: a GitHub token
 * becomes the account "octocat", the Azure CLI holds one account, sign-ins
 * wait for a device code until GetAccountSignIn sees them a second time.
 */
export function createMockAccounts(): { rpcs: MockAccountRpcs; keys: MockSettingKeys } {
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
    const state = () => ({ accounts: [...accounts], rules: [...rules], bindings: [...bindings], githubSignIn: true, legacyGithubToken: false });

    const BINDINGS = 'accounts.bindings.';
    const bindingScope = (scope: SettingScope) => (scope.kind === SettingScopeKind.PROJECT ? AccountBindingScope.PROJECT : AccountBindingScope.REPO);
    const keys: MockSettingKeys = {
        has: (scope, key) => (scope?.kind === SettingScopeKind.SERVER && key === 'accounts.rules')
            || ((scope?.kind === SettingScopeKind.WORKSPACE || scope?.kind === SettingScopeKind.PROJECT) && key.startsWith(BINDINGS)),
        read(scope, key) {
            if (key === 'accounts.rules') {return rules.map(r => ({ pattern: r.pattern, login: r.login }));}
            const host = key.slice(BINDINGS.length);
            return bindings.find(b => b.scope === bindingScope(scope) && b.key === scope.id && b.host === host)?.login;
        },
        write(scope, key, value) {
            if (key === 'accounts.rules') {
                const list = (value ?? []) as { pattern?: unknown; login?: unknown }[];
                if (!Array.isArray(list) || list.some(r => typeof r?.pattern !== 'string' || typeof r?.login !== 'string')) {
                    throw new ConnectError('accounts.rules must be a list of {pattern, login}', Code.InvalidArgument);
                }
                const invalid = list.filter(r => !/^[^/\s]+\/[^/\s]+(\/\*)?$/.test(String(r.pattern))).map(r => String(r.pattern));
                if (invalid.length) {throw new ConnectError(`Invalid rule patterns: ${invalid.join(', ')}`, Code.InvalidArgument);}
                rules = list.map(r => create(AccountRuleSchema, { pattern: String(r.pattern), login: String(r.login) }));
                return;
            }
            const host = key.slice(BINDINGS.length);
            if (!host) {throw new ConnectError(`${key}: host is required`, Code.InvalidArgument);}
            if (value !== undefined && typeof value !== 'string') {throw new ConnectError(`${key} must be a string`, Code.InvalidArgument);}
            const scopeKind = bindingScope(scope);
            bindings = bindings.filter(x => !(x.scope === scopeKind && x.key === scope.id && x.host === host));
            if (value) {bindings.push(create(AccountBindingSchema, { scope: scopeKind, key: scope.id, host, login: value }));}
        },
    };

    return { keys, rpcs: {
        async listAccounts(req) {
            return { ...state(), ...(req.azureCli ? { azureCliAccounts: [azure] } : {}) };
        },
        async createAccount(req) {
            const source = req.source;
            switch (source.case) {
                case 'githubToken':
                    if (!source.value.token.trim()) {throw new ConnectError('token must be a non-empty string', Code.InvalidArgument);}
                    return {
                        account: github('octocat', source.value.host || 'github.com', AccountSource.PAT),
                        access: create(AccountAccessSchema, { tokenKind: 'classic', scopes: ['repo', 'workflow'] }),
                    };
                case 'githubTokenCheck': {
                    const account = accounts.find(a => a.id === source.value.id && a.provider === AccountProvider.GITHUB);
                    if (!account) {throw new ConnectError('Unknown account', Code.NotFound);}
                    return { account, access: create(AccountAccessSchema, { tokenKind: 'classic', scopes: ['repo', 'workflow'] }) };
                }
                case 'githubLegacyImport':
                    throw new ConnectError('There is no old GitHub token to import', Code.FailedPrecondition);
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
        async updateAccount(req) {
            const paths = req.updateMask?.paths ?? [];
            if (paths.length === 0 || paths.some(p => p !== 'is_default' && p !== 'isDefault')) {throw new ConnectError('update_mask must be "is_default"', Code.InvalidArgument);}
            if (req.account?.isDefault !== true) {throw new ConnectError('is_default can only be set; make another account the default instead', Code.InvalidArgument);}
            const target = accounts.find(a => a.id === req.account?.id);
            if (!target) {throw new ConnectError('Unknown account', Code.NotFound);}
            for (const a of accounts) {if (a.host === target.host) {a.isDefault = a === target;}}
            return { account: target };
        },
        async deleteAccount(req) {
            const i = accounts.findIndex(a => a.id === req.id);
            if (i < 0) {throw new ConnectError('Unknown account', Code.NotFound);}
            const [removed] = accounts.splice(i, 1);
            if (removed.isDefault) {const next = accounts.find(a => a.host === removed.host); if (next) {next.isDefault = true;}}
            return {};
        },
    } };
}
