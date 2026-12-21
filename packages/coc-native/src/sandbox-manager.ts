/**
 * The sandbox manager's decisions and its own filesystem work (location,
 * shared clone paths, quotas, disk reservations, status, upkeep, spare
 * checkouts, setup outcomes, ignored-file selection, worktree membership),
 * from `rust/core/src/sandbox_manager.rs`. CoC's `SandboxManager`
 * orchestration (`packages/coc/src/server/sandboxes/sandbox-manager.ts`)
 * calls these; it keeps the Git and setup runners, locks and timers.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import type { NativeAddonStatus } from './types';
import { sandboxRepoKey } from './sandbox-cache';
import type { ParsedRepoUrl } from './sandbox-repo-url';

const FUNCTIONS = [
    'sandboxResolveLocation', 'sandboxClonePath', 'sandboxWarmStatePath', 'sandboxRepoLimitsByKey', 'sandboxAdmissionError',
    'sandboxDiskShortfall', 'sandboxFitsDisk', 'sandboxCheckoutBytes', 'sandboxDiskFreeBytes', 'sandboxStatusSummary',
    'sandboxCachedRepos', 'sandboxHostLimits', 'sandboxParkedExpired', 'sandboxIdle', 'sandboxCacheToDrop', 'sandboxTrashEntries',
    'sandboxReadSpare', 'sandboxWriteSpare', 'sandboxSpareCandidates', 'sandboxClaimSpareFile', 'sandboxPrewarmPlan', 'sandboxSpareRoot',
    'sandboxReusableWarmSetup', 'sandboxSetupOutcome', 'sandboxCopyErrorMessage', 'sandboxCopyCandidates', 'sandboxMaxCopied',
    'sandboxRecordTitle', 'sandboxGitAuthEnv', 'sandboxWantsAuthHeader', 'sandboxWorktrees', 'sandboxRealPath', 'sandboxIsInside', 'sandboxPrepareRoot',
    'sandboxCommonDirIsClone',
] as const;

export type NativeSandboxManagerAddon = Pick<typeof Bindings, typeof FUNCTIONS[number]>;
export type SandboxSpare = Bindings.NativeSandboxSpare;
export type SandboxSetupInfo = Bindings.NativeSandboxSetup;
export type SandboxUpkeepRecord = Bindings.NativeSandboxUpkeepRecord;
export type SandboxStatusInput = Bindings.NativeSandboxStatusInput;
export type SandboxStatusSummary = Bindings.NativeSandboxStatusSummary;
export type SandboxCachedRepo = Bindings.NativeSandboxCachedRepo;
export type SandboxPrewarmPlan = Bindings.NativeSandboxPrewarmPlan;
export type SandboxSpareCandidate = Bindings.NativeSandboxSpareCandidate;

function isSandboxManagerAddon(addon: unknown): addon is NativeSandboxManagerAddon {
    const candidate = addon as NativeSandboxManagerAddon | null;
    return !!candidate && FUNCTIONS.every(name => typeof candidate[name] === 'function');
}

export function loadNativeSandboxManager(): NativeSandboxManagerAddon {
    const addon = loadNativeAddon();
    if (isSandboxManagerAddon(addon)) return addon;
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} does not export the sandbox manager capability.\n` +
        'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

export function nativeSandboxManagerStatus(): NativeAddonStatus {
    const status = nativeAddonStatus();
    if (!status.loaded || isSandboxManagerAddon(loadNativeAddon())) return status;
    return { loaded: false, binaryPath: status.binaryPath, reason: 'Missing sandbox manager capability' };
}

const native = loadNativeSandboxManager;

/**
 * Where sandboxes and Git worktree sets are made (`sandboxes.location`).
 * Empty means `<dataDir>/sandboxes`; a leading `~` is the home folder; a
 * relative path is taken from the data directory.
 */
export function resolveSandboxLocation(dataDir: string, location: string | undefined): string {
    return native().sandboxResolveLocation(dataDir, location);
}

/**
 * Shared bare clone of a URL under a sandbox location:
 * `<location>/repos/<name>-<8 hex>.git` (a clone made before slugs, at
 * `<location>/repos/<host>/<path>.git`, is used where it already exists).
 * Throws when the URL does not parse.
 */
export function sandboxClonePath(location: string, url: string): string {
    return native().sandboxClonePath(location, url);
}

/** `<location>/warm/<clone slug>.json`: the state of a shared clone's spare checkout. */
export function sandboxWarmStatePath(location: string, clone: string): string {
    return native().sandboxWarmStatePath(location, clone);
}

/** `host/owner/repo` for a parsed URL, lowercased: the key per-repo limits use. */
export function sandboxRepoKeyOf(parsed: Pick<ParsedRepoUrl, 'host' | 'segments'>): string {
    return sandboxRepoKey(parsed.host, parsed.segments);
}

