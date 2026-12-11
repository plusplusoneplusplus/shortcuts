import type { OsSecretReader } from './os-secret';

const TTL_MS = 10_000;

/** Wrap a reader so one panel render does not spawn a keychain lookup per server. */
export function cachedSecretReader(read: OsSecretReader, now: () => number = Date.now): OsSecretReader & { invalidate(): void } {
    const cache = new Map<string, { at: number; value: string | undefined }>();
    const reader = ((service: string, account: string) => {
        const key = `${service}\u0000${account}`;
        const hit = cache.get(key);
        if (hit && now() - hit.at < TTL_MS) return hit.value;
        const value = read(service, account);
        cache.set(key, { at: now(), value });
        return value;
    }) as OsSecretReader & { invalidate(): void };
    reader.invalidate = () => cache.clear();
    return reader;
}
