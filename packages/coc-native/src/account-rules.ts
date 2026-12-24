/**
 * The rules of connected accounts, natively (`rust/core/src/accounts`): the
 * account list and its changes, which repository and host a credential is for, what a
 * GitHub token can do, and where an Azure token may be sent. No token crosses
 * into the addon here; coc keeps the token store and the sign-ins.
 */

import { internalChannel } from './internal-channel';
import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import { storeOwner } from './store-owner';
import type { AccountBinding, AccountRule, AccountsFile, AzureCliAccount, ConnectedAccount } from './providers';

/** The slice of the addon this capability needs. */
export interface NativeAccountRulesAddon {
    accountsRun: typeof Bindings.accountsRun;
    accountsChange: typeof Bindings.accountsChange;
}

/** Required capability; a missing or stale addon is a hard error. */
export function loadNativeAccountRules(): NativeAccountRulesAddon {
    const addon = loadNativeAddon() as unknown as NativeAccountRulesAddon | null;
    if (typeof addon?.accountsRun === 'function' && typeof addon.accountsChange === 'function') return addon;
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the account rules capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

function run<T>(op: { op: string } & Record<string, unknown>): T {
    return JSON.parse(loadNativeAccountRules().accountsRun(JSON.stringify(op))) as T;
}

// -- The account list ----------------------------------------------------------

/** `accounts.json` is there but damaged or unreadable; only account and credential operations fail. */
export class AccountsFileError extends Error {
    override readonly name = 'AccountsFileError';
}

/**
 * The account list in `accounts.json`'s text, or why the file could not be
 * read. A missing file is `emptyAccountsFile()`. Throws {@link AccountsFileError}
 * for anything that is no account list.
 */
export function parseAccountsFile(file: { text: string } | { unreadable: string }): AccountsFile {
    try {
        return 'text' in file ? run({ op: 'parse', text: file.text }) : run({ op: 'unreadable', reason: file.unreadable });
    } catch (error) {
        if (error instanceof NativeAddonLoadError) throw error;
        throw new AccountsFileError((error as Error).message);
    }
}

/** Every account with whether it is its host's default. */
export function listConnectedAccounts(file: AccountsFile): Array<ConnectedAccount & { isDefault: boolean }> {
    return run({ op: 'list', file });
}

/** Every change to the account list: what it takes and what it answers. */
export interface AccountsChanges {
    /** Add or refresh an account; the first account on a host becomes its default. */
    save: { input: { account: ConnectedAccount }; result: ConnectedAccount };
    /** Forget an account; its host's default moves to the next account there. False when there is none. */
    remove: { input: { id: string }; result: boolean };
    /** Make an account its host's default. False when there is none. */
    setDefault: { input: { id: string }; result: boolean };
    /** Replace the rules. Answers the invalid patterns; with any, nothing changes. */
    setRules: { input: { rules: AccountRule[] }; result: string[] };
    /** Set (login) or clear (null) the account a repo or project uses on a host. */
    setBinding: { input: Omit<AccountBinding, 'login'> & { login: string | null }; result: null };
    setNeedsSignIn: { input: { id: string; value: boolean }; result: null };
}

/** Tell coc-server where the account list is, when it owns the `accounts` store. */
export async function openAccounts(dataDir: string): Promise<void> {
    if (storeOwner('accounts') === 'server') await internalChannel().call('accounts', 'open', { dataDir });
}

/** Run one change on `dataDir`'s account list and write it, in the `accounts` store's owner. */
export async function changeAccounts<K extends keyof AccountsChanges>(
    dataDir: string, op: K, input: AccountsChanges[K]['input'],
): Promise<AccountsChanges[K]['result']> {
    // JSON drops these, but a refresh must clear what the account no longer has.
    const cleared = 'account' in input ? Object.entries(input.account).filter(([, value]) => value === undefined).map(([key]) => key) : undefined;
    const change = JSON.stringify({ ...input, op, cleared });
    const answer = storeOwner('accounts') === 'server'
        ? await internalChannel().call<string>('accounts', 'change', { dataDir, args: change })
        : loadNativeAccountRules().accountsChange(dataDir, change);
    return JSON.parse(answer) as AccountsChanges[K]['result'];
}

/** The connected GitHub account with exactly this login on this host. */
export function findGitHubAccount(file: AccountsFile, host: string, login: string): ConnectedAccount | undefined {
    return run<ConnectedAccount | null>({ op: 'githubAccount', file, host, login }) ?? undefined;
}

/** The GitHub OAuth App to sign in with; `configured` (`COC_GITHUB_CLIENT_ID`) overrides CoC's own. */
export function gitHubClientId(configured: string | undefined): string | undefined {
    return run<string | null>({ op: 'githubClientId', configured }) ?? undefined;
}

/** The accounts in the text of the GitHub CLI's `hosts.yml`; none when it is no such file. */
export function parseGhHosts(text: string): Array<{ host: string; login: string }> {
    return run({ op: 'ghAccounts', text });
}

/** The Azure CLI account with this user name and tenant. */
export function findAzureCliAccount(accounts: AzureCliAccount[], upn: string, tenant: string): AzureCliAccount | undefined {
    return run<AzureCliAccount | null>({ op: 'azureAccount', accounts, upn, tenant }) ?? undefined;
}

/** The account an `az login` added, else the one that is active now. */
export function signedInAzureCliAccount(before: AzureCliAccount[], after: AzureCliAccount[]): AzureCliAccount | undefined {
    return run<AzureCliAccount | null>({ op: 'newAzureAccount', before, after }) ?? undefined;
}

// -- Git -------------------------------------------------------------------------

/** `owner/name` of a GitHub remote on `host`, or undefined. */
export function githubRepoOfRemote(remoteUrl: string, host: string): string | undefined {
    return run<string | null>({ op: 'githubRepo', remoteUrl, host }) ?? undefined;
}

/** The Git setting that sends a header to the https host of `remoteUrl` only; `undefined` for other URLs. */
export function gitExtraHeaderKey(remoteUrl: string): string | undefined {
    return run<string | null>({ op: 'headerKey', remoteUrl }) ?? undefined;
}

/** Git credential protocol: `key=value` lines. */
export function parseCredentialRequest(text: string): Record<string, string> {
    return run({ op: 'credentialRequest', text });
}

/** The remote a request asks a credential for; `undefined` unless it is https. */
export function credentialRequestRemote(request: Record<string, string>): string | undefined {
    const { protocol, host, path } = request;
    return run<string | null>({ op: 'credentialRemote', request: { protocol, host, path } }) ?? undefined;
}

/**
 * The `GIT_CONFIG_*` entries for coc's credential helper on `hosts` (null: every host), numbered after `count` existing ones.
 * With `cocServer`, that binary's own `coc` command line answers instead of `node` and `cli`.
 */
export function gitCredentialHelperEnv(
    hosts: string[] | null,
    helper: { node: string; cli: string; dataDir: string; electron?: boolean; cocServer?: string },
    count: string | undefined,
): Record<string, string> {
    return run({ op: 'helperEnv', hosts, helper, count });
}

// -- GitHub tokens ---------------------------------------------------------------

export type GitHubTokenKind = 'classic' | 'fine-grained' | 'oauth' | 'app' | 'unknown';
export type RepoPushState = 'can-push' | 'read-only' | 'unknown';

export interface GitHubTokenAccess {
    tokenKind: GitHubTokenKind;
    /** Classic and OAuth tokens: the scopes GitHub reports. */
    scopes: string[];
    /** Fine-grained tokens: GitHub checks access per repository, not by scopes. */
    perRepository: boolean;
    warnings: string[];
    repos: Array<{ repo: string; push: RepoPushState }>;
}

/** What a token can do, from the scopes GitHub reports and whether each repo takes a push. */
export function describeGitHubToken(token: string, scopes: string[], repos: GitHubTokenAccess['repos']): GitHubTokenAccess {
    // Only the public prefix, which names the kind of token.
    const prefix = /^[a-z]+_(?:pat_)?/.exec(token)?.[0] ?? '';
    return run({ op: 'tokenAccess', prefix, scopes, repos });
}

// -- Kusto -----------------------------------------------------------------------

export interface KustoAzureCliIdentity { account: string; tenant: string; subscription: string }

/** A checked value, or why it may not be used (the text quotes no input). */
export type KustoAuthCheck<T> = { value: T; error?: undefined } | { error: string };

/** The configured Azure CLI account; no value and no error means the active account. */
export function checkKustoIdentity(azureCli: Partial<KustoAzureCliIdentity> | undefined): { value?: KustoAzureCliIdentity; error?: string } {
    return run({ op: 'kustoIdentity', azureCli });
}

/** The origin of a cluster that may be sent a token. */
export function checkKustoCluster(clusterUrl: string): KustoAuthCheck<string> {
    return run({ op: 'kustoCluster', clusterUrl });
}

/** The audience of the one `/.default` scope the SDK asks for. */
export function checkKustoScopes(scopes: string | string[]): KustoAuthCheck<string> {
    return run({ op: 'kustoResource', scopes });
}