/**
 * Parse `sandboxes.repoLimits`: one `repo = N` per line, where repo is
 * `host/owner/repo` or any URL the sandbox host accepts, keyed by repo key.
 * Blank lines, `#` comments and lines that do not parse are ignored.
 */
export function parseSandboxRepoLimits(text: string): Map<string, number> {
    return new Map(native().sandboxRepoLimitsByKey(text).map(entry => [entry.repo, entry.limit]));
}

/** Why a sandbox for `requested` (repo URLs) may not start (HTTP 429), or undefined. Proved caps (coc-api-core). */
export function sandboxAdmissionError(active: readonly (readonly string[])[], maxSandboxes: number, maxPerRepo: number, repoLimits: string, requested: readonly string[]): string | undefined {
    return native().sandboxAdmissionError(active.map(urls => [...urls]), maxSandboxes, maxPerRepo, repoLimits, [...requested]) ?? undefined;
}

/** The refusal for a checkout of `bytes` the disk cannot take with `held` reserved, or undefined. */
export function sandboxDiskShortfall(free: number | undefined, held: number, bytes: number, reserve: number, location: string): string | undefined {
    return native().sandboxDiskShortfall(free, held, bytes, reserve, location) ?? undefined;
}

/** Whether writing `bytes` leaves `reserve` free on a disk with `free` bytes, `held` held by others. Proved. */
export function sandboxFitsDisk(free: number, held: number, bytes: number, reserve: number): boolean {
    return native().sandboxFitsDisk(free, held, bytes, reserve);
}

/** Bytes a checkout takes, from `git ls-tree -r -l --full-tree <sha>` output. */
export function sandboxCheckoutBytes(lsTree: string): number {
    return native().sandboxCheckoutBytes(lsTree);
}

/** Free bytes on the disk holding `dir` (its nearest existing ancestor); undefined when none exists. */
export async function sandboxDiskFreeBytes(dir: string): Promise<number | undefined> {
    return (await native().sandboxDiskFreeBytes(dir)) ?? undefined;
}

/** Status state, capacity, per-repo usage, the sorted clone cache and the hosts to check. */
export function sandboxStatusSummary(input: SandboxStatusInput): SandboxStatusSummary {
    return native().sandboxStatusSummary(input);
}

/** The shared clones under a location (repo key, last fetch) and their total size. */
export function sandboxCachedRepos(location: string): Promise<Bindings.NativeSandboxCache> {
    return native().sandboxCachedRepos(location);
}

/** `maxBusy` (unset or 0: half the CPUs, at least 1) and the available memory to keep. */
export function sandboxHostLimits(cpus: number, maxBusy: number | undefined, minAvailableMemBytes: number | undefined): Bindings.NativeSandboxHostLimits {
    return native().sandboxHostLimits(cpus, maxBusy, minAvailableMemBytes);
}

/** Whether a parked sandbox outlived `parkDays` (default 30). */
export function sandboxParkedExpired(parkedAt: string | undefined, updatedAt: string, now: string, parkDays: number | undefined): boolean {
    return native().sandboxParkedExpired(parkedAt, updatedAt, now, parkDays);
}

/** Whether a sandbox has been idle `idleDays` (0 or less: never by time); `activity` is the host's latest (ms). */
export function sandboxIdle(updatedAt: string, activity: number, now: string, idleDays: number): boolean {
    return native().sandboxIdle(updatedAt, activity, now, idleDays);
}

/** Shared clones no sandbox uses that were last used over `cacheDays` ago (`busy` ones skipped). */
export function sandboxCacheToDrop(location: string, records: SandboxUpkeepRecord[], busy: string[], now: string, cacheDays: number | undefined): Promise<string[]> {
    return native().sandboxCacheToDrop(location, records, busy, now, cacheDays);
}

/** Named sandbox folders waiting in `<location>/.trash`. */
export function sandboxTrashEntries(location: string): Array<{ id: string; path: string }> {
    return native().sandboxTrashEntries(location);
}

/** A spare state file, or undefined when unreadable or incomplete. */
export function sandboxReadSpare(file: string): SandboxSpare | undefined {
    return native().sandboxReadSpare(file) ?? undefined;
}

/** Write a spare state file (its folder made first). */
export function sandboxWriteSpare(file: string, spare: SandboxSpare): void {
    native().sandboxWriteSpare(file, spare);
}

/** Ready spares the planned repos could take, in plan order (the caller checks the id is free). */
export function sandboxSpareCandidates(location: string, planned: Array<{ url: string; name: string }>, warming: string[]): SandboxSpareCandidate[] {
    return native().sandboxSpareCandidates(location, planned, warming);
}

