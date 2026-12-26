/**
 * The credential each remote should use: the connected GitHub and Azure DevOps
 * accounts, which coc-server connects and changes
 * (`rust/server/src/accounts.rs` in coc-native).
 */

import {
    findGitHubAccount,
    resolveAccount,
    type AccountContext,
    type AdoCliAccount,
    type ConnectedAccount,
    type PullRequestsServiceOptions,
} from '@plusplusoneplusplus/coc-native';
import { AccountsStore } from './accounts-store';
import { readProvidersConfig } from '../providers/providers-config';

export class AccountNotSignedInError extends Error {
    constructor(readonly host: string, readonly login: string, reason: string) {
        super(`This repo uses the ${host} account "${login}" (${reason}), which is not signed in on this server. Sign in under Settings > Accounts.`);
        this.name = 'AccountNotSignedInError';
    }
}

/** A GitHub token and the login it belongs to (unknown for the legacy token). */
export interface GitHubCredential { host: string; login?: string; token: string }

export class AccountsService {
    readonly store: AccountsStore;

    constructor(dataDir: string) {
        this.store = new AccountsStore(dataDir);
    }

    /**
     * Credentials for a remote, as options for ProviderFactory. Empty when no
     * account is configured for the host (callers keep their old behavior).
     * Throws AccountNotSignedInError when the chosen login is not here.
     */
    async credentialsFor(context: AccountContext): Promise<Pick<PullRequestsServiceOptions, 'githubToken' | 'adoAccount'> & { account?: ConnectedAccount }> {
        const resolution = resolveAccount(await this.store.read(), context);
        if (resolution.kind === 'none') return {};
        if (resolution.kind === 'missing') throw new AccountNotSignedInError(resolution.host, resolution.login, resolution.reason);
        const { account } = resolution;
        if (account.provider === 'ado') {
            // Without both, `az` would answer for whichever account is active.
            if (!account.tenant || !account.subscription) {
                throw new AccountNotSignedInError(account.host, account.login, 'its Azure CLI account is not known');
            }
            const adoAccount: AdoCliAccount = { upn: account.login, tenant: account.tenant, subscription: account.subscription };
            return { account, adoAccount };
        }
        const token = await this.store.secret(account.id);
        if (!token) throw new AccountNotSignedInError(account.host, account.login, 'its token is missing or has ended');
        return { account, githubToken: token };
    }

    /**
     * A GitHub token and the login it belongs to. With `login`, that exact
     * connected account on `host`; without, the account the resolver picks for
     * `context`; `undefined` when the resolver picks none.
     * Throws {@link AccountNotSignedInError} when the chosen account has no token.
     */
    async githubCredential(host: string, context: AccountContext, login?: string): Promise<GitHubCredential | undefined> {
        host = host.toLowerCase();
        if (login) {
            const account = findGitHubAccount(await this.store.read(), host, login);
            if (!account) throw new AccountNotSignedInError(host, login, 'not connected');
            const token = await this.store.secret(account.id);
            if (!token) throw new AccountNotSignedInError(host, login, 'its token is missing or has ended');
            return { host, login: account.login, token };
        }
        const { account, githubToken } = await this.credentialsFor(context);
        return account && githubToken ? { host, login: account.login, token: githubToken } : undefined;
    }
}

const services = new Map<string, AccountsService>();

/** One service per data dir, shared by routes and credential lookups. */
export function getAccountsService(dataDir: string): AccountsService {
    let service = services.get(dataDir);
    if (!service) {
        service = new AccountsService(dataDir);
        services.set(dataDir, service);
    }
    return service;
}

export function resetAccountsServicesForTests(): void {
    services.clear();
}

/** ProviderFactory options for a repo: data dir plus the connected account's credentials. */
export async function pullRequestsServiceOptions(
    dataDir: string,
    context: AccountContext,
): Promise<PullRequestsServiceOptions> {
    const { githubToken, adoAccount } = await getAccountsService(dataDir).credentialsFor(context);
    return { dataDir, githubToken, adoAccount };
}

/**
 * {@link AccountsService.githubCredential} with the legacy providers.json token
 * as the last resort for github.com. `undefined` when there is no token at all.
 */
export async function githubCredentialFor(
    dataDir: string,
    host: string,
    context: AccountContext,
    login?: string,
): Promise<GitHubCredential | undefined> {
    const credential = await getAccountsService(dataDir).githubCredential(host, context, login);
    if (credential || login || host.toLowerCase() !== 'github.com') return credential;
    const legacy = (await readProvidersConfig(dataDir)).providers.github?.token;
    return legacy ? { host: 'github.com', token: legacy } : undefined;
}
