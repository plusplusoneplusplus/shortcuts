import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs';
import { createMcpConfigCache, mergeMcpServerMaps, type McpConfigFileLoad, type NativeMcpConfigCache } from '@plusplusoneplusplus/coc-native';
import { MCPServerConfig } from './types';
import { getAIServiceLogger } from './logger';

/**
 * Structure of the MCP config file (~/.copilot/mcp-config.json)
 */
export interface MCPConfigFile {
    /** Map of server names to their configurations */
    mcpServers?: Record<string, MCPServerConfig>;
}

/**
 * Structure of workspace MCP config (.vscode/mcp.json)
 */
export interface VSCodeMCPConfigFile {
    /** Map of server names to their configurations */
    servers?: Record<string, MCPServerConfig>;
}

export interface MCPConfigLoadResult {
    /** Whether the config was loaded successfully */
    success: boolean;
    /** The loaded MCP server configurations (empty object if not found or error) */
    mcpServers: Record<string, MCPServerConfig>;
    /** Path to the config file that was checked */
    configPath: string;
    /** Error message if loading failed */
    error?: string;
    /** Whether the config file exists */
    fileExists: boolean;
}

/** Config directory name under the home directory */
const CONFIG_DIR = '.copilot';
const CONFIG_FILE = 'mcp-config.json';
const WORKSPACE_CONFIG_DIR = '.vscode';
const WORKSPACE_MCP_CONFIG_FILE = 'mcp.json';

/**
 * Reading, parsing, normalizing and the per-path cache live in Rust
 * (`coc-native` `rust/core/src/mcp_config.rs`); created on first use.
 */
let nativeCache: NativeMcpConfigCache | undefined;

function configCache(): NativeMcpConfigCache {
    return (nativeCache ??= createMcpConfigCache());
}

/** Override for home directory (used for testing) */
let homeDirectoryOverride: string | null = null;

/**
 * Testing seam; `null` restores the system default. Clears the config cache.
 */
export function setHomeDirectoryOverride(dir: string | null): void {
    homeDirectoryOverride = dir;
    // Clear cache when home directory changes
    nativeCache?.clear();
}

/** The testing override when one is set, otherwise `os.homedir()`. */
export function getHomeDirectory(): string {
    // Return override if set (for testing)
    if (homeDirectoryOverride !== null) {
        return homeDirectoryOverride;
    }
    // os.homedir() handles all platforms correctly:
    // - Windows: %USERPROFILE% or %HOMEDRIVE%%HOMEPATH%
    // - macOS/Linux: $HOME or from /etc/passwd
    return os.homedir();
}

/** Path to `~/.copilot/mcp-config.json`. */
export function getMcpConfigPath(): string {
    return path.join(getHomeDirectory(), CONFIG_DIR, CONFIG_FILE);
}

/** Path to `<workingDirectory>/.vscode/mcp.json`. */
export function getWorkspaceMcpConfigPath(workingDirectory: string): string {
    return path.join(workingDirectory, WORKSPACE_CONFIG_DIR, WORKSPACE_MCP_CONFIG_FILE);
}

function toLoadResult(load: McpConfigFileLoad): MCPConfigLoadResult {
    return {
        success: load.success,
        mcpServers: JSON.parse(load.serversJson) as Record<string, MCPServerConfig>,
        configPath: load.configPath,
        fileExists: load.fileExists,
        ...(load.error !== undefined && load.error !== null ? { error: load.error } : {}),
    };
}

function loadMcpConfigFromPath(
    configPath: string,
    source: 'global' | 'workspace',
    forceReload = false,
): MCPConfigLoadResult {
    const aiLog = getAIServiceLogger();
    const load = configCache().load(configPath, source, forceReload);
    const result = toLoadResult(load);
    if (load.fromCache) {
        aiLog.debug({ configPath, source }, 'Returning cached MCP config');
        return result;
    }
    for (const skipped of load.skipped) {
        aiLog.warn(
            { serverName: skipped.name, reason: skipped.reason },
            skipped.reason === 'not-an-object'
                ? '[MCP] Workspace server entry is not an object — skipped'
                : '[MCP] Workspace server failed normalization (missing command/url or unsupported type) — skipped',
        );
    }
    if (!load.fileExists) {
        aiLog.debug({ configPath, fileExists: false, source }, 'MCP config file not found (this is normal if not configured)');
    } else if (load.success) {
        aiLog.debug({ configPath, serverCount: Object.keys(result.mcpServers).length, fileExists: true, success: true, source }, 'MCP config loaded');
    } else {
        aiLog.warn({ configPath, error: load.error, fileExists: true, success: false, source }, 'Failed to parse MCP config file');
    }
    return result;
}

/**
 * Load MCP servers from `~/.copilot/mcp-config.json`. Results are cached after
 * the first load; `forceReload` bypasses the cache.
 */
export function loadDefaultMcpConfig(forceReload = false): MCPConfigLoadResult {
    return loadMcpConfigFromPath(getMcpConfigPath(), 'global', forceReload);
}

