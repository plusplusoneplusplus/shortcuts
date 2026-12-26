/**
 * One-time import of the accounts a GitHub CLI (`gh`) is signed in to. Lists
 * them from gh's `hosts.yml`; tokens come from the native auth SDK, which reads
 * gh's config file or the OS keychain entry gh wrote (no `gh` process).
 */

import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { GitHubAuthError, parseGhHosts } from '@plusplusoneplusplus/coc-native';

export interface GhCliAccount {
    host: string;
    login: string;
}

/** gh's config directory, as gh resolves it. */
export function ghConfigDir(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
    if (env.GH_CONFIG_DIR) return env.GH_CONFIG_DIR;
    if (env.XDG_CONFIG_HOME) return path.join(env.XDG_CONFIG_HOME, 'gh');
    if (platform === 'win32' && env.AppData) return path.join(env.AppData, 'GitHub CLI');
    return path.join(os.homedir(), '.config', 'gh');
}

/** The accounts the local gh is signed in to; empty when gh was never set up, an error that names the file when it can't be read. */
export async function listGhCliAccounts(configDir = ghConfigDir()): Promise<GhCliAccount[]> {
    const file = path.join(configDir, 'hosts.yml');
    let text: string;
    try {
        text = await fs.readFile(file, 'utf8');
    } catch (error) {
        const { code, message } = error as NodeJS.ErrnoException;
        if (code === 'ENOENT') {return [];}
        throw new GitHubAuthError(`Could not read the GitHub CLI's ${file}: ${code ?? message}`);
    }
    return parseGhHosts(text);
}