/** Take a spare by deleting its state file; false when that fails. */
export function sandboxClaimSpareFile(file: string): boolean {
    return native().sandboxClaimSpareFile(file);
}

/** The spares `prewarm()` drops and which (record, repo) pairs get a spare. */
export function sandboxPrewarmPlan(location: string, enabled: boolean, records: SandboxUpkeepRecord[], warming: string[], now: string, cacheDays: number | undefined): Promise<SandboxPrewarmPlan> {
    return native().sandboxPrewarmPlan(location, enabled, records, warming, now, cacheDays);
}

/** The sandbox folder of a dropped spare to delete, or undefined when it is not safe. */
export function sandboxSpareRoot(location: string, spare: SandboxSpare): string | undefined {
    return native().sandboxSpareRoot(location, spare) ?? undefined;
}

/** The spare's setup to reuse: ok, on this commit, with this command and environment. */
export function sandboxReusableWarmSetup(spare: SandboxSpare | undefined, baseSha: string | undefined, command: string | undefined, environmentId: string | undefined): SandboxSetupInfo | undefined {
    if (!spare) return undefined;
    return native().sandboxReusableWarmSetup(spare.setup, spare.baseSha, spare.environmentId, baseSha, command, environmentId) ?? undefined;
}

/** A repo's recorded setup from the copy error, a reused spare run or its own run (tails kept to 4000 chars). */
export function sandboxSetupOutcome(command: string | undefined, copyError: string | undefined, warm: SandboxSetupInfo | undefined, run: { ok: boolean; output: string } | undefined): SandboxSetupInfo | undefined {
    return native().sandboxSetupOutcome(command, copyError, warm, run) ?? undefined;
}

/** `Copying ignored files failed: <message>`. */
export function sandboxCopyErrorMessage(message: string): string {
    return native().sandboxCopyErrorMessage(message);
}

/** The ignored entries to copy (from `git ls-files ... --directory -z`), in order. */
export function sandboxCopyCandidates(listed: string, patterns: readonly string[]): string[] {
    return native().sandboxCopyCandidates(listed, [...patterns]);
}

/** The most ignored entries copied into one checkout. */
export function sandboxMaxCopied(): number {
    return native().sandboxMaxCopied();
}

/** A new sandbox's title: the request's trimmed and cut to 120 characters, else `fallback`. */
export function sandboxRecordTitle(title: unknown, fallback: string): string {
    return native().sandboxRecordTitle(typeof title === 'string' ? title : undefined, fallback);
}

/** Whether clone/fetch of `url` may carry a sign-in header (https only). */
export function sandboxWantsAuthHeader(url: string): boolean {
    return native().sandboxWantsAuthHeader(url);
}

/** Git config carrying the sign-in `header` for clone/fetch of an https URL; undefined otherwise. */
export function sandboxGitAuthEnv(parsed: Pick<ParsedRepoUrl, 'url' | 'host'>, header: string | undefined): Record<string, string> | undefined {
    const env = native().sandboxGitAuthEnv(parsed.url, parsed.host, header);
    if (!env) return undefined;
    return { GIT_CONFIG_COUNT: env.GIT_CONFIG_COUNT, GIT_CONFIG_KEY_0: env.GIT_CONFIG_KEY_0, GIT_CONFIG_VALUE_0: env.GIT_CONFIG_VALUE_0 };
}

/**
 * A repo's worktrees inside the sandbox root (other sandboxes' worktrees on
 * the shared clone left out) with their real paths, and the real path of
 * the repo's own checkout. Throws when that checkout survives without Git
 * metadata or registration.
 */
export function sandboxWorktrees(porcelain: string, rootPath: string, repoPath: string, repoName: string): Bindings.NativeSandboxWorktrees {
    return native().sandboxWorktrees(porcelain, rootPath, repoPath, repoName);
}

/** `fs.realpathSync.native(p)`, else `path.resolve(p)`. */
export function sandboxRealPath(p: string): string {
    return native().sandboxRealPath(p);
}

/** Whether `child` is `parent` or inside it. */
export function sandboxIsInside(child: string, parent: string): boolean {
    return native().sandboxIsInside(child, parent);
}

/** Make a sandbox root to restore into; throws when it is a symbolic link. */
export function sandboxPrepareRoot(root: string): void {
    native().sandboxPrepareRoot(root);
}

/** Whether a checkout's Git common dir (as `rev-parse --git-common-dir` printed it) is the shared clone. */
export function sandboxCommonDirIsClone(checkout: string, commonDir: string, clone: string): boolean {
    return native().sandboxCommonDirIsClone(checkout, commonDir, clone);
}
