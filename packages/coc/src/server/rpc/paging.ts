/**
 * Page tokens, page windows and update masks for the Connect services. The
 * rules come from coc-native's `coc-api-core` crate, which Verus proves:
 * a page token is empty or 1 to 15 digits (anything else is a bad token,
 * never read as 0), a window stays in the list and its next token always
 * moves forward, and a mask is accepted only when it names fields and every
 * one of them is updatable.
 */
import { Code, ConnectError } from '@connectrpc/connect';
import { continuePage, pageOffset, pageSize } from '@plusplusoneplusplus/coc-native';

export { continuePage, pageSize };

/** The offset `token` names (0 when empty); a bad token is InvalidArgument. */
export function offsetOf(token: string): number {
    const offset = pageOffset(token);
    if (offset === undefined) {throw new ConnectError('bad page_token', Code.InvalidArgument);}
    return offset;
}

