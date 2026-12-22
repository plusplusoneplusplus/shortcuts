/**
 * Downloads GitHub repos for plugins and marketplaces over REST with the
 * account the accounts resolver picks for the repo (no gh, no git, no SSH).
 */

import { githubApiBase } from '@plusplusoneplusplus/coc-native';

export type PluginFetch = (url: string, init?: { headers?: Record<string, string>; signal?: AbortSignal; redirect?: 'follow' }) => Promise<{
    ok: boolean;
    status: number;
    json(): Promise<unknown>;
    arrayBuffer(): Promise<ArrayBuffer>;
}>;

/** Token for a repo remote, or undefined for anonymous access. Throws when the chosen account is not signed in. */
export type RepoTokenResolver = (remoteUrl: string) => Promise<{ token?: string; login?: string }>;

export class PluginSourceAccessError extends Error {
    constructor(readonly repo: string, readonly status: number, login?: string) {
        super(status === 404 || status === 403 || status === 401
            ? `No connected account can read ${repo}${login ? ` (tried ${login})` : ''}. Connect an account that has access in Settings > Accounts.`
            : `GitHub returned HTTP ${status} for ${repo}`);
        this.name = 'PluginSourceAccessError';
    }
}

export interface GitHubRepoRef { host: string; owner: string; repo: string }

/** `mode` is the git file mode; "120000" is a symlink. */
export interface GitHubTreeEntry { path: string; mode: string; type: 'blob' | 'tree' | 'commit' }

const TIMEOUT_MS = 60_000;
/** GitHub caps tarballs well above this; plugins are small. */
const MAX_TARBALL_BYTES = 256 * 1024 * 1024;

export class GitHubSource {
    constructor(
        private readonly tokenFor: RepoTokenResolver,
        private readonly fetchImpl: PluginFetch = globalThis.fetch as unknown as PluginFetch,
    ) {}

    private async get(repo: GitHubRepoRef, apiPath: string, accept = 'application/vnd.github+json') {
        const name = `${repo.owner}/${repo.repo}`;
        const { token, login } = await this.tokenFor(`https://${repo.host}/${name}`);
        const headers: Record<string, string> = { Accept: accept, 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'coc-plugins' };
        if (token) headers.Authorization = `Bearer ${token}`;
        const res = await this.fetchImpl(`${githubApiBase(repo.host)}/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}${apiPath}`, {
            headers, signal: AbortSignal.timeout(TIMEOUT_MS), redirect: 'follow',
        });
        if (!res.ok) throw new PluginSourceAccessError(name, res.status, login);
        return { res, login };
    }

    /** Commit sha for `ref` (branch, tag or sha), or for the default branch when omitted. */
    async resolveSha(repo: GitHubRepoRef, ref?: string): Promise<{ sha: string; login?: string }> {
        const target = ref ?? 'HEAD';
        const { res, login } = await this.get(repo, `/commits/${encodeURIComponent(target)}`);
        const sha = (await res.json() as { sha?: unknown }).sha;
        if (typeof sha !== 'string' || !/^[0-9a-f]{40}$/.test(sha)) throw new Error(`GitHub returned no commit for ${repo.owner}/${repo.repo}@${target}`);
        return { sha, ...(login ? { login } : {}) };
    }

    /** Every path in the repo at `sha`, or undefined when GitHub cut the list short. */
    async tree(repo: GitHubRepoRef, sha: string): Promise<GitHubTreeEntry[] | undefined> {
        const { res } = await this.get(repo, `/git/trees/${sha}?recursive=1`);
        const body = await res.json() as { tree?: GitHubTreeEntry[]; truncated?: boolean };
        return body.truncated ? undefined : body.tree;
    }

    /** One file's content at `sha`. */
    async file(repo: GitHubRepoRef, sha: string, filePath: string): Promise<Buffer> {
        const encoded = filePath.split('/').map(encodeURIComponent).join('/');
        const { res } = await this.get(repo, `/contents/${encoded}?ref=${sha}`, 'application/vnd.github.raw+json');
        return Buffer.from(await res.arrayBuffer());
    }

    /** Gzipped tarball of the repo at `sha`. */
    async tarball(repo: GitHubRepoRef, sha: string): Promise<Buffer> {
        const { res } = await this.get(repo, `/tarball/${sha}`, 'application/vnd.github+json');
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length > MAX_TARBALL_BYTES) throw new Error(`${repo.owner}/${repo.repo} is larger than ${MAX_TARBALL_BYTES / 1024 / 1024} MB`);
        return buf;
    }
}
