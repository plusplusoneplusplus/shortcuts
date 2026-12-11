import { execFileSync } from 'child_process';

/** Reads one generic password from the OS credential store, or undefined. */
export type OsSecretReader = (service: string, account: string) => string | undefined;

const TIMEOUT_MS = 5_000;

/**
 * macOS Keychain through `security`, Linux Secret Service through
 * `secret-tool` (the attributes the Rust `keyring` crate writes). Other
 * platforms, or any failure, read as "no secret". Never prompts beyond what
 * the OS itself shows for Keychain access.
 */
export const readOsSecret: OsSecretReader = (service, account) => {
    const command = process.platform === 'darwin'
        ? ['security', ['find-generic-password', '-s', service, '-a', account, '-w']] as const
        : process.platform === 'linux'
            ? ['secret-tool', ['lookup', 'service', service, 'username', account]] as const
            : undefined;
    if (!command) return undefined;
    try {
        const out = execFileSync(command[0], [...command[1]], {
            encoding: 'utf8', timeout: TIMEOUT_MS, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
        }).trim();
        return out ? decodeKeychainValue(out) : undefined;
    } catch {
        return undefined;
    }
};

/** `security -w` prints binary-safe values (written with `-X`) as bare hex. */
export function decodeKeychainValue(value: string): string {
    if (value.length % 2 === 0 && /^[0-9a-f]+$/i.test(value)) {
        const decoded = Buffer.from(value, 'hex').toString('utf8');
        if (decoded.startsWith('{')) return decoded;
    }
    return value;
}
