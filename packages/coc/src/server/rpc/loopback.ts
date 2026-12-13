import { Code, ConnectError } from '@connectrpc/connect';

/**
 * Calls one of this server's own REST routes and returns its JSON body.
 * An error status becomes a ConnectError: 404 NotFound, 400 InvalidArgument,
 * 403 PermissionDenied, 409 FailedPrecondition, 502/503 Unavailable,
 * anything else Internal.
 */
export async function loopbackJson<T>(baseUrl: string, pathname: string, method = 'GET', body?: unknown): Promise<T> {
    const res = await fetch(`${baseUrl}${pathname}`, {
        method,
        headers: body === undefined ? undefined : { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json: unknown;
    try { json = text ? JSON.parse(text) : {}; } catch { json = { error: text }; }
    if (!res.ok) {
        const message = (json as { error?: string }).error || `HTTP ${res.status}`;
        const code = res.status === 404 ? Code.NotFound
            : res.status === 400 ? Code.InvalidArgument
                : res.status === 403 ? Code.PermissionDenied
                    : res.status === 409 ? Code.FailedPrecondition
                        : res.status === 502 || res.status === 503 ? Code.Unavailable : Code.Internal;
        throw new ConnectError(message, code);
    }
    return json as T;
}

/** Like {@link loopbackJson} for a route that answers plain text. */
export async function loopbackText(baseUrl: string, pathname: string): Promise<string> {
    const res = await fetch(`${baseUrl}${pathname}`);
    const text = await res.text();
    if (!res.ok) {
        let message = text || `HTTP ${res.status}`;
        try { message = (JSON.parse(text) as { error?: string }).error || message; } catch { /* plain text */ }
        throw new ConnectError(message, res.status === 404 ? Code.NotFound : res.status === 400 ? Code.InvalidArgument : Code.Internal);
    }
    return text;
}
