/**
 * MCP server OAuth: native token stores, pending-flow registry and Copilot
 * cache maintenance.
 */

import * as os from 'os';
import * as path from 'path';
import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import type { NativeAddonStatus } from './types';

export type NativeMcpOAuthAuthInfo = Bindings.McpOAuthAuthInfo;
export type NativeMcpOAuthCachedAuth = Bindings.McpOAuthCachedAuth;
export type NativeMcpServerHeader = Bindings.McpServerHeader;
export type NativeClaudeMcpOAuthStoreOptions = Bindings.ClaudeMcpOAuthStoreOptions;
export type NativeCodexMcpOAuthStoreOptions = Bindings.CodexMcpOAuthStoreOptions;
export type NativeClaudeMcpOAuthStore = Bindings.ClaudeMcpOAuthStore;
export type NativeCodexMcpOAuthStore = Bindings.CodexMcpOAuthStore;
export type NativeMcpOauthManager = Bindings.McpOauthManager;

export type McpServerAuthStatus = 'authenticated' | 'expired' | 'required' | 'not-required' | 'unknown';
export type McpOAuthProvider = 'copilot' | 'claude' | 'codex';
export type PendingMcpOAuthStatus = 'pending' | 'completed' | 'failed';

export interface McpServerAuthInfo {
    status: McpServerAuthStatus;
    expiresAt?: number;
    hasRefreshToken?: boolean;
}

export interface MaintenancePassResult {
    dedup: { groups: number; duplicatesRemoved: number };
    refresh: { attempted: number; succeeded: number; invalidated: number; transientFailures: number };
}

export interface McpServerRef {
    name?: string;
    headers?: Record<string, string>;
}

export interface McpOAuthTokenStore {
    readonly provider: McpOAuthProvider;
    readonly location: string;
    getAuthInfo(serverUrl: string | undefined, transport?: string, server?: McpServerRef): McpServerAuthInfo;
    getAccessToken(serverUrl: string, server?: McpServerRef): string | undefined;
    clear(serverUrl: string, server?: McpServerRef): boolean;
    maintain?(options?: { skipServerUrls?: Iterable<string | undefined> }): Promise<MaintenancePassResult>;
}

export interface PendingMcpOAuth {
    id: string;
    serverName: string;
    serverUrl: string;
    authorizationUrl?: string;
    processId?: string;
    workspaceId?: string;
    status: PendingMcpOAuthStatus;
    createdAt: number;
    updatedAt: number;
    error?: string;
    originalMessage?: string;
    originalTurnIndex?: number;
}

export interface RegisterMcpOAuthInput {
    requestId?: string;
    serverName: string;
    serverUrl: string;
    authorizationUrl?: string;
    processId?: string;
    workspaceId?: string;
    originalMessage?: string;
    originalTurnIndex?: number;
}

export interface McpOauthManagerOptions {
    ttlMs?: number;
    now?: () => number;
}

export const DEFAULT_MCP_OAUTH_TTL_MS = 10 * 60 * 1000;

/** The exact addon slice the MCP OAuth capability requires. */
export interface NativeMcpOAuthAddon {
    readOsSecret: typeof Bindings.readOsSecret;
    decodeKeychainValue: typeof Bindings.decodeKeychainValue;
    mcpServerStoreKey: typeof Bindings.mcpServerStoreKey;
    readCopilotMcpServerAuth: typeof Bindings.readCopilotMcpServerAuth;
    clearCopilotMcpServerAuth: typeof Bindings.clearCopilotMcpServerAuth;
    runMcpOauthMaintenancePass: typeof Bindings.runMcpOauthMaintenancePass;
    aadTokenEndpoint: typeof Bindings.aadTokenEndpoint;
    composeRefreshScope: typeof Bindings.composeRefreshScope;
    sanitizeRequestScope: typeof Bindings.sanitizeRequestScope;
    McpOauthManager: typeof Bindings.McpOauthManager;
    ClaudeMcpOAuthStore: typeof Bindings.ClaudeMcpOAuthStore;
    CodexMcpOAuthStore: typeof Bindings.CodexMcpOAuthStore;
}

const FUNCTIONS = [
    'readOsSecret',
    'decodeKeychainValue',
    'mcpServerStoreKey',
    'readCopilotMcpServerAuth',
    'clearCopilotMcpServerAuth',
    'runMcpOauthMaintenancePass',
    'aadTokenEndpoint',
    'composeRefreshScope',
    'sanitizeRequestScope',
] as const;

