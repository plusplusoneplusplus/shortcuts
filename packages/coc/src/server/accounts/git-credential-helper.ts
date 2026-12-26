/**
 * Connected GitHub accounts for Git run by agents (shell commands in chats).
 *
 * The server puts a Git credential helper into its own environment, which
 * every agent process and its shell commands inherit:
 *
 *   credential.https://<host>.helper       = ""            (reset)
 *   credential.https://<host>.helper       = !<node> <coc> git-credential --data-dir <dir>
 *   credential.https://<host>.useHttpPath  = true
 *
 * (with `COC_CLI_OWNER=server`: `!<coc-server> coc -- git-credential ...`)
 * for each host with a connected GitHub account. The environment holds no
 * token: `coc git-credential get` answers Git with the account the resolver
 * picks for that repository when Git asks (repo > project > owner rule > host
 * default), so an `env` in an agent shell shows nothing secret and a changed
 * choice applies to the next command. Per-repo and per-project choices come
 * from `accounts-git-roots.json`, which maps repo folders to their workspace
 * and project and is written by the server when accounts, repos or projects change. A host with no connected account
 * keeps the machine's own helpers. Azure DevOps keeps the machine's helpers
 * (Git Credential Manager) for now. While `accounts.json` is damaged no host's
 * account is known, so the helper is set for every host and Git over HTTPS
 * fails instead of using the machine's credentials.
 */

import * as fs from 'fs';
import * as path from 'path';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { credentialRequestRemote, execGitAsync, findCocServerBinary, gitCredentialHelperEnv, parseCredentialRequest } from '@plusplusoneplusplus/coc-native';
import { startedWithRustCli } from '../../cli-owner';
import { getAccountsService } from './accounts-service';
import { accountContextForRoot } from './git-credentials';
import { onAccountsChanged } from './accounts-store';
import type { ServerChangeFeed } from '../rpc/change-feed';

export const GIT_ROOTS_FILE = 'accounts-git-roots.json';

interface GitRootEntry { root: string; repoId: string; projectId?: string }

function norm(p: string): string {
    const resolved = path.resolve(p).replace(/[\\/]+$/, '');
    return process.platform === 'win32' || process.platform === 'darwin' ? resolved.toLowerCase() : resolved;
}

/** `norm` of the folder's real path: Git names a folder without the links or Windows short names in it. */
function realNorm(p: string): string {
    try {
        return norm(fs.realpathSync.native(p));
    } catch {
        return norm(p);
    }
}

let rootsWrite: Promise<unknown> = Promise.resolve();

/** Write the folder -> workspace/project map the helper reads, after any write still running. */
export function writeGitRootsMap(dataDir: string, store: Pick<ProcessStore, 'getWorkspaces'>): Promise<void> {
    const write = rootsWrite.then(() => writeGitRoots(dataDir, store));
    rootsWrite = write.catch(() => undefined);
    return write;
}

async function writeGitRoots(dataDir: string, store: Pick<ProcessStore, 'getWorkspaces'>): Promise<void> {
    const entries: GitRootEntry[] = [];
    for (const ws of await store.getWorkspaces()) {
        const context = await accountContextForRoot(dataDir, store, ws.rootPath, async () => '');
        if (context?.repoId) entries.push({ root: ws.rootPath, repoId: context.repoId, ...(context.projectId ? { projectId: context.projectId } : {}) });
    }
    const file = path.join(dataDir, GIT_ROOTS_FILE);
    await fs.promises.mkdir(dataDir, { recursive: true });
    await fs.promises.writeFile(`${file}.tmp`, JSON.stringify(entries));
    await fs.promises.rename(`${file}.tmp`, file);
}

function readGitRootsMap(dataDir: string): GitRootEntry[] {
    try {
        const parsed = JSON.parse(fs.readFileSync(path.join(dataDir, GIT_ROOTS_FILE), 'utf8'));
        return Array.isArray(parsed) ? parsed : [];
    } catch {
        return [];
    }
}

export interface HelperDeps {
    /** Top-level folder of the repository Git runs in (tests replace it). */
    topLevel?: (cwd: string) => Promise<string | undefined>;
}

/**
 * The `username`/`password` to give Git for a `get` request, or `undefined`
 * to say nothing. Throws when the chosen account is not signed in, so Git
 * fails instead of trying other credentials.
 */
export async function credentialForRequest(
    dataDir: string,
    request: Record<string, string>,
    cwd: string,
    deps: HelperDeps = {},
): Promise<{ username: string; password: string } | undefined> {
    const remoteUrl = credentialRequestRemote(request);
    if (!remoteUrl) return undefined;
    const topLevel = await (deps.topLevel ?? (async dir => (await execGitAsync(['rev-parse', '--show-toplevel'], dir, { timeout: 5_000 })).trim()))(cwd).catch(() => undefined);
    const roots = topLevel ? readGitRootsMap(dataDir) : [];
    const entry = topLevel ? roots.find(e => norm(e.root) === norm(topLevel)) ?? roots.find(e => realNorm(e.root) === realNorm(topLevel)) : undefined;
    const { account, githubToken } = await getAccountsService(dataDir).credentialsFor({
        remoteUrl,
        ...(entry ? { repoId: entry.repoId, ...(entry.projectId ? { projectId: entry.projectId } : {}) } : {}),
    });
    if (!account || !githubToken) return undefined;
    return { username: account.login, password: githubToken };
}

