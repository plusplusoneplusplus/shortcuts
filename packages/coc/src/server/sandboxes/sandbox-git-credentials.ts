/**
 * This server's own Git sign-ins for sandbox clones, per host.
 *
 * - Azure DevOps (`dev.azure.com`, `*.visualstudio.com`): a bearer token from
 *   the Azure CLI sign-in (the same resolver the PR banner uses), sent as an
 *   HTTP header on clone/fetch only.
 * - GitHub: the machine's Git credentials as they are; the check reports
 *   whether the GitHub CLI is signed in.
 * - Any other host: the machine's Git credentials, not checked.
 *
 * Credentials never come from the server that asked for the sandbox.
 */

import { execFile } from 'child_process';
import type { SandboxHostAuth } from '@plusplusoneplusplus/coc-client';
import type { GitCredentialSource } from '@plusplusoneplusplus/coc-sandboxes';
import { resolveAdoAccessTokenValue } from '@plusplusoneplusplus/coc-git-providers';

const CHECK_TTL_MS = 60_000;
const GH_TIMEOUT_MS = 10_000;

export function isAdoHost(host: string): boolean {
    return host === 'dev.azure.com' || host.endsWith('.visualstudio.com');
}

export interface SandboxGitCredentialsOptions {
    dataDir: string;
    /** Bearer token for Azure DevOps (tests replace it). */
    adoToken?: () => Promise<string>;
    /** Whether the GitHub CLI is signed in for `host` (tests replace it). */
    ghSignedIn?: (host: string) => Promise<boolean>;
    now?: () => number;
}

const defaultGhSignedIn = (host: string): Promise<boolean> => new Promise(resolve => {
    execFile('gh', ['auth', 'token', '--hostname', host], { timeout: GH_TIMEOUT_MS, windowsHide: true }, (error, stdout) => {
        resolve(!error && stdout.trim().length > 0);
    });
});

export function createSandboxGitCredentials(options: SandboxGitCredentialsOptions): GitCredentialSource {
    const adoToken = options.adoToken ?? (() => resolveAdoAccessTokenValue({ dataDir: options.dataDir }));
    const ghSignedIn = options.ghSignedIn ?? defaultGhSignedIn;
    const now = options.now ?? Date.now;
    const checked = new Map<string, { at: number; result: SandboxHostAuth }>();

    const checkNow = async (host: string): Promise<SandboxHostAuth> => {
        if (isAdoHost(host)) {
            const ok = await adoToken().then(token => token.length > 0, () => false);
            return { host, ok, how: 'az' };
        }
        if (host === 'github.com') {
            return { host, ok: await ghSignedIn(host).catch(() => false), how: 'gh' };
        }
        return { host, ok: true, how: 'git' };
    };

    return {
        async headerFor(host) {
            if (!isAdoHost(host)) {return undefined;}
            const token = await adoToken();
            return token ? `Authorization: Bearer ${token}` : undefined;
        },
        async check(host) {
            const cached = checked.get(host);
            if (cached && now() - cached.at < CHECK_TTL_MS) {return cached.result;}
            const result = await checkNow(host);
            checked.set(host, { at: now(), result });
            return result;
        },
    };
}
