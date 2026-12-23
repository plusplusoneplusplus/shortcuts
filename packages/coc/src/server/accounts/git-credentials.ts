/**
 * Connected accounts for Git over HTTPS (clone, fetch, pull, push).
 *
 * The account the resolver picks for a remote becomes one
 * `http.https://<host>/.extraheader` set through `GIT_CONFIG_*` environment
 * on that one Git process: GitHub as Basic `x-access-token:<token>`, Azure
 * DevOps as a Bearer token from the Azure CLI for the chosen account. Nothing
 * is written to any Git config file, and the token never appears in argv.
 * The account is then the only sign-in for that host: a refused token is an
 * error, and Git never goes on to the machine's own credentials. A remote with
 * no connected account (or an SSH remote) keeps those.
 */

import { getGitNetworkEnvProvider, setGitNetworkEnvProvider, type GitNetworkEnvProvider } from '@plusplusoneplusplus/coc-native';
import * as path from 'path';
import type { AccountContext } from '@plusplusoneplusplus/coc-native';
import { gitExtraHeaderKey, resolveAdoAccessTokenValue } from '@plusplusoneplusplus/coc-native';
import { type ProcessStore } from '@plusplusoneplusplus/forge';
import { execGitAsync } from '@plusplusoneplusplus/coc-native';
import { getAccountsService } from './accounts-service';
import { isRepoGroupWorkspaceId, readRepoGroup } from '../workspaces/repo-group-workspace';

export interface GitHeaderDeps {
    /** Azure DevOps bearer token for an account (tests replace it). */
    adoToken?: (options: Parameters<typeof resolveAdoAccessTokenValue>[0]) => Promise<string>;
}

/**
 * The `Authorization` header Git should send to the remote's host, or
 * `undefined` when no connected account applies. Throws when the chosen
 * account is not signed in (`AccountNotSignedInError`).
 */
export async function gitAuthHeader(dataDir: string, context: AccountContext, deps: GitHeaderDeps = {}): Promise<string | undefined> {
    const { account, githubToken, adoAccount } = await getAccountsService(dataDir).credentialsFor(context);
    if (!account) return undefined;
    if (githubToken) return `Authorization: Basic ${Buffer.from(`x-access-token:${githubToken}`).toString('base64')}`;
    if (account.provider === 'ado') {
        const token = await (deps.adoToken ?? resolveAdoAccessTokenValue)({ dataDir, account: adoAccount });
        return token ? `Authorization: Bearer ${token}` : undefined;
    }
    return undefined;
}

/**
 * Environment that makes Git send `header`, and no other sign-in, to the https
 * host of `remoteUrl`; `undefined` for other URLs.
 */
export function gitHeaderEnv(remoteUrl: string, header: string | undefined): Record<string, string> | undefined {
    const key = header && gitExtraHeaderKey(remoteUrl);
    if (!key) return undefined;
    const host = key.slice('http.'.length, -'/.extraheader'.length);
    return {
        GIT_CONFIG_COUNT: '2',
        GIT_CONFIG_KEY_0: key,
        GIT_CONFIG_VALUE_0: header,
        // An empty helper drops the ones configured before it.
        GIT_CONFIG_KEY_1: `credential.${host}.helper`,
        GIT_CONFIG_VALUE_1: '',
        GIT_ASKPASS: '',
    };
}

function samePath(a: string, b: string): boolean {
    const norm = (p: string) => {
        const resolved = path.resolve(p).replace(/[\\/]+$/, '');
        return process.platform === 'win32' || process.platform === 'darwin' ? resolved.toLowerCase() : resolved;
    };
    return norm(a) === norm(b);
}

export interface RepoAccountContext extends AccountContext {
    remoteUrl: string;
}

/**
 * The account context for a repository folder: its `origin` URL, its
 * workspace id (per-repo choice) and, when exactly one project holds the
 * repo, that project (per-project choice). `undefined` without an origin.
 */
export async function accountContextForRoot(
    dataDir: string,
    store: Pick<ProcessStore, 'getWorkspaces'>,
    repoRoot: string,
    readOrigin: (root: string) => Promise<string> = root => execGitAsync(['remote', 'get-url', 'origin'], root, { timeout: 5_000 }),
): Promise<RepoAccountContext | undefined> {
    const workspaces = await store.getWorkspaces();
    const workspace = workspaces.find(w => !isRepoGroupWorkspaceId(w.id) && samePath(w.rootPath, repoRoot));
    const remoteUrl = (workspace?.remoteUrl || (await readOrigin(repoRoot).catch(() => ''))).trim();
    if (!remoteUrl) return undefined;
    if (!workspace) return { remoteUrl };
    const projects = workspaces
        .filter(w => isRepoGroupWorkspaceId(w.id) && readRepoGroup(dataDir, w.id)?.members.includes(workspace.id))
        .map(w => w.id);
    return { remoteUrl, repoId: workspace.id, ...(projects.length === 1 ? { projectId: projects[0] } : {}) };
}

/** `GIT_CONFIG_*` environment for a network Git command in `repoRoot`, or `undefined`. */
export async function gitNetworkEnvForRoot(
    dataDir: string,
    store: Pick<ProcessStore, 'getWorkspaces'>,
    repoRoot: string,
    deps: GitHeaderDeps = {},
): Promise<Record<string, string> | undefined> {
    const context = await accountContextForRoot(dataDir, store, repoRoot);
    if (!context) return undefined;
    return gitHeaderEnv(context.remoteUrl, await gitAuthHeader(dataDir, context, deps));
}

/**
 * Make every fetch/pull/push CoC runs use the connected account for the repo.
 * Returns a disposer that unregisters it (if it is still the registered one).
 */
export function registerGitNetworkCredentials(dataDir: string, store: Pick<ProcessStore, 'getWorkspaces'>): () => void {
    const provider: GitNetworkEnvProvider = root => gitNetworkEnvForRoot(dataDir, store, root);
    setGitNetworkEnvProvider(provider);
    return () => { if (getGitNetworkEnvProvider() === provider) setGitNetworkEnvProvider(undefined); };
}
