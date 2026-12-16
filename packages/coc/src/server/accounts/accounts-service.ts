/**
 * Connected GitHub and Azure DevOps accounts on this server: sign-in, the
 * registry, and the credential each remote should use.
 *
 * GitHub: CoC's own OAuth device flow (REST only, no gh CLI) or a pasted
 * token. Azure DevOps: accounts the Azure CLI already holds; CoC keeps only
 * which one to use and asks `az` for tokens.
 */

import * as childProcess from 'child_process';
import { randomUUID } from 'crypto';
import { promisify } from 'util';
import {
    accountId,
    fetchGitHubUser,
    listAzureCliAccounts,
    normalizeRulePattern,
    parseAccountRemote,
    parseAzDeviceCodeMessage,
    pollGitHubDeviceFlow,
    resolveAccount,
    startGitHubDeviceFlow,
    ADO_HOST,
    GitHubAuthError,
    type AccountContext,
    type AccountsFetch,
    type AccountsFile,
    type AdoCliAccount,
    type AzRunner,
    type AzureCliAccount,
    type ConnectedAccount,
    type PullRequestsServiceOptions,
} from '@plusplusoneplusplus/coc-git-providers';
import { readGitHubCredential } from '@plusplusoneplusplus/coc-native';
import { AccountsStore } from './accounts-store';
import { inspectGitHubToken, type GitHubTokenAccess } from './github-token-access';
import { listGhCliAccounts, type GhCliAccount } from './gh-cli-import';
import { readProvidersConfig } from '../providers/providers-config';

/**
 * Client id of CoC's GitHub OAuth App (device flow enabled). Not a secret.
 * `COC_GITHUB_CLIENT_ID` overrides it, e.g. for a GitHub Enterprise app.
 */
export const COC_GITHUB_CLIENT_ID = '';

export function githubClientId(env: NodeJS.ProcessEnv = process.env): string | undefined {
    return env.COC_GITHUB_CLIENT_ID?.trim() || COC_GITHUB_CLIENT_ID || undefined;
}

export class AccountNotSignedInError extends Error {
    constructor(readonly host: string, readonly login: string, reason: string) {
        super(`This repo uses the ${host} account "${login}" (${reason}), which is not signed in on this server. Sign in under Settings > Accounts.`);
        this.name = 'AccountNotSignedInError';
    }
}

export class LegacyTokenUnavailableError extends Error {
    constructor() {
        super('There is no old GitHub token to import, or a GitHub account is already connected.');
        this.name = 'LegacyTokenUnavailableError';
    }
}

export type SignInState =
    | { state: 'starting' }
    | { state: 'waiting'; userCode: string; verificationUri: string; expiresAt: number }
    | { state: 'done'; account: ConnectedAccount }
    | { state: 'failed'; error: string };

export interface SignInSession { id: string; provider: 'github' | 'ado'; host: string; status: SignInState }

/** Runs `az login --use-device-code`; reports output as it arrives and resolves on exit. */
export type AzLoginRunner = (onOutput: (text: string) => void) => { done: Promise<void>; cancel(): void };

export interface AccountsServiceDeps {
    fetch?: AccountsFetch;
    runAz?: AzRunner;
    azLogin?: AzLoginRunner;
    clientId?: () => string | undefined;
    /** Accounts the local GitHub CLI is signed in to (gh-cli import). */
    listGhAccounts?: () => Promise<GhCliAccount[]>;
    /** The token gh stored for one account (gh-cli import). */
    readGhToken?: (account: GhCliAccount) => Promise<string>;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
}

/** A GitHub token and the login it belongs to (unknown for the legacy token). */
export interface GitHubCredential { host: string; login?: string; token: string }

/** Account as the API returns it: never the token. */
export type PublicAccount = ConnectedAccount & { isDefault: boolean };

function azCommand(args: string[]): [string, string[]] {
    return process.platform === 'win32'
        ? [process.env.ComSpec?.trim() || 'cmd.exe', ['/d', '/s', '/c', 'az', ...args]]
        : ['az', args];
}

export const defaultAzRunner: AzRunner = async args => {
    const [file, fileArgs] = azCommand(args);
    const { stdout } = await promisify(childProcess.execFile)(file, fileArgs, {
        encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, windowsHide: true, timeout: 60_000,
    });
    return stdout ?? '';
};

