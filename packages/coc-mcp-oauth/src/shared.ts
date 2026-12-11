import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import type { McpServerAuthInfo } from './types';

/** Tokens this close to expiry are reported as expired (matches the Copilot reader). */
const EXPIRY_SKEW_MS = 60_000;

/**
 * The entry key Claude Code and Codex share: `<name>|<first 16 hex of
 * sha256(JSON {type, url, headers})>`. Codex always hashes type `http` with
 * empty headers; Claude Code hashes the configured type and headers.
 */
export function mcpServerStoreKey(
    name: string,
    server: { type: string; url: string; headers?: Record<string, string> },
): string {
    const payload = JSON.stringify({ type: server.type, url: server.url, headers: server.headers ?? {} });
    return `${name}|${createHash('sha256').update(payload).digest('hex').slice(0, 16)}`;
}

export function isRemoteTransport(transport: string | undefined): boolean {
    return !transport || transport === 'http' || transport === 'sse';
}

/** Status for one stored credential whose expiry is in epoch milliseconds. */
export function authInfoFromToken(
    token: { accessToken?: string; refreshToken?: string; expiresAtMs?: number } | undefined,
    now = Date.now(),
): { info: McpServerAuthInfo; accessToken?: string } {
    if (!token?.accessToken) return { info: { status: 'unknown' } };
    const hasRefreshToken = typeof token.refreshToken === 'string' && token.refreshToken.length > 0;
    const expiresAt = typeof token.expiresAtMs === 'number' ? Math.floor(token.expiresAtMs / 1000) : undefined;
    if (token.expiresAtMs !== undefined && token.expiresAtMs <= now + EXPIRY_SKEW_MS) {
        return { info: { status: 'expired', expiresAt, hasRefreshToken } };
    }
    return { info: { status: 'authenticated', expiresAt, hasRefreshToken }, accessToken: token.accessToken };
}

/** Of several candidate credentials, prefer one with a token, then the latest expiry. */
export function pickBest<T extends { accessToken?: string; expiresAtMs?: number }>(candidates: T[]): T | undefined {
    return [...candidates].sort((a, b) =>
        Number(!!b.accessToken) - Number(!!a.accessToken)
        || (b.expiresAtMs ?? Number.MAX_SAFE_INTEGER) - (a.expiresAtMs ?? Number.MAX_SAFE_INTEGER))[0];
}

export function readJsonObject(file: string): Record<string, unknown> | undefined {
    try {
        const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
    } catch {
        return undefined;
    }
}

/** Replace a credentials file atomically, keeping it private to the user. */
export function writeJsonObject(file: string, value: Record<string, unknown>): void {
    const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.tmp`);
    fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
    fs.renameSync(tmp, file);
}
