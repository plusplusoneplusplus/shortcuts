/**
 * This server's own Git sign-ins for sandbox clones, per host.
 *
 * - A host with a connected account (Settings > Accounts): that account, as
 *   an HTTP header on clone/fetch (`how: 'account'`). Owner rules and host
 *   defaults apply to the repository URL; a chosen account that is not
 *   signed in fails the clone rather than falling back.
 * - Azure DevOps (`dev.azure.com`, `*.visualstudio.com`) with no connected
 *   account: a bearer token from the active Azure CLI sign-in (`how: 'az'`).
 * - Any other host: the machine's Git credentials, not checked (`how: 'git'`).
 *
 * Credentials never come from the server that asked for the sandbox.
 */

import type { AccountContext } from '@plusplusoneplusplus/coc-git-providers';
import type { SandboxHostAuth } from '@plusplusoneplusplus/coc-shared/coc';
import type { GitCredentialSource } from '@plusplusoneplusplus/coc-sandboxes';
import { resolveAdoAccessTokenValue } from '@plusplusoneplusplus/coc-git-providers';
import { gitAuthHeader } from '../accounts/git-credentials';

const CHECK_TTL_MS = 60_000;

export function isAdoHost(host: string): boolean {
    return host === 'dev.azure.com' || host.endsWith('.visualstudio.com');
}

export interface SandboxGitCredentialsOptions {
    dataDir: string;
    /** Header for a connected account, `undefined` when none applies (tests replace it). */
    accountHeader?: (context: AccountContext) => Promise<string | undefined>;
    /** Bearer token for the active Azure CLI account (tests replace it). */
    adoToken?: () => Promise<string>;
    now?: () => number;
}

export function createSandboxGitCredentials(options: SandboxGitCredentialsOptions): GitCredentialSource {
    const accountHeader = options.accountHeader ?? (context => gitAuthHeader(options.dataDir, context));
    const adoToken = options.adoToken ?? (() => resolveAdoAccessTokenValue({ dataDir: options.dataDir }));
    const now = options.now ?? Date.now;
    const checked = new Map<string, { at: number; result: SandboxHostAuth }>();

    const headerFor = async (host: string, repoUrl?: string): Promise<string | undefined> => {
        const header = await accountHeader({ remoteUrl: repoUrl ?? `https://${host}/` });
        if (header) {return header;}
        if (!isAdoHost(host)) {return undefined;}
        const token = await adoToken();
        return token ? `Authorization: Bearer ${token}` : undefined;
    };

    const checkNow = async (host: string): Promise<SandboxHostAuth> => {
        try {
            if (await accountHeader({ remoteUrl: `https://${host}/` })) {return { host, ok: true, how: 'account' };}
        } catch {
            return { host, ok: false, how: 'account' };
        }
        if (isAdoHost(host)) {
            const ok = await adoToken().then(token => token.length > 0, () => false);
            return { host, ok, how: 'az' };
        }
        return { host, ok: true, how: 'git' };
    };

    return {
        headerFor,
        async check(host) {
            const cached = checked.get(host);
            if (cached && now() - cached.at < CHECK_TTL_MS) {return cached.result;}
            const result = await checkNow(host);
            checked.set(host, { at: now(), result });
            return result;
        },
    };
}
