import { loadNativeMcpOAuth } from '@plusplusoneplusplus/coc-native';

/** Reads one generic password from the OS credential store, or undefined. */
export type OsSecretReader = (service: string, account: string) => string | undefined;

/**
 * macOS Keychain through `security`, Linux Secret Service by the `service`
 * and `username` attributes (what the Rust `keyring` crate writes). Other
 * platforms, or any failure, read as "no secret". Never prompts beyond what
 * the OS itself shows for Keychain access. Implemented in `coc-native`.
 */
export const readOsSecret: OsSecretReader = (service, account) =>
    loadNativeMcpOAuth().readOsSecret(service, account) ?? undefined;

/** `security -w` prints binary-safe values (written with `-X`) as bare hex. */
export function decodeKeychainValue(value: string): string {
    return loadNativeMcpOAuth().decodeKeychainValue(value);
}
