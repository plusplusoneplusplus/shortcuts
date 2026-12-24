/**
 * Where a data dir's GitHub tokens are kept: auth-sdk's token store, which
 * renews the ones GitHub expires. Mac, Windows and desktop Linux use the
 * system's own secret store; `<dataDir>/accounts-secrets.json` (mode 0600)
 * holds whatever that store does not. Headless Linux uses the file alone,
 * because a keyring there can stay locked after a restart.
 */

import * as fs from 'fs';
import * as path from 'path';
import { GitHubTokenStore } from '@plusplusoneplusplus/coc-native';

/** `COC_SECRET_STORE=file` keeps tokens out of the system's secret store. */
export function usesSystemSecretStore(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): boolean {
    if (env.COC_SECRET_STORE === 'file') return false;
    return platform === 'darwin' || platform === 'win32' || Boolean(env.DISPLAY || env.WAYLAND_DISPLAY);
}

/** Where `dataDir`'s tokens are. coc-server opens the same store with these. */
export function githubTokenStoreOptions(dataDir: string): ConstructorParameters<typeof GitHubTokenStore>[0] {
    const root = path.resolve(dataDir);
    const coordinationDirectory = path.join(root, 'auth', 'github', 'locks');
    fs.mkdirSync(coordinationDirectory, { recursive: true, mode: 0o700 });
    return {
        namespace: root,
        file: path.join(root, 'accounts-secrets.json'),
        coordinationDirectory,
        osStore: usesSystemSecretStore(),
    };
}

export function openGitHubTokenStore(dataDir: string): GitHubTokenStore {
    return new GitHubTokenStore(githubTokenStoreOptions(dataDir));
}
