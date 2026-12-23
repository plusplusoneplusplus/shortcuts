/**
 * Best-effort cleanup of iOS simulators a sandbox thread made for itself, when
 * the sandbox closes. Which ones are its own, and the steps, are native
 * (coc-native's `rust/core/src/sandboxes/simulators.rs`).
 */

import { runSandboxOp } from '@plusplusoneplusplus/coc-native';

/** Runs a command; resolves to its stdout, rejects on failure. */
export type SimulatorCommandRunner = (command: string, args: string[]) => Promise<string>;

export interface SimulatorCleanupOptions {
    platform?: NodeJS.Platform;
    run?: SimulatorCommandRunner;
    log?: (message: string, details?: Record<string, unknown>) => void;
}

const defaultRun: SimulatorCommandRunner = async (command, args) => {
    const { execFile } = await import('child_process');
    return new Promise((resolve, reject) => {
        execFile(command, args, { timeout: 60_000, maxBuffer: 16 * 1024 * 1024 }, (error, stdout) => {
            if (error) {reject(error);} else {resolve(String(stdout));}
        });
    });
};

/**
 * Shut down and delete the simulators named with `sandboxId`. macOS only;
 * never throws. Resolves to the names deleted.
 */
export function cleanupSandboxSimulators(sandboxId: string, options: SimulatorCleanupOptions = {}): Promise<string[]> {
    return runSandboxOp('simulators.cleanup', { sandboxId, platform: options.platform ?? process.platform }, {
        command: options.run ?? defaultRun,
        log: options.log ?? (() => undefined),
    });
}
