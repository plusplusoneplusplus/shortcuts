import { getLogger, LogCategory } from '@plusplusoneplusplus/coc-core';

/**
 * Resolve the ADO identity from the supplied token and organization. Microsoft
 * account selectors are not ADO identity GUIDs; never reuse disk-cached identity.
 */
export async function resolveAdoUserIdFromConnectionData(
    orgUrl: string,
    bearerToken: string,
    signal?: AbortSignal,
): Promise<string | null> {
    signal?.throwIfAborted();
    const logger = getLogger();
    try {
        const url = `${orgUrl.replace(/\/$/, '')}/_apis/connectionData`;
        const https = await import('https');
        signal?.throwIfAborted();
        return await new Promise((resolve) => {
            const req = https.get(
                url,
                { headers: { Authorization: `Bearer ${bearerToken}`, Accept: 'application/json' } },
                (res) => {
                    let data = '';
                    res.on('data', (chunk: string) => (data += chunk));
                    res.on('error', () => {
                        logger.warn(LogCategory.ADO, 'ADO identity response failed');
                        resolve(null);
                    });
                    res.on('end', () => {
                        if (res.statusCode !== 200) {
                            logger.warn(LogCategory.ADO, 'ADO identity request returned an unsuccessful status');
                            resolve(null);
                            return;
                        }
                        try {
                            const json = JSON.parse(data);
                            const id: unknown = json?.authenticatedUser?.id;
                            if (typeof id === 'string' && id.length > 0) {
                                resolve(id);
                            } else {
                                logger.warn(LogCategory.ADO, 'ADO identity response has no authenticated user ID');
                                resolve(null);
                            }
                        } catch {
                            logger.warn(LogCategory.ADO, 'ADO identity response is invalid JSON');
                            resolve(null);
                        }
                    });
                },
            );
            req.on('error', () => {
                logger.warn(LogCategory.ADO, 'ADO identity request failed');
                resolve(null);
            });
            // A stalled connection must not hold up the caller indefinitely.
            req.setTimeout(IDENTITY_TIMEOUT_MS, () => {
                logger.warn(LogCategory.ADO, 'ADO identity request timed out');
                req.destroy();
                resolve(null);
            });
        });
    } catch {
        signal?.throwIfAborted();
        logger.warn(LogCategory.ADO, 'ADO identity resolution failed');
        return null;
    }
}

const IDENTITY_TIMEOUT_MS = 10_000;
const MAX_REMEMBERED_IDENTITIES = 32;

/**
 * User ids found per (org, token). A token belongs to one account, so its
 * answer cannot change; a new token (renewal, account switch) asks again.
 * Misses (null) are not remembered.
 */
const identities = new Map<string, Promise<string | null>>();

export async function getOrResolveAdoUserId(
    orgUrl: string,
    bearerToken: string,
    signal?: AbortSignal,
): Promise<string | null> {
    const key = `${orgUrl.replace(/\/$/, '').toLowerCase()}|${bearerToken}`;
    const known = identities.get(key);
    if (known) {
        signal?.throwIfAborted();
        return known;
    }
    const lookup = resolveAdoUserIdFromConnectionData(orgUrl, bearerToken, signal);
    identities.set(key, lookup);
    if (identities.size > MAX_REMEMBERED_IDENTITIES) {
        identities.delete(identities.keys().next().value as string);
    }
    lookup.then(
        id => { if (!id && identities.get(key) === lookup) identities.delete(key); },
        () => { if (identities.get(key) === lookup) identities.delete(key); },
    );
    return lookup;
}

/** Forget remembered user ids. Exported for tests. */
export function resetAdoIdentityCacheForTests(): void {
    identities.clear();
}
