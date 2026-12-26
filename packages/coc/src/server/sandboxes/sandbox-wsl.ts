/**
 * Sandboxes inside a WSL distribution on a Windows server (`sandboxes.wslEnabled`,
 * off by default). coc-server's engine makes them
 * (`rust/core/src/sandboxes/wsl.rs`); this file finds their folder there, runs
 * their setup and reads the free space.
 */

import * as os from 'os';
import { sandboxDiskFreeBytes } from '@plusplusoneplusplus/coc-native';
import { LOGIN_PATH_SCRIPT, probeWslDistro, runInWsl, wslFolder, wslHostPath, type WslDistro } from '../../agents';

export interface WslSandboxSettings {
    enabled: boolean;
    /** Distribution name; empty means the default one. */
    distro?: string;
    /** `sandboxes.location`: a Linux path is used, any other is this computer's and is not. */
    location?: string;
}

/** The sandbox folder inside the chosen distribution. */
export class WslSandboxLocation {
    private found: { key: string; dir: string } | undefined;

    constructor(
        private readonly settings: () => WslSandboxSettings,
        private readonly probe: (name?: string) => Promise<WslDistro> = probeWslDistro,
    ) {}

    /** The folder's `\\wsl$` path; undefined when WSL is off or {@link prepare} has not found it yet. */
    current(): string | undefined {
        const settings = this.settings();
        return settings.enabled && this.found?.key === settingsKey(settings) ? this.found.dir : undefined;
    }

    /** Check the distribution and find the folder. Throws what to fix. */
    async prepare(): Promise<void> {
        const settings = this.settings();
        if (!settings.enabled) {return;}
        const key = settingsKey(settings);
        if (this.found?.key === key) {return;}
        const distro = await this.probe(settings.distro);
        const location = settings.location?.trim();
        this.found = { key, dir: wslHostPath(distro.name, location?.startsWith('/') ? location : `${distro.home}/.coc/sandboxes`) };
    }
}

function settingsKey(settings: WslSandboxSettings): string {
    return JSON.stringify([settings.distro?.trim() ?? '', settings.location?.trim() ?? '']);
}

/** Free space for `dir`. A distribution's disk is a file on this computer that grows, so the smaller of the two counts. */
export async function diskFreeBytes(dir: string): Promise<number | undefined> {
    const free = await sandboxDiskFreeBytes(dir);
    if (!wslFolder(dir)) {return free;}
    const host = await sandboxDiskFreeBytes(os.homedir()).catch(() => undefined);
    return free === undefined || host === undefined ? free ?? host : Math.min(free, host);
}

/** A setup command in the distribution, with the tools the user's login shell finds. */
export async function runWslSetup(command: string, cwd: string, env: Record<string, string> | undefined, timeoutMs: number): Promise<{ ok: boolean; output: string }> {
    const folder = wslFolder(cwd)!;
    const result = await runInWsl(folder.distro, ['/bin/sh', '-c', LOGIN_PATH_SCRIPT, 'coc-setup', '/bin/sh', '-c', command], {
        cwd: folder.linuxPath, timeoutMs, maxOutput: 8000, ...(env ? { env } : {}),
    });
    return { ok: result.ok, output: result.timedOut ? `${result.output}\nStopped after ${timeoutMs / 60000} minutes` : result.output };
}