export const defaultAzLogin: AzLoginRunner = onOutput => {
    const [file, args] = azCommand(['login', '--use-device-code', '--allow-no-subscriptions', '--output', 'none']);
    const child = childProcess.spawn(file, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout?.on('data', chunk => onOutput(String(chunk)));
    child.stderr?.on('data', chunk => onOutput(String(chunk)));
    const done = new Promise<void>((resolve, reject) => {
        child.on('error', reject);
        child.on('close', code => code === 0 ? resolve() : reject(new Error(`az login exited with code ${code}`)));
    });
    return { done, cancel: () => child.kill() };
};

const SESSION_TTL_MS = 30 * 60_000;

export class AccountsService {
    readonly store: AccountsStore;
    private readonly sessions = new Map<string, SignInSession & { cancel?: () => void; endedAt?: number }>();
    private readonly fetch: AccountsFetch;
    private readonly runAz: AzRunner;
    private readonly azLogin: AzLoginRunner;
    private readonly clientId: () => string | undefined;
    private readonly listGhAccounts: () => Promise<GhCliAccount[]>;
    private readonly readGhToken: (account: GhCliAccount) => Promise<string>;
    private readonly now: () => number;
    private readonly sleep: (ms: number) => Promise<void>;

    constructor(dataDir: string, deps: AccountsServiceDeps = {}) {
        this.store = new AccountsStore(dataDir);
        this.fetch = deps.fetch ?? (fetch as unknown as AccountsFetch);
        this.runAz = deps.runAz ?? defaultAzRunner;
        this.azLogin = deps.azLogin ?? defaultAzLogin;
        this.clientId = deps.clientId ?? (() => githubClientId());
        this.listGhAccounts = deps.listGhAccounts ?? (() => listGhCliAccounts());
        this.readGhToken = deps.readGhToken
            ?? (async account => (await readGitHubCredential({ source: 'gh-cli', account, timeoutMs: 10_000 })).token);
        this.now = deps.now ?? Date.now;
        this.sleep = deps.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms).unref?.()));
    }

    // -- Registry --------------------------------------------------------------

    async list(): Promise<{ accounts: PublicAccount[]; rules: AccountsFile['rules']; bindings: AccountsFile['bindings']; githubSignIn: boolean }> {
        const file = await this.store.read();
        return {
            accounts: file.accounts.map(a => ({ ...a, isDefault: file.defaults[a.host]?.toLowerCase() === a.login.toLowerCase() })),
            rules: file.rules,
            bindings: file.bindings,
            githubSignIn: !!this.clientId(),
        };
    }

    /** Add or refresh an account; the first account on a host becomes its default. */
    private save(account: ConnectedAccount, token?: string): Promise<ConnectedAccount> {
        return this.store.update((file, secrets) => {
            const existing = file.accounts.findIndex(a => a.id === account.id);
            const saved = existing >= 0 ? { ...file.accounts[existing], ...account, addedAt: file.accounts[existing].addedAt, needsSignIn: undefined } : account;
            if (existing >= 0) file.accounts[existing] = saved; else file.accounts.push(saved);
            if (!file.defaults[saved.host]) file.defaults[saved.host] = saved.login;
            if (token) secrets[saved.id] = token;
            return saved;
        });
    }

    async remove(id: string): Promise<boolean> {
        return this.store.update((file, secrets) => {
            const account = file.accounts.find(a => a.id === id);
            if (!account) return false;
            file.accounts = file.accounts.filter(a => a.id !== id);
            delete secrets[id];
            if (file.defaults[account.host]?.toLowerCase() === account.login.toLowerCase()) {
                const next = file.accounts.find(a => a.host === account.host);
                if (next) file.defaults[account.host] = next.login; else delete file.defaults[account.host];
            }
            return true;
        });
    }

    async setDefault(id: string): Promise<boolean> {
        return this.store.update(file => {
            const account = file.accounts.find(a => a.id === id);
            if (!account) return false;
            file.defaults[account.host] = account.login;
            return true;
        });
    }

    /** Replace the rule list. Returns the bad patterns instead when any is invalid. */
    async setRules(rules: Array<{ pattern: string; login: string }>): Promise<{ invalid: string[] }> {
        const normalized = rules.map(r => ({ pattern: normalizeRulePattern(r.pattern), login: r.login.trim(), raw: r.pattern }));
        const invalid = normalized.filter(r => !r.pattern || !r.login).map(r => r.raw);
        if (invalid.length) return { invalid };
        await this.store.update(file => {
            file.rules = normalized.map(r => ({ pattern: r.pattern!, login: r.login }));
        });
        return { invalid: [] };
    }

    /** Set (login) or clear (null) the account a repo or project uses on a host. */
    async setBinding(scope: 'repo' | 'project', key: string, host: string, login: string | null): Promise<void> {
        const h = host.trim().toLowerCase();
        await this.store.update(file => {
            file.bindings = file.bindings.filter(b => !(b.scope === scope && b.key === key && b.host === h));
            if (login) file.bindings.push({ scope, key, host: h, login: login.trim() });
        });
    }

    /**
     * Whether the old single GitHub token (providers.json) can be offered for
     * import: a token exists and no GitHub account is connected. Changes nothing.
     */
    async legacyGitHubTokenOffered(read: () => Promise<string | undefined>): Promise<boolean> {
        if ((await this.store.read()).accounts.some(a => a.provider === 'github')) return false;
        return Boolean(await read().catch(() => undefined));
    }

    /**
     * Turn the old providers.json GitHub token into a connected account, on the
     * user's click only. GitHub rejecting the token throws; the token stays
     * where it was and keeps working as the no-account fallback.
     */
    async importLegacyGitHubToken(read: () => Promise<string | undefined>): Promise<{ account: ConnectedAccount; token: string }> {
        if (!await this.legacyGitHubTokenOffered(read)) {
            throw new LegacyTokenUnavailableError();
        }
        const token = (await read())!;
        return { account: await this.addGitHubToken(token), token };
    }

    /** What a GitHub token can do, from read-only GitHub calls. Never blocks, never throws. */
    inspectGitHubToken(token: string, account: ConnectedAccount, repos: string[]): Promise<GitHubTokenAccess> {
        return inspectGitHubToken({ token, host: account.host, scopes: account.scopes ?? [], repos, fetch: this.fetch });
    }

    /**
     * What a connected account's token can do now: GitHub is asked again for the
     * token's scopes (they may have changed since it was added). Saves nothing.
     * `undefined` when `id` is no GitHub account. Throws {@link AccountNotSignedInError}
     * without a token, and GitHubAuthError (status 401: the token is refused).
     */
    async checkGitHubAccount(id: string, repos: string[]): Promise<GitHubTokenAccess | undefined> {
        const account = (await this.store.read()).accounts.find(a => a.id === id && a.provider === 'github');
        if (!account) return undefined;
        const token = await this.store.secret(account.id);
        if (!token) throw new AccountNotSignedInError(account.host, account.login, 'its token is missing');
        const user = await fetchGitHubUser({ token, host: account.host, fetch: this.fetch });
        return this.inspectGitHubToken(token, { ...account, scopes: user.scopes }, repos);
    }

    // -- GitHub ------------------------------------------------------------------

    /** Add a pasted token: checks it with GitHub first. */
    async addGitHubToken(token: string, host = 'github.com'): Promise<ConnectedAccount> {
        const user = await fetchGitHubUser({ token, host, fetch: this.fetch });
        return this.save({
            id: accountId({ provider: 'github', host, login: user.login }),
            provider: 'github', host, login: user.login, displayName: user.name, avatarUrl: user.avatarUrl,
            source: 'pat', scopes: user.scopes, addedAt: new Date(this.now()).toISOString(),
        }, token);
    }

    /**
     * Copy every GitHub CLI sign-in into CoC as a connected account: lists
     * gh's accounts, reads each token once, and checks it with GitHub. Re-run
     * it to refresh tokens. CoC never runs `gh` afterwards.
     */
    async importGitHubCliAccounts(): Promise<{ imported: ConnectedAccount[]; failed: Array<GhCliAccount & { error: string }> }> {
        const imported: ConnectedAccount[] = [];
        const failed: Array<GhCliAccount & { error: string }> = [];
        for (const account of await this.listGhAccounts()) {
            try {
                const token = await this.readGhToken(account);
                const user = await fetchGitHubUser({ token, host: account.host, fetch: this.fetch });
                imported.push(await this.save({
                    id: accountId({ provider: 'github', host: account.host, login: user.login }),
                    provider: 'github', host: account.host, login: user.login, displayName: user.name, avatarUrl: user.avatarUrl,
                    source: 'gh-cli', scopes: user.scopes, addedAt: new Date(this.now()).toISOString(),
                }, token));
            } catch (error) {
                failed.push({ ...account, error: error instanceof GitHubAuthError ? error.message : 'Could not read its token from the GitHub CLI sign-in.' });
            }
        }
        return { imported, failed };
    }

    /** Start a device-flow sign-in; it completes in the background. */
    async startGitHubSignIn(host = 'github.com'): Promise<SignInSession> {
        const clientId = this.clientId();
        if (!clientId) {
            throw new GitHubAuthError('GitHub sign-in is not set up: CoC has no GitHub OAuth App client id (set COC_GITHUB_CLIENT_ID).');
        }
        this.prune();
        const code = await startGitHubDeviceFlow({ clientId, host, fetch: this.fetch });
        const session: SignInSession & { cancel?: () => void } = {
            id: randomUUID(), provider: 'github', host,
            status: { state: 'waiting', userCode: code.userCode, verificationUri: code.verificationUri, expiresAt: this.now() + code.expiresIn * 1000 },
        };
        let cancelled = false;
        session.cancel = () => { cancelled = true; };
        this.sessions.set(session.id, session);
        void (async () => {
            let interval = code.interval;
            const end = (status: SignInState) => { session.status = status; this.ended(session.id); };
            while (!cancelled) {
                await this.sleep(interval * 1000);
                if (cancelled) return end({ state: 'failed', error: 'Sign-in was cancelled.' });
                if (this.now() >= (session.status as { expiresAt: number }).expiresAt) return end({ state: 'failed', error: 'The code expired. Start again.' });
                const poll = await pollGitHubDeviceFlow({ clientId, deviceCode: code.deviceCode, host, fetch: this.fetch });
                if (poll.state === 'pending') { interval = poll.interval ?? interval; continue; }
                if (poll.state === 'expired') return end({ state: 'failed', error: 'The code expired. Start again.' });
                if (poll.state === 'denied') return end({ state: 'failed', error: 'Sign-in was denied on GitHub.' });
                if (poll.state === 'error') return end({ state: 'failed', error: poll.message });
                try {
                    const user = await fetchGitHubUser({ token: poll.token, host, fetch: this.fetch });
                    const account = await this.save({
                        id: accountId({ provider: 'github', host, login: user.login }),
                        provider: 'github', host, login: user.login, displayName: user.name, avatarUrl: user.avatarUrl,
                        source: 'oauth', scopes: poll.scopes.length ? poll.scopes : user.scopes, addedAt: new Date(this.now()).toISOString(),
                    }, poll.token);
                    return end({ state: 'done', account });
                } catch (error) {
                    return end({ state: 'failed', error: error instanceof Error ? error.message : String(error) });
                }
            }
            end({ state: 'failed', error: 'Sign-in was cancelled.' });
        })();
        return this.publicSession(session);
    }

    // -- Azure DevOps --------------------------------------------------------------

    listAzureCliAccounts(): Promise<AzureCliAccount[]> {
        return listAzureCliAccounts(this.runAz);
    }

    /** Connect an account the Azure CLI already holds. */
    async addAzureCliAccount(upn: string, tenant: string): Promise<ConnectedAccount> {
        const match = (await this.listAzureCliAccounts())
            .find(a => a.upn.toLowerCase() === upn.toLowerCase() && a.tenant.toLowerCase() === tenant.toLowerCase());
        if (!match) throw new Error(`The Azure CLI has no account ${upn} in tenant ${tenant}. Run az login first.`);
        return this.save({
            id: accountId({ provider: 'ado', host: ADO_HOST, login: match.upn, tenant: match.tenant }),
            provider: 'ado', host: ADO_HOST, login: match.upn, tenant: match.tenant, subscription: match.subscription,
            displayName: match.upn, source: 'azure-cli', addedAt: new Date(this.now()).toISOString(),
        });
    }

    /** Run `az login --use-device-code`; the UI shows the code. The new account is picked with addAzureCliAccount. */
    startAzureCliSignIn(): SignInSession {
        this.prune();
        const session: SignInSession & { cancel?: () => void } = {
            id: randomUUID(), provider: 'ado', host: ADO_HOST,
            status: { state: 'starting' },
        };
        let output = '';
        const run = this.azLogin(text => {
            output += text;
            const code = parseAzDeviceCodeMessage(output);
            if (code && session.status.state !== 'waiting') {
                session.status = { state: 'waiting', ...code, expiresAt: this.now() + 15 * 60_000 };
            }
        });
        session.cancel = run.cancel;
        this.sessions.set(session.id, session);
        const before = this.listAzureCliAccounts().catch(() => []);
        run.done.then(async () => {
            const known = new Set((await before).map(a => `${a.upn}|${a.tenant}`.toLowerCase()));
            const after = await this.listAzureCliAccounts();
            const added = after.find(a => !known.has(`${a.upn}|${a.tenant}`.toLowerCase())) ?? after.find(a => a.isActive);
            session.status = added
                ? { state: 'done', account: await this.addAzureCliAccount(added.upn, added.tenant) }
                : { state: 'failed', error: 'az login finished but listed no account.' };
        }).catch(error => {
            session.status = { state: 'failed', error: error instanceof Error ? error.message : String(error) };
        }).finally(() => this.ended(session.id));
        return this.publicSession(session);
    }

    // -- Sessions ----------------------------------------------------------------

    getSignIn(id: string): SignInSession | undefined {
        const session = this.sessions.get(id);
        return session && this.publicSession(session);
    }

    cancelSignIn(id: string): boolean {
        const session = this.sessions.get(id);
        session?.cancel?.();
        return !!session;
    }

    private publicSession(session: SignInSession): SignInSession {
        return { id: session.id, provider: session.provider, host: session.host, status: session.status };
    }

    private ended(id: string): void {
        const session = this.sessions.get(id);
        if (session) session.endedAt = this.now();
    }

    private prune(): void {
        for (const [id, session] of this.sessions) {
            if (session.endedAt !== undefined && this.now() - session.endedAt > SESSION_TTL_MS) this.sessions.delete(id);
        }
    }

    // -- Credentials -------------------------------------------------------------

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
            const adoAccount: AdoCliAccount | undefined = account.tenant && account.subscription
                ? { upn: account.login, tenant: account.tenant, subscription: account.subscription }
                : undefined;
            return { account, adoAccount };
        }
        const token = await this.store.secret(account.id);
        if (!token) throw new AccountNotSignedInError(account.host, account.login, 'its token is missing');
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
            const account = (await this.store.read()).accounts
                .find(a => a.provider === 'github' && a.host === host && a.login.toLowerCase() === login.toLowerCase());
            if (!account) throw new AccountNotSignedInError(host, login, 'not connected');
            const token = await this.store.secret(account.id);
            if (!token) throw new AccountNotSignedInError(host, login, 'its token is missing');
            return { host, login: account.login, token };
        }
        const { account, githubToken } = await this.credentialsFor(context);
        return account && githubToken ? { host, login: account.login, token: githubToken } : undefined;
    }

    /** Re-check every GitHub account with GitHub; marks revoked ones. */
    async verifyGitHubAccounts(): Promise<void> {
        const { accounts } = await this.store.read();
        for (const account of accounts.filter(a => a.provider === 'github')) {
            const token = await this.store.secret(account.id);
            let needsSignIn = !token;
            if (token) {
                try { await fetchGitHubUser({ token, host: account.host, fetch: this.fetch }); } catch (error) {
                    needsSignIn = error instanceof GitHubAuthError && error.status === 401;
                }
            }
            await this.store.update(file => {
                const a = file.accounts.find(x => x.id === account.id);
                if (a) a.needsSignIn = needsSignIn || undefined;
            });
        }
    }
}

/** Remote host for the accounts UI ("which host does this repo need"). */
export function accountHostFor(remoteUrl: string): string | null {
    return parseAccountRemote(remoteUrl)?.host ?? null;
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
 * The GitHub token for a remote: the connected account the resolver picks,
 * else the legacy providers.json token. `undefined` when neither exists.
 * Throws {@link AccountNotSignedInError} when the chosen account needs sign-in.
 */
export async function githubTokenFor(dataDir: string, context: AccountContext): Promise<string | undefined> {
    const { githubToken } = await getAccountsService(dataDir).credentialsFor(context);
    return githubToken ?? (await readProvidersConfig(dataDir)).providers.github?.token;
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
