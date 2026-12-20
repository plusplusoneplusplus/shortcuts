import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { resolve } from 'node:path';
import { TextDecoder } from 'node:util';
import { parseDevTunnelProfile, type DevTunnelProfile } from './profile';
import { COC_DEVTUNNEL_PROFILE } from './profiles/coc';

const MAX_PROFILE_BYTES = 64 * 1024;
const LOAD_ERROR = 'Unable to load Dev Tunnel profile; expected valid UTF-8 JSON up to 64 KiB.';

/** Read bounded UTF-8 JSON, resolving relative filenames against the working directory. */
export function loadDevTunnelProfile(fileName: string): DevTunnelProfile {
    try {
        if (typeof fileName !== 'string' || !fileName.trim() || fileName.length > 4096 || /[\x00-\x1f\x7f]/.test(fileName)) {
            throw new Error();
        }
        const fd = openSync(resolve(fileName), 'r');
        try {
            const stat = fstatSync(fd);
            if (!stat.isFile() || stat.size > MAX_PROFILE_BYTES) { throw new Error(); }
            const buffer = Buffer.alloc(MAX_PROFILE_BYTES + 1);
            let length = 0;
            while (length < buffer.length) {
                const bytes = readSync(fd, buffer, length, buffer.length - length, null);
                if (bytes === 0) { break; }
                length += bytes;
            }
            if (length > MAX_PROFILE_BYTES) { throw new Error(); }
            const json = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, length));
            return parseDevTunnelProfile(JSON.parse(json));
        } finally {
            closeSync(fd);
        }
    } catch {
        throw new Error(LOAD_ERROR);
    }
}

/** Explicit selection wins over SHORTCUTS_PROFILE; profile files never execute code. */
export function selectDevTunnelProfile(options: {
    profile?: DevTunnelProfile;
    profileFile?: string;
    env?: NodeJS.ProcessEnv;
} = {}): DevTunnelProfile {
    if (options.profile !== undefined && options.profileFile !== undefined) {
        throw new Error('Specify either a Dev Tunnel profile or a profile file, not both.');
    }
    if (options.profile !== undefined) { return parseDevTunnelProfile(options.profile); }
    if (options.profileFile !== undefined) { return loadDevTunnelProfile(options.profileFile); }
    const fileName = (options.env ?? process.env).SHORTCUTS_PROFILE;
    return fileName === undefined || fileName === '' ? COC_DEVTUNNEL_PROFILE : loadDevTunnelProfile(fileName);
}
