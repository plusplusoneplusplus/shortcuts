/**
 * Page tokens, page windows and update masks for the Connect services. The
 * rules come from coc-native's `coc-api-core` crate, which Verus proves:
 * a page token is empty or 1 to 15 digits (anything else is a bad token,
 * never read as 0), a window stays in the list and its next token always
 * moves forward, and a mask is accepted only when it names fields and every
 * one of them is updatable.
 */
import { Code, ConnectError } from '@connectrpc/connect';
import { continuePage, pageOffset, pageSize, pageWindow, updateMaskVerdict } from '@plusplusoneplusplus/coc-native';

export { continuePage, pageSize };

/** The offset `token` names (0 when empty); a bad token is InvalidArgument. */
export function offsetOf(token: string): number {
    const offset = pageOffset(token);
    if (offset === undefined) {throw new ConnectError('bad page_token', Code.InvalidArgument);}
    return offset;
}

/** The page of `items` that `token` names, at most `size` items (at least 1). */
export function slicePage<T>(items: readonly T[], token: string, size: number): { items: T[]; nextPageToken: string } {
    const w = pageWindow(items.length, offsetOf(token), size);
    return { items: items.slice(w.start, w.end), nextPageToken: w.nextPageToken };
}

/**
 * The paths of an update mask, or InvalidArgument (`can't update a, b`, or
 * `can't update nothing` for an empty mask) unless every path is updatable.
 */
export function checkUpdateMask(paths: readonly string[] | undefined, updatable: ReadonlySet<string> | readonly string[] | ((path: string) => boolean)): string[] {
    const list = [...(paths ?? [])];
    const allowed = typeof updatable === 'function' ? updatable
        : updatable instanceof Set ? (p: string) => updatable.has(p) : (p: string) => (updatable as readonly string[]).includes(p);
    const verdict = updateMaskVerdict(list.map(p => allowed(p)));
    if (!verdict.accepted) {
        throw new ConnectError(`can't update ${verdict.unknown.map(i => list[i]).join(', ') || 'nothing'}`, Code.InvalidArgument);
    }
    return list;
}
