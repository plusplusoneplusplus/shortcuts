/** URL builders for the shared comment route (`/api/workspaces/:ws/comments`). */

export type CommentKindName = 'file' | 'diff' | 'note' | 'artifact';

function query(kind: CommentKindName, key?: string, extra: Record<string, string> = {}): string {
    const params = new URLSearchParams({ kind, ...(key !== undefined ? { key } : {}), ...extra });
    return `?${params.toString()}`;
}

/** Collection URL: list (with key) / list all (no key) / create. */
export function commentsUrl(baseUrl: string, wsId: string, kind: CommentKindName, key?: string, extra?: Record<string, string>): string {
    return `${baseUrl}/api/workspaces/${wsId}/comments${query(kind, key, extra)}`;
}

/** One comment, optionally with a sub-path such as `/replies` or `/ask-ai`. */
export function commentUrl(baseUrl: string, wsId: string, kind: CommentKindName, key: string, commentId: string, suffix = '', extra?: Record<string, string>): string {
    return `${baseUrl}/api/workspaces/${wsId}/comments/${commentId}${suffix}${query(kind, key, extra)}`;
}

/** `/counts`, `/totals` or `/resolve` for a kind. */
export function commentActionUrl(
    baseUrl: string,
    wsId: string,
    action: 'counts' | 'totals' | 'resolve',
    kind: CommentKindName,
    key?: string,
    extra?: Record<string, string>,
): string {
    return `${baseUrl}/api/workspaces/${wsId}/comments/${action}${query(kind, key, extra)}`;
}
