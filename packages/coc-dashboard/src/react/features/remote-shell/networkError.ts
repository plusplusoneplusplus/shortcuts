/** Text browsers and Node give when a request got no answer from the server. */
export const NETWORK_ERROR_TEXT = /failed to fetch|networkerror|network request failed|load failed|econnrefused|econnreset|enotfound|ehostunreach|etimedout|socket hang up|fetch failed/i;

/** Replaces a raw "Failed to fetch"-style message with plain words; other messages pass through. */
export function plainNetworkMessage<T extends string | null | undefined>(message: T, serverLabel?: string): T | string {
    return message && NETWORK_ERROR_TEXT.test(message) ? `Can't reach ${serverLabel ?? 'the server'}` : message;
}
