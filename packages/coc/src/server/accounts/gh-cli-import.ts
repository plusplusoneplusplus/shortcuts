/**
 * One-time import of the accounts a GitHub CLI (`gh`) is signed in to. Lists
 * them from gh's `hosts.yml`; tokens come from the native auth SDK, which reads
 * gh's config file or the OS keychain entry gh wrote (no `gh` process).
 */

import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { loadYaml } from '@plusplusoneplusplus/coc-native';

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

/** Every (host, login) in a gh `hosts.yml`: the `users` map, plus the legacy single `user`. */
export function parseGhHostsYaml(text: string): GhCliAccount[] {
    let doc: unknown;
    try {
        doc = loadYaml(text);
    } catch {
        return [];
    }
    if (!doc || typeof doc !== 'object') return [];
    const accounts: GhCliAccount[] = [];
    const seen = new Set<string>();
    const add = (host: string, login: unknown) => {
        if (typeof login !== 'string' || !/^[A-Za-z0-9-]+$/.test(login)) return;
        const key = `${host}/${login.toLowerCase()}`;
        if (seen.has(key)) return;
        seen.add(key);
        accounts.push({ host, login });
    };
    for (const [rawHost, entry] of Object.entries(doc as Record<string, unknown>)) {
        if (!entry || typeof entry !== 'object') continue;
        const host = rawHost.toLowerCase();
        const { users, user } = entry as { users?: unknown; user?: unknown };
        if (users && typeof users === 'object') {
            for (const login of Object.keys(users)) add(host, login);
        }
        add(host, user);
    }
    return accounts;
}

/** The accounts the local gh is signed in to; empty when gh was never set up. */
export async function listGhCliAccounts(configDir = ghConfigDir()): Promise<GhCliAccount[]> {
    try {
        return parseGhHostsYaml(await fs.readFile(path.join(configDir, 'hosts.yml'), 'utf8'));
    } catch {
        return [];
    }
}
