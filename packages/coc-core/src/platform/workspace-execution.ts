/**
 * Workspace execution helpers for routing operations to either the native host
 * environment or WSL.
 *
 * The path logic lives in Rust (`coc-base`'s `workspace` module, reached through
 * `@plusplusoneplusplus/coc-native`). What stays here is the part that needs
 * the Node runtime: reading `process.platform`, spawning `wsl.exe` and the
 * default-distro cache, which every call hands to the native side.
 */

import { execFile } from 'child_process';
import { isLinuxAbsolutePath, isWslUncPath } from './path-utils';
import { nativeWorkspace, type NativeContext } from './native';

export interface WindowsExecutionContext {
    kind: 'windows';
    workingDirectory?: string;
}

export interface WslExecutionContext {
    kind: 'wsl';
    linuxWorkingDirectory: string;
    distro?: string;
    originalWorkingDirectory: string;
}

export type WorkspaceExecutionContext = WindowsExecutionContext | WslExecutionContext;

/**
 * The resolved default distro: a name, `null` when WSL is definitively absent,
 * or `undefined` while unknown. Only a definitive answer is cached; a transient
 * spawn failure (WSL still booting) leaves this `undefined` so the next caller
 * retries, because caching that failure would disable host-path translation for
 * the rest of the process lifetime.
 */
let defaultWslDistroCache: string | null | undefined;

/**
 * The in-flight lookup, shared by every concurrent caller. Caching the promise
 * rather than only the value is what keeps a cold cache to exactly one
 * `wsl.exe` spawn instead of one per waiting caller.
 */
let defaultWslDistroLookup: Promise<string | undefined> | undefined;

export function getWslExecutablePath(): string {
    return nativeWorkspace().wslExecutablePath(process.env['SystemRoot'] ?? null);
}

export function clearWorkspaceExecutionCaches(): void {
    defaultWslDistroCache = undefined;
    defaultWslDistroLookup = undefined;
}

function runWslList(executable: string): Promise<string> {
    return new Promise((resolve, reject) => {
        execFile(executable, ['-l', '-v'], { encoding: 'utf8' }, (error, stdout) => {
            if (error) {
                reject(error);
                return;
            }
            resolve(stdout);
        });
    });
}

/**
 * The default WSL distro, if it has already been resolved.
 *
 * This never spawns anything: it is a cache read, so it answers `undefined`
 * until {@link getDefaultWslDistroAsync} has run. Callers that must have the
 * real name — anything establishing a workspace identity or translating a bare
 * Linux path to a host path — should use the async variant. Callers that only
 * compare two contexts can stay synchronous: an unresolved distro compares
 * unequal to a named one, which denies rather than permits.
 */
export function getDefaultWslDistro(): string | undefined {
    if (process.platform !== 'win32') {
        return undefined;
    }
    return defaultWslDistroCache ?? undefined;
}

/**
 * Resolve the default WSL distro, spawning `wsl.exe -l -v` at most once.
 *
 * Concurrent callers share one in-flight lookup. A definitive answer — not
 * win32, no `wsl.exe`, or no distros installed — is cached forever; a transient
 * spawn failure is not, so a call made while WSL is still starting does not
 * poison the cache for the process lifetime.
 */
export function getDefaultWslDistroAsync(): Promise<string | undefined> {
    if (process.platform !== 'win32') {
        defaultWslDistroCache = null;
        return Promise.resolve(undefined);
    }
    if (defaultWslDistroCache !== undefined) {
        return Promise.resolve(defaultWslDistroCache ?? undefined);
    }
    if (defaultWslDistroLookup) {
        return defaultWslDistroLookup;
    }

    const lookup = (async (): Promise<string | undefined> => {
        let executable: string;
        try {
            executable = getWslExecutablePath();
        } catch {
            // No SystemRoot means there is no wsl.exe to find on this host.
            defaultWslDistroCache = null;
            return undefined;
        }

        try {
            const output = await runWslList(executable);
            // No starred line means WSL answered but has no distros installed —
            // a definitive absence, cacheable like a resolved name.
            defaultWslDistroCache = nativeWorkspace().parseDefaultWslDistro(output) || null;
            return defaultWslDistroCache ?? undefined;
        } catch (error) {
            // ENOENT is wsl.exe itself missing, which will not change. Any other
            // failure (WSL not started yet, service busy) may well succeed on a
            // later call, so leave the cache unset.
            if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
                defaultWslDistroCache = null;
            }
            return undefined;
        }
    })().finally(() => {
        defaultWslDistroLookup = undefined;
    });

    defaultWslDistroLookup = lookup;
    return lookup;
}

/**
 * Populate the distro cache so the synchronous readers answer correctly.
 *
 * Call this once during startup, before any path is normalized into a workspace
 * identity: it is what stops `normalizeExecutionPath` from returning
 * `wsl://default/...` for a path early and `wsl://ubuntu-24.04/...` for the same
 * path later.
 */
export async function warmWslDistroCache(): Promise<void> {
    await getDefaultWslDistroAsync();
}

const isWin32 = (): boolean => process.platform === 'win32';
const knownDistro = (): string | null => getDefaultWslDistro() ?? null;

