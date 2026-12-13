/**
 * Which hash was last filled in from a workspace's remembered route rather than
 * asked for by the user. A remembered chat can disappear (deleted, or moved
 * into a project), and a stale memory must fall back to the chat list instead
 * of the dead end an explicit link to a missing chat deliberately shows.
 */
let restoredHash: string | null = null;

const normalize = (hash: string) => (hash.startsWith('#') ? hash : '#' + hash).split('?')[0];

/** Record that `hash` came from remembered state. */
export function noteRestoredRoute(hash: string): void {
    restoredHash = normalize(hash);
}

/** True when `hash` is the route most recently restored from memory. */
export function isRestoredRoute(hash: string): boolean {
    return restoredHash !== null && restoredHash === normalize(hash);
}

/** Test-only reset. */
export function resetRestoredRouteForTests(): void {
    restoredHash = null;
}
