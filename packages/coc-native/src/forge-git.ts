import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import type { NativeAddonStatus } from './types';

const FUNCTIONS = [
    'forgeGitParseVersion', 'forgeGitIsMergeTreeConflict', 'forgeGitPushFailureDetail',
    'forgeGitIsPushUpToDate', 'forgeGitParseSymrefDefaultBranch', 'forgeGitSplitTokens',
    'forgeGitParseConfigValues', 'forgeGitParseBehindAhead', 'forgeGitIsValidCommitHash',
    'forgeGitIsCherryPickConflict', 'forgeGitIsAmConflict', 'forgeGitParseNameList',
] as const;

export type NativeForgeGitAddon = Pick<typeof Bindings, typeof FUNCTIONS[number]>;

function isForgeGitAddon(addon: unknown): addon is NativeForgeGitAddon {
    const candidate = addon as NativeForgeGitAddon | null;
    return !!candidate && FUNCTIONS.every(name => typeof candidate[name] === 'function');
}

export function loadNativeForgeGit(): NativeForgeGitAddon {
    const addon = loadNativeAddon();
    if (isForgeGitAddon(addon)) return addon;
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} does not export the forge git capability.\n` +
        'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

export function nativeForgeGitStatus(): NativeAddonStatus {
    const status = nativeAddonStatus();
    if (!status.loaded || isForgeGitAddon(loadNativeAddon())) return status;
    return { loaded: false, binaryPath: status.binaryPath, reason: 'Missing forge git capability' };
}

/** `git version` output to [major, minor], or undefined when unreadable. */
export function forgeGitParseVersion(text: string): [number, number] | undefined {
    const version = loadNativeForgeGit().forgeGitParseVersion(text);
    return version ? [version[0], version[1]] : undefined;
}

/** True for a `merge-tree --write-tree` failure message with nothing after `failed:`. */
export function forgeGitIsMergeTreeConflict(message: string): boolean {
    return loadNativeForgeGit().forgeGitIsMergeTreeConflict(message);
}

/** `git push` failure text with progress and host hints removed. */
export function forgeGitPushFailureDetail(text: string): string {
    return loadNativeForgeGit().forgeGitPushFailureDetail(text);
}

export function forgeGitIsPushUpToDate(text: string): boolean {
    return loadNativeForgeGit().forgeGitIsPushUpToDate(text);
}

/** Branch name from `ls-remote --symref origin HEAD` output. */
export function forgeGitParseSymrefDefaultBranch(output: string): string | undefined {
    return loadNativeForgeGit().forgeGitParseSymrefDefaultBranch(output) ?? undefined;
}

/** Non-empty pieces of `text` split on whitespace. */
export function forgeGitSplitTokens(text: string): string[] {
    return loadNativeForgeGit().forgeGitSplitTokens(text);
}

/** Trimmed, non-blank lines of `git config --get-all` output. */
export function forgeGitParseConfigValues(output: string): string[] {
    return loadNativeForgeGit().forgeGitParseConfigValues(output);
}

/** `rev-list --left-right --count` output to `{ behind, ahead }`. */
export function forgeGitParseBehindAhead(output: string): { behind: number; ahead: number } {
    const [behind, ahead] = loadNativeForgeGit().forgeGitParseBehindAhead(output);
    return { behind, ahead };
}

/** A 4 to 40 character hex commit hash. */
export function forgeGitIsValidCommitHash(text: string): boolean {
    return loadNativeForgeGit().forgeGitIsValidCommitHash(text);
}

/** A cherry-pick failure message that mentions a conflict. */
export function forgeGitIsCherryPickConflict(message: string): boolean {
    return loadNativeForgeGit().forgeGitIsCherryPickConflict(message);
}

/** A `git am` failure message that points at a conflict or a failed patch. */
export function forgeGitIsAmConflict(message: string): boolean {
    return loadNativeForgeGit().forgeGitIsAmConflict(message);
}

/** Non-empty lines of git output (`trim().split('\n').filter(Boolean)`). */
export function forgeGitParseNameList(output: string): string[] {
    return loadNativeForgeGit().forgeGitParseNameList(output);
}
