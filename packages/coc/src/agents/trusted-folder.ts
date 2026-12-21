/**
 * Trusted Folder Management
 *
 * Manages the `trusted_folders` list in `~/.copilot/config.json` to
 * programmatically bypass the interactive folder trust confirmation dialog
 * that the Copilot CLI shows when working in a new directory.
 *
 * The config directory is determined by `XDG_CONFIG_HOME` or defaults
 * to `~/.copilot`.
 */

import * as path from 'path';
import * as os from 'os';
import { getAIServiceLogger } from './logger';
import { loadNativeCopilotTrust } from '@plusplusoneplusplus/coc-native';

/** Config directory name under home */
const CONFIG_DIR = '.copilot';
/** Config file name */
const CONFIG_FILE = 'config.json';

/** Override for home directory (used for testing) */
let homeDirectoryOverride: string | null = null;

/** Testing override for the home directory. */
export function setTrustedFolderHomeOverride(dir: string | null): void {
    homeDirectoryOverride = dir;
}

/**
 * Get the Copilot config directory path.
 * When a home override is set (testing), always uses that.
 * Otherwise respects XDG_CONFIG_HOME if set, falling back to ~/.copilot.
 */
function getConfigDir(): string {
    if (homeDirectoryOverride !== null) {
        return path.join(homeDirectoryOverride, CONFIG_DIR);
    }
    return process.env['XDG_CONFIG_HOME'] ?? path.join(os.homedir(), CONFIG_DIR);
}

export function getCopilotConfigDir(): string {
    return getConfigDir();
}

export function getCopilotConfigPath(): string {
    return path.join(getConfigDir(), CONFIG_FILE);
}

/**
 * Strip full-line `//` comments from JSONC content.
 *
 * Copilot CLI v1.0.40+ writes `~/.copilot/config.json` with leading `//`
 * comment lines. Plain `JSON.parse` rejects these, so we strip them first.
 * Only removes full-line `//` comments (not `//` inside strings).
 */
export function stripJsoncComments(text: string): string {
    return loadNativeCopilotTrust().stripJsoncComments(text);
}

/**
 * Check whether a folder is already trusted (present in trusted_folders).
 * Reading, comparing and normalizing run in Rust
 * (`coc-native` `rust/core/src/copilot/trusted_folders.rs`).
 */
export function isFolderTrusted(folder: string): boolean {
    return loadNativeCopilotTrust().isCopilotFolderTrusted(getCopilotConfigPath(), folder);
}

/**
 * Ensure a folder is registered as trusted in `~/.copilot/config.json`.
 *
 * If the folder is already in `trusted_folders`, this is a no-op.
 * Otherwise, the folder is appended to the list and the config file is
 * written back to disk (every other field kept).
 *
 * This prevents the Copilot CLI from showing the interactive
 * "Confirm folder trust" dialog when creating sessions for new directories.
 */
export function ensureFolderTrusted(folder: string): void {
    const aiLog = getAIServiceLogger();
    try {
        const result = loadNativeCopilotTrust().ensureCopilotFolderTrusted(getCopilotConfigPath(), folder);
        aiLog.debug({ folder: result.folder }, result.added ? 'Added folder to trusted_folders' : 'Folder is already trusted');
    } catch (error) {
        // Non-fatal: if we can't update config, the trust dialog will appear
        aiLog.debug({ err: error }, 'Failed to update trusted folder config');
    }
}
