import { admitRemoteClaim, type RemoteDelegationClaim } from '@plusplusoneplusplus/coc-native';

/** Refused before any durable destination claim: no work was admitted by this request. */
export class RemoteDelegationRefusedError extends Error {}

/**
 * Sender-only trust model; the destination never contacts the origin.
 * - Transport authorization: reaching this API at all (loopback, SSH or DevTunnel
 *   account access), the same boundary as ordinary remote ChatService.CreateChat (`task`).
 * - Origin attribution: `originServerIdentity` is a caller-claimed label. It scopes
 *   receipt keys and result event IDs, never grants authority.
 * - Receipt ownership: the first durable claim binds a digest of the caller's private
 *   per-request secret. Later admission replays and receipt reads must present it.
 */
export function parseRemoteDelegationClaim(input: unknown, serverIdentity: string): RemoteDelegationClaim {
    try { return admitRemoteClaim(input, serverIdentity); }
    catch { throw new RemoteDelegationRefusedError('Invalid remote delegation claim'); }
}
