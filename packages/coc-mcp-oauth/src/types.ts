/**
 * Shared types for MCP server OAuth: token-store status, the provider-neutral
 * store interface, and pending sign-in prompts.
 */

/**
 * Auth status for a single MCP server.
 *
 * - `authenticated`: A non-expired access token is present in the cache.
 * - `expired`:       A token exists but `expiresAt` has passed.
 * - `required`:      The credential owner reports that sign-in is required.
 * - `not-required`:  The server is not a remote (HTTP/SSE) MCP server, so no
 *                    OAuth flow applies.
 * - `unknown`:       The files contain no usable credential evidence.
 */
export type McpServerAuthStatus =
    | 'authenticated'
    | 'expired'
    | 'required'
    | 'not-required'
    | 'unknown';

export interface McpServerAuthInfo {
    status: McpServerAuthStatus;
    /** Wall-clock seconds at which the cached access token expires, if known. */
    expiresAt?: number;
    /** True when a refresh token is available alongside the access token. */
    hasRefreshToken?: boolean;
}

/** Agent runtimes whose MCP OAuth token stores CoC can inspect. */
export type McpOAuthProvider = 'copilot' | 'claude' | 'codex';

/** Counters reported by one maintenance pass over a provider's token cache. */
export interface MaintenancePassResult {
    dedup: {
        groups: number;
        duplicatesRemoved: number;
    };
    refresh: {
        attempted: number;
        succeeded: number;
        invalidated: number;
        transientFailures: number;
    };
}

/**
 * One agent runtime's MCP OAuth token cache, seen through a common interface.
 *
 * Each runtime (Copilot SDK, Claude Code, Codex) runs discovery and the
 * browser flow itself and persists tokens in its own format and place. A
 * store reports status, hands out a still-valid access token, forgets a
 * server's credentials to force a fresh sign-in, and optionally keeps the
 * cache healthy (dedup, early refresh). Stores never start a sign-in.
 */
/**
 * How the agent runtime identifies an MCP server besides its URL. Claude Code
 * and Codex key keychain entries by server name and a hash of
 * `{ type, url, headers }`, so a keychain lookup needs these; file lookups
 * fall back to matching the stored server URL.
 */
export interface McpServerRef {
    name?: string;
    headers?: Record<string, string>;
}

export interface McpOAuthTokenStore {
    readonly provider: McpOAuthProvider;
    /** Where the runtime keeps its tokens (a directory, a file or a keychain service). */
    readonly location: string;
    /**
     * Auth status for one MCP server. `transport` short-circuits stdio
     * servers to `not-required`; pass `undefined` to force a lookup.
     */
    getAuthInfo(serverUrl: string | undefined, transport?: string, server?: McpServerRef): McpServerAuthInfo;
    /** A still-valid access token for the server, never refreshed here. */
    getAccessToken(serverUrl: string, server?: McpServerRef): string | undefined;
    /** Delete the server's cached credentials. Returns true when anything was removed. */
    clear(serverUrl: string, server?: McpServerRef): boolean;
    /** Deduplicate entries and refresh tokens near expiry, when the runtime's cache supports it. */
    maintain?(options?: { skipServerUrls?: Iterable<string | undefined> }): Promise<MaintenancePassResult>;
}

/**
 * Pending OAuth requests surfaced by the Copilot SDK's
 * `mcp.oauth_required` event so the dashboard can prompt the user to
 * complete the browser-based authorization flow.
 */

export type PendingMcpOAuthStatus = 'pending' | 'completed' | 'failed';

export interface PendingMcpOAuth {
    /** Stable id (the SDK requestId when available, else a generated uuid). */
    id: string;
    /** Display name of the MCP server requiring OAuth. */
    serverName: string;
    /** URL of the MCP server requiring OAuth. */
    serverUrl: string;
    /**
     * Authorization URL the user must open in a browser to complete the
     * flow. Undefined when the SDK build does not expose a proactive login
     * RPC; consumers should still surface `serverName` so the user can
     * authenticate out-of-band.
     */
    authorizationUrl?: string;
    /** Process (conversation) id that triggered the OAuth requirement. */
    processId?: string;
    /** Workspace id associated with the triggering process. */
    workspaceId?: string;
    /** Lifecycle status. */
    status: PendingMcpOAuthStatus;
    /** Wall-clock creation timestamp (ms since epoch). */
    createdAt: number;
    /** Last update timestamp (ms since epoch). */
    updatedAt: number;
    /** Optional failure reason when status === 'failed'. */
    error?: string;
    /** The original user message that triggered the OAuth requirement (for auto-retry). */
    originalMessage?: string;
    /** The turn index of the original message (for auto-retry). */
    originalTurnIndex?: number;
}

/** Input shape for registering a new pending OAuth request. */
export interface RegisterMcpOAuthInput {
    requestId?: string;
    serverName: string;
    serverUrl: string;
    authorizationUrl?: string;
    processId?: string;
    workspaceId?: string;
    /** The original user message that triggered the OAuth requirement (for auto-retry). */
    originalMessage?: string;
    /** The turn index of the original message (for auto-retry). */
    originalTurnIndex?: number;
}