/**
 * Load MCP servers from `<workingDirectory>/.vscode/mcp.json`, normalizing the
 * file's top-level `servers` map to the `mcpServers` shape. `forceReload`
 * bypasses the cache.
 */
export function loadWorkspaceMcpConfig(workingDirectory: string, forceReload = false): MCPConfigLoadResult {
    return loadMcpConfigFromPath(getWorkspaceMcpConfigPath(workingDirectory), 'workspace', forceReload);
}

/** Convenience wrapper for async contexts; the load itself is synchronous. */
export async function loadDefaultMcpConfigAsync(forceReload = false): Promise<MCPConfigLoadResult> {
    return loadDefaultMcpConfig(forceReload);
}

/** Merge default and explicit MCP servers; explicit entries win, explicit `{}` disables all. */
export function mergeMcpConfigs(
    defaultConfig: Record<string, MCPServerConfig>,
    explicitConfig?: Record<string, MCPServerConfig>
): Record<string, MCPServerConfig> {
    return mergeMcpServerMaps([defaultConfig], explicitConfig);
}

/**
 * Merge MCP server configurations from global, workspace, and explicit sources.
 * Later sources take precedence. Explicit empty config disables all MCP servers.
 */
export function mergeMcpConfigSources(
    globalConfig: Record<string, MCPServerConfig>,
    workspaceConfig: Record<string, MCPServerConfig>,
    explicitConfig?: Record<string, MCPServerConfig>,
): Record<string, MCPServerConfig> {
    return mergeMcpServerMaps([globalConfig, workspaceConfig], explicitConfig);
}

/**
 * Load and merge global, workspace, and explicit MCP sources for a request.
 */
export function loadEffectiveMcpConfig(options: {
    workingDirectory?: string;
    explicitMcpServers?: Record<string, MCPServerConfig>;
    loadDefaultMcpConfig?: boolean;
    forceReload?: boolean;
}): MCPConfigLoadResult {
    const shouldLoadDefaultMcp = options.loadDefaultMcpConfig !== false;

    if (!shouldLoadDefaultMcp) {
        return {
            success: true,
            mcpServers: options.explicitMcpServers ?? {},
            configPath: '',
            fileExists: false,
        };
    }

    const globalConfig = loadDefaultMcpConfig(options.forceReload);
    const workspaceConfig = options.workingDirectory
        ? loadWorkspaceMcpConfig(options.workingDirectory, options.forceReload)
        : {
            success: true,
            mcpServers: {},
            configPath: '',
            fileExists: false,
        };

    const aiLog = getAIServiceLogger();
    aiLog.debug(
        {
            globalConfigPath: globalConfig.configPath,
            globalFileExists: globalConfig.fileExists,
            globalSuccess: globalConfig.success,
            globalServerCount: Object.keys(globalConfig.mcpServers).length,
            workspaceConfigPath: workspaceConfig.configPath || '(none)',
            workspaceFileExists: workspaceConfig.fileExists,
            workspaceSuccess: workspaceConfig.success,
            workspaceServerCount: Object.keys(workspaceConfig.mcpServers).length,
            explicitServerCount: options.explicitMcpServers ? Object.keys(options.explicitMcpServers).length : 0,
        },
        '[MCP] Merging config sources',
    );
    if (globalConfig.error) aiLog.warn({ error: globalConfig.error }, '[MCP] Global config error');
    if (workspaceConfig.error) aiLog.warn({ error: workspaceConfig.error }, '[MCP] Workspace config error');

    const success = globalConfig.success && workspaceConfig.success;
    const error = [globalConfig.error, workspaceConfig.error].filter(Boolean).join('; ') || undefined;

    const merged = mergeMcpConfigSources(globalConfig.mcpServers, workspaceConfig.mcpServers, options.explicitMcpServers);
    aiLog.debug(
        { totalServerCount: Object.keys(merged).length, serverNames: Object.keys(merged) },
        '[MCP] Effective config resolved',
    );
    return {
        success,
        mcpServers: merged,
        configPath: workspaceConfig.configPath || globalConfig.configPath,
        fileExists: globalConfig.fileExists || workspaceConfig.fileExists,
        ...(error ? { error } : {}),
    };
}

/**
 * Invalidate the cached entry for a specific config file path.
 * Call this immediately after writing to a config file so subsequent
 * reads reload from disk instead of returning stale data.
 *
 * @param configPath - Absolute path to the config file whose cache entry should be removed
 */
export function invalidateCachedConfig(configPath: string): void {
    nativeCache?.invalidate(configPath);
}

/** Drop every cached config — for tests, or after an external file change. */
export function clearMcpConfigCache(): void {
    const aiLog = getAIServiceLogger();
    aiLog.debug('Clearing MCP config cache');
    nativeCache?.clear();
}

/** Whether a config file exists at the default location. */
export function mcpConfigExists(): boolean {
    return fs.existsSync(getMcpConfigPath());
}

/** The cached entry for `configPath`, or null when nothing has been loaded. */
export function getCachedMcpConfig(configPath = getMcpConfigPath()): MCPConfigLoadResult | null {
    const load = nativeCache?.cached(configPath);
    return load ? toLoadResult(load) : null;
}
