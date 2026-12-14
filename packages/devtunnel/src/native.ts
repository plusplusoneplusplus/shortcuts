/**
 * The Rust side of this package (`coc-native`'s Dev Tunnels capability),
 * loaded on first use so importing the package never loads the addon.
 */

import { loadNativeDevTunnel, type NativeDevTunnelAddon, type NativeDevTunnelCliResult } from '@plusplusoneplusplus/coc-native';

let addon: NativeDevTunnelAddon | undefined;

export function native(): NativeDevTunnelAddon {
    addon ??= loadNativeDevTunnel();
    return addon;
}

/** A runner's result in the addon's shape (spawn errors keep only `code` and `message`). */
export function toNativeResult(result: {
    exitCode: number;
    stdout: string;
    stderr: string;
    spawnError?: { code?: unknown; message?: unknown };
}): NativeDevTunnelCliResult {
    const { spawnError } = result;
    return {
        exitCode: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
        spawnError: spawnError
            ? { code: typeof spawnError.code === 'string' ? spawnError.code : undefined, message: String(spawnError.message ?? '') }
            : undefined,
    };
}