function fromNative(context: NativeContext): WorkspaceExecutionContext {
    if (context.kind === 'wsl') {
        const wsl: WslExecutionContext = {
            kind: 'wsl',
            linuxWorkingDirectory: context.linuxWorkingDirectory ?? '/',
            originalWorkingDirectory: context.originalWorkingDirectory ?? '',
        };
        if (context.distro != null) {
            wsl.distro = context.distro;
        }
        return wsl;
    }
    return context.workingDirectory != null
        ? { kind: 'windows', workingDirectory: context.workingDirectory }
        : { kind: 'windows' };
}

// The addon's object fields accept a missing key but not `null`.
function toNative(context: WorkspaceExecutionContext): NativeContext {
    return context.kind === 'wsl'
        ? {
            kind: 'wsl',
            linuxWorkingDirectory: context.linuxWorkingDirectory,
            originalWorkingDirectory: context.originalWorkingDirectory,
            ...(context.distro != null ? { distro: context.distro } : {}),
        }
        : { kind: 'windows', ...(context.workingDirectory != null ? { workingDirectory: context.workingDirectory } : {}) };
}

export function resolveWorkspaceExecutionContext(workingDirectory?: string): WorkspaceExecutionContext {
    return fromNative(
        nativeWorkspace().resolveWorkspaceExecutionContext(workingDirectory ?? null, isWin32(), knownDistro()),
    );
}

/**
 * {@link resolveWorkspaceExecutionContext}, but resolving the default distro for
 * a bare Linux path on win32 instead of leaving it unset.
 *
 * Use this whenever the distro name itself matters. A WSL UNC path carries its
 * own distro and a non-Windows host has none, so this only differs from the
 * synchronous form for the bare-Linux-path-on-Windows case.
 */
export async function resolveWorkspaceExecutionContextAsync(
    workingDirectory?: string,
): Promise<WorkspaceExecutionContext> {
    const context = resolveWorkspaceExecutionContext(workingDirectory);
    if (context.kind !== 'wsl' || context.distro) {
        return context;
    }
    return { ...context, distro: await getDefaultWslDistroAsync() };
}

export function translatePathForExecution(targetPath: string, context: WorkspaceExecutionContext): string {
    return nativeWorkspace().translatePathForExecution(targetPath, toNative(context));
}

export function translatePathForHostFilesystem(
    targetPath: string,
    context?: WorkspaceExecutionContext,
): string {
    return nativeWorkspace().translatePathForHostFilesystem(
        targetPath,
        context ? toNative(context) : null,
        isWin32(),
        knownDistro(),
    );
}

/**
 * Resolve the default distro when `pathLike` is a bare Linux path on win32,
 * the only case where the answer depends on it. A UNC path names its own
 * distro and other hosts have none, so those never spawn `wsl.exe`.
 */
async function warmDistroFor(pathLike: string): Promise<void> {
    if (isWin32() && isLinuxAbsolutePath(pathLike) && !isWslUncPath(pathLike)) {
        await getDefaultWslDistroAsync();
    }
}

/** {@link translatePathForHostFilesystem}, resolving the default distro on demand. */
export async function translatePathForHostFilesystemAsync(
    targetPath: string,
    context?: WorkspaceExecutionContext,
): Promise<string> {
    await warmDistroFor(targetPath);
    return translatePathForHostFilesystem(
        targetPath,
        context ?? await resolveWorkspaceExecutionContextAsync(targetPath),
    );
}

export function resolvePathInExecutionContext(basePath: string, ...segments: string[]): string {
    return nativeWorkspace().resolvePathInExecutionContext(basePath, segments, isWin32(), knownDistro());
}

export function resolvePathForHostFilesystem(basePath: string, ...segments: string[]): string {
    return nativeWorkspace().resolvePathForHostFilesystem(basePath, segments, isWin32(), knownDistro());
}

/** {@link resolvePathForHostFilesystem}, resolving the default distro on demand. */
export async function resolvePathForHostFilesystemAsync(basePath: string, ...segments: string[]): Promise<string> {
    await warmDistroFor(basePath);
    return resolvePathForHostFilesystem(basePath, ...segments);
}

export function buildWslCommandArgs(context: WslExecutionContext, argv: string[]): string[] {
    return nativeWorkspace().buildWslCommandArgs(context.linuxWorkingDirectory, context.distro ?? null, argv);
}

export function normalizeWslExecutionPath(linuxPath: string, distro?: string): string {
    return nativeWorkspace().normalizeWslExecutionPath(linuxPath, distro ?? null);
}

export function normalizeExecutionPath(pathLike: string): string {
    return nativeWorkspace().normalizeExecutionPath(pathLike, isWin32(), knownDistro());
}

/**
 * {@link normalizeExecutionPath}, resolving the default distro on demand.
 *
 * Prefer this wherever the result becomes a workspace identity: the synchronous
 * form falls back to `wsl://default/...` before the cache is warm, which would
 * key one repository under two identities across a warm-up.
 */
export async function normalizeExecutionPathAsync(pathLike: string): Promise<string> {
    await warmDistroFor(pathLike);
    return normalizeExecutionPath(pathLike);
}

export function isWslExecutionContext(context: WorkspaceExecutionContext): context is WslExecutionContext {
    return context.kind === 'wsl';
}

export function isWslPath(pathLike: string): boolean {
    return isWslUncPath(pathLike) || (isWin32() && isLinuxAbsolutePath(pathLike));
}
