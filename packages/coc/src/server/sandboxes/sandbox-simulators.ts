/**
 * Best-effort cleanup of iOS simulators a sandbox thread made for itself.
 *
 * iOS threads create and boot their own simulators and once left them booted
 * after their work was done (five at once on one Mac). A thread names its
 * simulators with its sandbox id, whole or shortened ("CoC Image Paging
 * sb5ab8ba6" for sandbox `sb5ab8ba6…`), so when the sandbox closes, the
 * simulators whose name carries that id are shut down and deleted. Nothing
 * else is touched: a simulator without the id was not made by this thread.
 */

/** Runs a command; resolves to its stdout, rejects on failure. */
export type SimulatorCommandRunner = (command: string, args: string[]) => Promise<string>;

export interface SimulatorCleanupOptions {
    platform?: NodeJS.Platform;
    run?: SimulatorCommandRunner;
    log?: (message: string, details?: Record<string, unknown>) => void;
}

interface SimctlDevice {
    name?: string;
    udid?: string;
    state?: string;
}

/** Shortest id prefix that counts as the sandbox's: `sb` and 7 hex digits, like a short commit sha. */
const MIN_ID_PREFIX = 9;

/** Whether a simulator name carries `sandboxId`, whole or as a word that is a long enough prefix of it. */
export function simulatorBelongsToSandbox(name: string, sandboxId: string): boolean {
    const id = sandboxId.toLowerCase();
    if (id.length < MIN_ID_PREFIX) {return false;}
    const lower = name.toLowerCase();
    if (lower.includes(id)) {return true;}
    return (lower.match(/[a-z0-9]+/g) ?? []).some(word => word.length >= MIN_ID_PREFIX && id.startsWith(word));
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
export async function cleanupSandboxSimulators(sandboxId: string, options: SimulatorCleanupOptions = {}): Promise<string[]> {
    if ((options.platform ?? process.platform) !== 'darwin') {return [];}
    const run = options.run ?? defaultRun;
    const log = options.log ?? (() => undefined);
    let devices: SimctlDevice[];
    try {
        const listed = JSON.parse(await run('xcrun', ['simctl', 'list', 'devices', '--json'])) as { devices?: Record<string, SimctlDevice[]> };
        devices = Object.values(listed.devices ?? {}).flat();
    } catch (error) {
        // No Xcode, or simctl failed: nothing to clean up here.
        log('Sandbox simulator cleanup: could not list simulators', { sandboxId, error: error instanceof Error ? error.message : String(error) });
        return [];
    }
    const deleted: string[] = [];
    for (const device of devices) {
        if (!device.udid || !device.name || !simulatorBelongsToSandbox(device.name, sandboxId)) {continue;}
        try {
            if (device.state !== 'Shutdown') {
                await run('xcrun', ['simctl', 'shutdown', device.udid]).catch(() => undefined);
            }
            await run('xcrun', ['simctl', 'delete', device.udid]);
            deleted.push(device.name);
            log('Sandbox simulator cleanup: deleted simulator', { sandboxId, name: device.name, udid: device.udid });
        } catch (error) {
            log('Sandbox simulator cleanup: could not delete simulator', { sandboxId, name: device.name, udid: device.udid, error: error instanceof Error ? error.message : String(error) });
        }
    }
    return deleted;
}
