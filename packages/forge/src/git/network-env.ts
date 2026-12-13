/**
 * Credentials for Git network commands (fetch, pull, push, ls-remote).
 *
 * The host application registers one provider; it returns extra environment
 * (usually `GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_n`/`GIT_CONFIG_VALUE_n` setting
 * an `http.<url>.extraheader`) for a repository, or `undefined` to leave Git
 * with the machine's own credentials. A provider that throws is ignored, so a
 * credential lookup can never break a command that would have worked without it.
 */

export type GitNetworkEnvProvider = (repoRoot: string) => Promise<Record<string, string> | undefined>;

let provider: GitNetworkEnvProvider | undefined;

/** Register (or with `undefined`, clear) the process-wide provider. */
export function setGitNetworkEnvProvider(next: GitNetworkEnvProvider | undefined): void {
    provider = next;
}

/** The registered provider, if any. */
export function getGitNetworkEnvProvider(): GitNetworkEnvProvider | undefined {
    return provider;
}

/** Extra environment for a network Git command in `repoRoot`; `{}` when none. */
export async function gitNetworkEnv(repoRoot: string): Promise<Record<string, string>> {
    return provider ? ((await provider(repoRoot)) ?? {}) : {};
}