function isMcpOAuthAddon(addon: unknown): addon is NativeMcpOAuthAddon {
    const candidate = addon as NativeMcpOAuthAddon | null;
    if (!candidate) return false;
    return (
        FUNCTIONS.every(name => typeof candidate[name] === 'function') &&
        typeof candidate.ClaudeMcpOAuthStore?.prototype?.getAuthInfo === 'function' &&
        typeof candidate.CodexMcpOAuthStore?.prototype?.getAuthInfo === 'function'
        && typeof candidate.McpOauthManager?.prototype?.getPending === 'function'
    );
}

/**
 * Load the MCP OAuth storage capability.
 *
 * Throws {@link NativeAddonLoadError} for a missing, unloadable, or
 * capability-stale binary.
 */
export function loadNativeMcpOAuth(): NativeMcpOAuthAddon {
    const addon = loadNativeAddon();
    if (isMcpOAuthAddon(addon)) return addon;
    const { binaryPath } = nativeAddonStatus();
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${binaryPath} loaded but does not export the MCP OAuth capability.\n` +
            'The binary predates it — rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/** Whether the capability is usable, and why not. Never throws. */
export function nativeMcpOAuthStatus(): NativeAddonStatus {
    const status = nativeAddonStatus();
    if (!status.loaded) return status;
    if (isMcpOAuthAddon(loadNativeAddon())) return status;
    return {
        loaded: false,
        binaryPath: status.binaryPath,
        reason: `${status.binaryPath} does not export the MCP OAuth capability`,
    };
}

export type OsSecretReader = (service: string, account: string) => string | undefined | null;

export function readOsSecret(service: string, account: string): string | undefined {
    return loadNativeMcpOAuth().readOsSecret(service, account) ?? undefined;
}

export function decodeKeychainValue(value: string): string {
    return loadNativeMcpOAuth().decodeKeychainValue(value);
}

function nativeHeaders(headers?: Record<string, string>): NativeMcpServerHeader[] | undefined {
    if (!headers) return undefined;
    return Object.entries(headers).map(([name, value]) => ({ name, value }));
}

function toAuthInfo(info: NativeMcpOAuthAuthInfo): McpServerAuthInfo {
    return {
        status: info.status as McpServerAuthStatus,
        expiresAt: info.expiresAt ?? undefined,
        hasRefreshToken: info.hasRefreshToken ?? undefined,
    };
}

export function mcpServerStoreKey(
    name: string,
    server: { type?: string; url?: string; headers?: Record<string, string> },
): string {
    return loadNativeMcpOAuth().mcpServerStoreKey(
        name,
        server.type ?? '',
        server.url ?? '',
        nativeHeaders(server.headers),
    );
}

export function getMcpOauthCacheDir(homeDir?: string): string {
    return path.join(homeDir ?? os.homedir(), '.copilot', 'mcp-oauth-config');
}

export function readMcpServerAuthInfo(
    serverUrl: string | undefined,
    serverType?: string,
    homeDir?: string,
): McpServerAuthInfo {
    return toAuthInfo(loadNativeMcpOAuth().readCopilotMcpServerAuth(
        getMcpOauthCacheDir(homeDir), Date.now(), serverUrl, serverType).info);
}

export function readMcpServerAccessToken(serverUrl: string, homeDir?: string): string | undefined {
    return loadNativeMcpOAuth().readCopilotMcpServerAuth(
        getMcpOauthCacheDir(homeDir), Date.now(), serverUrl, undefined).accessToken ?? undefined;
}

export function clearMcpServerAuth(serverUrl: string, homeDir?: string): boolean {
    return loadNativeMcpOAuth().clearCopilotMcpServerAuth(getMcpOauthCacheDir(homeDir), serverUrl);
}

export function aadTokenEndpoint(authorizationServerUrl: string | undefined): string | undefined {
    return loadNativeMcpOAuth().aadTokenEndpoint(authorizationServerUrl) ?? undefined;
}

export function composeRefreshScope(originalScope: string | undefined): string {
    return loadNativeMcpOAuth().composeRefreshScope(originalScope);
}

export function sanitizeRequestScope(scope: string): string {
    return loadNativeMcpOAuth().sanitizeRequestScope(scope);
}

export interface MaintenancePassOptions {
    homeDir?: string;
    skipServerUrls?: Iterable<string | undefined> | (() => Iterable<string | undefined>);
    expiryWindowSeconds?: number;
    now?: () => number;
    logger?: {
        debug?: (...args: unknown[]) => void;
        info?: (...args: unknown[]) => void;
        warn?: (...args: unknown[]) => void;
    };
}

export interface MaintenanceTimerOptions extends MaintenancePassOptions {
    intervalMs?: number;
    runOnStart?: boolean;
}

export interface MaintenanceTimerHandle {
    stop(): void;
    runNow(): Promise<MaintenancePassResult>;
}

export async function runMcpOauthMaintenancePass(
    options: MaintenancePassOptions = {},
): Promise<MaintenancePassResult> {
    const cacheDir = getMcpOauthCacheDir(options.homeDir);
    const skip = typeof options.skipServerUrls === 'function'
        ? options.skipServerUrls()
        : options.skipServerUrls;
    const result = await loadNativeMcpOAuth().runMcpOauthMaintenancePass(
        cacheDir,
        (options.now ?? Date.now)(),
        options.expiryWindowSeconds ?? 600,
        [...(skip ?? [])].filter((url): url is string => typeof url === 'string'),
    );
    if (result.dedup.duplicatesRemoved || result.refresh.succeeded || result.refresh.invalidated || result.refresh.transientFailures) {
        options.logger?.info?.(
            `[McpOauthRefresher] pass complete: groups=${result.dedup.groups} duplicatesRemoved=${result.dedup.duplicatesRemoved} ` +
            `refresh.attempted=${result.refresh.attempted} refresh.succeeded=${result.refresh.succeeded} ` +
            `refresh.invalidated=${result.refresh.invalidated} refresh.transientFailures=${result.refresh.transientFailures}`,
        );
    }
    return {
        dedup: result.dedup,
        refresh: result.refresh,
    };
}

export function startMcpOauthMaintenanceTimer(
    options: MaintenanceTimerOptions = {},
): MaintenanceTimerHandle {
    const intervalMs = Math.max(60_000, options.intervalMs ?? 5 * 60_000);
    const runOnStart = options.runOnStart ?? true;
    let stopped = false;
    let inFlight = false;
    const runOnce = async (): Promise<MaintenancePassResult> => {
        if (inFlight) {
            return { dedup: { groups: 0, duplicatesRemoved: 0 }, refresh: { attempted: 0, succeeded: 0, invalidated: 0, transientFailures: 0 } };
        }
        inFlight = true;
        try {
            return await runMcpOauthMaintenancePass(options);
        } finally {
            inFlight = false;
        }
    };
    const handle = setInterval(() => { if (!stopped) void runOnce(); }, intervalMs);
    if (typeof handle.unref === 'function') handle.unref();
    if (runOnStart) setImmediate(() => { if (!stopped) void runOnce(); });
    return {
        stop: () => {
            if (stopped) return;
            stopped = true;
            clearInterval(handle);
        },
        runNow: runOnce,
    };
}

export interface CopilotMcpOAuthStoreOptions extends Omit<MaintenancePassOptions, 'skipServerUrls'> {}

export function createCopilotMcpOAuthStore(options: CopilotMcpOAuthStoreOptions = {}): McpOAuthTokenStore {
    return {
        provider: 'copilot',
        location: getMcpOauthCacheDir(options.homeDir),
        getAuthInfo: (serverUrl, transport) => readMcpServerAuthInfo(serverUrl, transport, options.homeDir),
        getAccessToken: serverUrl => readMcpServerAccessToken(serverUrl, options.homeDir),
        clear: serverUrl => clearMcpServerAuth(serverUrl, options.homeDir),
        maintain: maintenance => runMcpOauthMaintenancePass({ ...options, ...maintenance }),
    };
}

export interface ClaudeMcpOAuthStoreOptions {
    homeDir?: string;
    configDir?: string;
    platform?: NodeJS.Platform;
    username?: string;
    readSecret?: OsSecretReader;
    env?: NodeJS.ProcessEnv;
    now?: () => number;
}

export const CLAUDE_KEYCHAIN_SERVICE = 'Claude Code-credentials';

function defaultUsername(env: NodeJS.ProcessEnv): string | undefined {
    try { return env.USER || os.userInfo().username; } catch { return undefined; }
}

export function createClaudeMcpOAuthStore(options: ClaudeMcpOAuthStoreOptions = {}): McpOAuthTokenStore {
    const env = options.env ?? process.env;
    const homeDir = options.homeDir ?? os.homedir();
    const customConfigDir = options.configDir ?? env.CLAUDE_CONFIG_DIR;
    const configDir = customConfigDir || path.join(homeDir, '.claude');
    const now = options.now ?? Date.now;
    let native: NativeClaudeMcpOAuthStore | undefined;
    const store = (): NativeClaudeMcpOAuthStore => native ??= new (loadNativeMcpOAuth().ClaudeMcpOAuthStore)({
        file: path.join(configDir, '.credentials.json'),
        customConfigDir: customConfigDir || undefined,
        platform: options.platform ?? process.platform,
        username: options.username,
        defaultUsername: options.username === undefined ? defaultUsername(env) : undefined,
    }, options.readSecret);
    return {
        provider: 'claude',
        get location() { return store().location; },
        getAuthInfo: (serverUrl, transport, server) => toAuthInfo(
            store().getAuthInfo(now(), serverUrl, transport, server?.name, nativeHeaders(server?.headers))),
        getAccessToken: (serverUrl, server) =>
            store().getAccessToken(now(), serverUrl, server?.name, nativeHeaders(server?.headers)) ?? undefined,
        clear: (serverUrl, server) => store().clear(serverUrl, server?.name),
    };
}

export interface CodexMcpOAuthStoreOptions {
    homeDir?: string;
    codexHome?: string;
    platform?: NodeJS.Platform;
    readSecret?: OsSecretReader;
    env?: NodeJS.ProcessEnv;
    now?: () => number;
}

export const CODEX_KEYRING_SERVICE = 'Codex MCP Credentials';

export function createCodexMcpOAuthStore(options: CodexMcpOAuthStoreOptions = {}): McpOAuthTokenStore {
    const env = options.env ?? process.env;
    const codexHome = options.codexHome ?? (env.CODEX_HOME || path.join(options.homeDir ?? os.homedir(), '.codex'));
    const now = options.now ?? Date.now;
    let native: NativeCodexMcpOAuthStore | undefined;
    const store = (): NativeCodexMcpOAuthStore => native ??= new (loadNativeMcpOAuth().CodexMcpOAuthStore)({
        file: path.join(codexHome, '.credentials.json'),
        platform: options.platform ?? process.platform,
    }, options.readSecret);
    return {
        provider: 'codex',
        get location() { return store().location; },
        getAuthInfo: (serverUrl, transport, server) =>
            toAuthInfo(store().getAuthInfo(now(), serverUrl, transport, server?.name)),
        getAccessToken: (serverUrl, server) =>
            store().getAccessToken(now(), serverUrl, server?.name) ?? undefined,
        clear: (serverUrl, server) => store().clear(serverUrl, server?.name),
    };
}

function toPending(entry: Bindings.PendingMcpOAuth): PendingMcpOAuth {
    return {
        id: entry.id,
        serverName: entry.serverName,
        serverUrl: entry.serverUrl,
        authorizationUrl: entry.authorizationUrl ?? undefined,
        processId: entry.processId ?? undefined,
        workspaceId: entry.workspaceId ?? undefined,
        status: entry.status as PendingMcpOAuthStatus,
        createdAt: entry.createdAt,
        updatedAt: entry.updatedAt,
        error: entry.error ?? undefined,
        originalMessage: entry.originalMessage ?? undefined,
        originalTurnIndex: entry.originalTurnIndex ?? undefined,
    };
}

export class McpOauthManager {
    private readonly inner: NativeMcpOauthManager;
    private readonly now: () => number;

    constructor(options: McpOauthManagerOptions = {}) {
        this.now = options.now ?? Date.now;
        this.inner = new (loadNativeMcpOAuth().McpOauthManager)(options.ttlMs, this.now());
    }

    addPending(input: RegisterMcpOAuthInput): PendingMcpOAuth {
        return toPending(this.inner.addPending({
            requestId: input.requestId,
            serverName: input.serverName,
            serverUrl: input.serverUrl,
            authorizationUrl: input.authorizationUrl,
            processId: input.processId,
            workspaceId: input.workspaceId,
            originalMessage: input.originalMessage,
            originalTurnIndex: input.originalTurnIndex,
        }, this.now()));
    }

    getPending(id: string): PendingMcpOAuth | undefined {
        const entry = this.inner.getPending(id, this.now());
        return entry ? toPending(entry) : undefined;
    }

    listPending(filter?: { status?: PendingMcpOAuthStatus; processId?: string; workspaceId?: string }): PendingMcpOAuth[] {
        return this.inner.listPending(
            filter?.status,
            filter?.processId,
            filter?.workspaceId,
            this.now(),
        ).map(toPending);
    }

    resolve(id: string, status: 'completed' | 'failed', error?: string): PendingMcpOAuth | undefined {
        const entry = this.inner.resolve(id, status, error, this.now());
        return entry ? toPending(entry) : undefined;
    }

    remove(id: string): boolean {
        return this.inner.remove(id);
    }

    clear(): void {
        this.inner.clear();
    }

    sweepExpired(): void {
        this.inner.sweepExpired(this.now());
    }
}
