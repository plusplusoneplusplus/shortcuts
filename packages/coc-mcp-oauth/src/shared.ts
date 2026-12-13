import { loadNativeMcpOAuth } from '@plusplusoneplusplus/coc-native';
import type { McpServerAuthInfo } from './types';

/**
 * The entry key Claude Code and Codex share: `<name>|<first 16 hex of
 * sha256(JSON {type, url, headers})>`. Codex always hashes type `http` with
 * empty headers; Claude Code hashes the configured type and headers.
 */
export function mcpServerStoreKey(
    name: string,
    server: { type: string; url: string; headers?: Record<string, string> },
): string {
    return loadNativeMcpOAuth().mcpServerStoreKey(name, server.type, server.url, nativeHeaders(server.headers));
}

/** Headers in `Object.entries` order, the order `JSON.stringify` hashes them in. */
export function nativeHeaders(headers: Record<string, string> | undefined): { name: string; value: string }[] {
    return Object.entries(headers ?? {}).map(([name, value]) => ({ name, value }));
}

/** Native status objects carry `undefined` fields; report only those present. */
export function toAuthInfo(info: { status: string; expiresAt?: number | null; hasRefreshToken?: boolean | null }): McpServerAuthInfo {
    const result: McpServerAuthInfo = { status: info.status as McpServerAuthInfo['status'] };
    if (info.expiresAt != null) result.expiresAt = info.expiresAt;
    if (info.hasRefreshToken != null) result.hasRefreshToken = info.hasRefreshToken;
    return result;
}