/** `coc git-credential <operation>`: answer `get`, ignore `store`/`erase`. */
export async function runGitCredentialHelper(
    dataDir: string,
    operation: string,
    io: { input: string; cwd: string; write: (text: string) => void },
    deps: HelperDeps = {},
): Promise<number> {
    if (operation !== 'get') return 0;
    const credential = await credentialForRequest(dataDir, parseCredentialRequest(io.input), io.cwd, deps);
    if (credential) io.write(`username=${credential.username}\npassword=${credential.password}\n`);
    return 0;
}

/** The built `coc` command line script (`dist/index.js`) next to this module, whatever started the server. */
export function cocCliPath(): string {
    return path.join(__dirname, '..', '..', 'index.js');
}

let baseEnv: NodeJS.ProcessEnv | undefined;
let applied: string[] = [];

/**
 * Point Git in every process this server starts at the helper, for the hosts
 * that have a connected GitHub account now, or at every host when that can't be
 * read (then it throws once done). Call again after accounts change.
 * Does nothing when the built CoC command line script can't be found (tests, dev runs from source).
 */
export async function applyAgentGitCredentials(dataDir: string, cli = cocCliPath(), env: NodeJS.ProcessEnv = process.env, rustCli = startedWithRustCli()): Promise<void> {
    const hosts = await getAccountsService(dataDir).store.read().then(
        ({ accounts }) => ({ names: accounts.filter(a => a.provider === 'github').map(a => a.host), error: undefined }),
        (error: unknown) => ({ names: null, error }),
    );
    if (!baseEnv) baseEnv = { GIT_CONFIG_COUNT: env.GIT_CONFIG_COUNT };
    for (const key of applied) delete env[key];
    if (baseEnv.GIT_CONFIG_COUNT === undefined) delete env.GIT_CONFIG_COUNT; else env.GIT_CONFIG_COUNT = baseEnv.GIT_CONFIG_COUNT;
    applied = [];
    if (cli && fs.existsSync(cli)) {
        // Agents never see the switch, so the command itself says who answers. A missing
        // binary fails Git with its name; Node doesn't take over.
        const cocServer = rustCli ? findCocServerBinary(env) ?? 'coc-server' : undefined;
        const next = gitCredentialHelperEnv(hosts.names, { node: process.execPath, cli, dataDir, electron: Boolean(process.versions.electron), cocServer }, baseEnv.GIT_CONFIG_COUNT);
        for (const [key, value] of Object.entries(next)) {
            env[key] = value;
            if (key !== 'GIT_CONFIG_COUNT') applied.push(key);
        }
    }
    if (hosts.error) throw hosts.error;
}

/**
 * Server start: write the roots map and apply the helper (awaited, so nothing
 * is still writing into the data dir once startup returns), then re-apply
 * both whenever accounts change. Without a connected GitHub account nothing
 * is written. Returns a disposer.
 */
export async function startAgentGitCredentials(dataDir: string, store: Pick<ProcessStore, 'getWorkspaces'>, onError: (error: unknown) => void = () => undefined): Promise<() => void> {
    const refresh = async () => {
        try {
            if (await hasGitHubAccount(dataDir)) await writeGitRootsMap(dataDir, store);
            await applyAgentGitCredentials(dataDir);
        } catch (error) {
            onError(error);
        }
    };
    await refresh();
    return onAccountsChanged(dataDir, () => { void refresh(); });
}

/**
 * Rewrite the roots map whenever repos or projects change, so a repo's or
 * project's own account applies to agents' Git at once. Changes that come while
 * one write waits share it. Returns a disposer.
 */
export function keepGitRootsCurrent(
    dataDir: string, store: Pick<ProcessStore, 'getWorkspaces'>, changes: Pick<ServerChangeFeed, 'listen'>, onError: (error: unknown) => void = () => undefined,
): () => void {
    let waiting = false;
    let stopped = false;
    const stopListening = changes.listen(topic => {
        if (topic !== 'repos' || waiting) return;
        waiting = true;
        setImmediate(() => {
            waiting = false;
            if (stopped) return;
            hasGitHubAccount(dataDir).then(connected => connected ? writeGitRootsMap(dataDir, store) : undefined).catch(onError);
        });
    });
    return () => { stopped = true; stopListening(); };
}

/** False also when the accounts can't be read; the helper reports that itself. */
function hasGitHubAccount(dataDir: string): Promise<boolean> {
    return getAccountsService(dataDir).store.read().then(({ accounts }) => accounts.some(a => a.provider === 'github'), () => false);
}

/** Test hook: forget what {@link applyAgentGitCredentials} saw. */
export function resetAgentGitCredentialsForTests(): void {
    baseEnv = undefined;
    applied = [];
}
