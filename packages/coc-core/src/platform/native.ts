/**
 * Lazy access to the Rust implementation of the platform helpers
 * (`coc-base`'s `workspace` module, exported by `@plusplusoneplusplus/coc-native`).
 *
 * Loaded on first use rather than at import, so importing this package never
 * needs the addon; only calling a helper that lives in Rust does. The shape
 * below is the slice of the addon these helpers use, kept local so building
 * coc-core does not need coc-native built first.
 */

/** An execution context in the addon's flat shape. */
export interface NativeContext {
    kind: string;
    workingDirectory?: string | null;
    linuxWorkingDirectory?: string | null;
    distro?: string | null;
    originalWorkingDirectory?: string | null;
}

export interface NativeWorkspaceExecution {
    resolveWorkspaceExecutionContext(workingDirectory: string | null, win32: boolean, defaultDistro: string | null): NativeContext;
    translatePathForExecution(targetPath: string, context: NativeContext): string;
    translatePathForHostFilesystem(targetPath: string, context: NativeContext | null, win32: boolean, defaultDistro: string | null): string;
    resolvePathInExecutionContext(basePath: string, segments: string[], win32: boolean, defaultDistro: string | null): string;
    resolvePathForHostFilesystem(basePath: string, segments: string[], win32: boolean, defaultDistro: string | null): string;
    normalizeExecutionPath(pathLike: string, win32: boolean, defaultDistro: string | null): string;
    isWithinDirectory(target: string, base: string, win32: boolean, defaultDistro: string | null): boolean;
    buildWslCommandArgs(linuxWorkingDirectory: string, distro: string | null, argv: string[]): string[];
    normalizeWslExecutionPath(linuxPath: string, distro: string | null): string;
    wslExecutablePath(systemRoot: string | null): string;
    getDefaultWslDistro(win32: boolean): string | null;
    clearWorkspaceExecutionCaches(): void;
    getDefaultWslDistroAsync(win32: boolean): Promise<string | null>;
    resolveWorkspaceExecutionContextAsync(workingDirectory: string | null, win32: boolean): Promise<NativeContext>;
    translatePathForHostFilesystemAsync(targetPath: string, context: NativeContext | null, win32: boolean): Promise<string>;
    resolvePathForHostFilesystemAsync(basePath: string, segments: string[], win32: boolean): Promise<string>;
    normalizeExecutionPathAsync(pathLike: string, win32: boolean): Promise<string>;
}

let cached: NativeWorkspaceExecution | undefined;

const realPlatform = process.platform;

// The loader picks its binary from `process.platform`; callers that fake the
// platform (tests) must not change which addon loads.
function loadWithRealPlatform(): NativeWorkspaceExecution {
    const descriptor = Object.getOwnPropertyDescriptor(process, 'platform');
    if (process.platform === realPlatform || !descriptor) {
        return load();
    }
    Object.defineProperty(process, 'platform', { ...descriptor, value: realPlatform });
    try {
        return load();
    } finally {
        Object.defineProperty(process, 'platform', descriptor);
    }
}

function load(): NativeWorkspaceExecution {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const native = require('@plusplusoneplusplus/coc-native') as {
        loadNativeWorkspaceExecution(): NativeWorkspaceExecution;
    };
    return native.loadNativeWorkspaceExecution();
}

export function nativeWorkspace(): NativeWorkspaceExecution {
    cached ??= loadWithRealPlatform();
    return cached;
}
