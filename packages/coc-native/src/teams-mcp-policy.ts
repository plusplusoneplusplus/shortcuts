import { loadNativeSdksAddon, NativeAddonLoadError } from './loader';

interface McpAddon {
    mcpRetryAfterMs(header: string, nowMs: number): number | null;
    mcpSseLastData(body: string): string | null;
    mcpShouldRestartSession(status: number, hasSession: boolean, retryAllowed: boolean, method?: string): boolean;
}

function addon(): McpAddon {
    const native = loadNativeSdksAddon() as Partial<McpAddon>;
    if (typeof native.mcpRetryAfterMs !== 'function' || typeof native.mcpSseLastData !== 'function'
        || typeof native.mcpShouldRestartSession !== 'function') {
        throw new NativeAddonLoadError(
            '@plusplusoneplusplus/coc-native: the SDK addon does not export the Teams MCP transport rules.\n' +
                'The binary predates them — rebuild it with `npm run build:native:sdks -w packages/coc-native`.',
        );
    }
    return native as McpAddon;
}

/** Retry-After in milliseconds, or `undefined` when absent or unusable. */
export const mcpRetryAfterMs = (header: string | null, nowMs = Date.now()): number | undefined =>
    header === null ? undefined : addon().mcpRetryAfterMs(header, nowMs) ?? undefined;

/** The last `data: ` line of an event-stream body, or `undefined`. */
export const mcpSseLastData = (body: string): string | undefined => addon().mcpSseLastData(body) ?? undefined;

/** A 404 on an established session means it expired and may be restarted once. */
export const mcpShouldRestartSession = (status: number, hasSession: boolean, retryAllowed: boolean, method?: unknown): boolean =>
    addon().mcpShouldRestartSession(status, hasSession, retryAllowed, typeof method === 'string' ? method : undefined);
