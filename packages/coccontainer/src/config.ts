/**
 * Resolves configuration from ~/.coccontainer/config.yaml with CLI overrides.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import yaml from 'js-yaml';
import { isIc3DirectMessageRegion, type Ic3DirectMessageRegion } from '@plusplusoneplusplus/coc-connector/teams';

export interface WhatsAppConfig {
    /** Native setup is independent of archived top-level Baileys settings. */
    native?: Omit<WhatsAppConfig, 'native' | 'sessionDir'>;
    /** Enable WhatsApp bridge (default: false) */
    enabled?: boolean;
    /** Inactive Baileys auth path, retained for config compatibility. */
    sessionDir?: string;
    /** WA group JID for broadcast (optional) */
    groupJid?: string;
    /** Display name for container in WA messages (default: "CoC") */
    userName?: string;
    /** Agent ID to host global sessions (falls back to first online agent) */
    defaultAgentId?: string;
}

export interface TeamsConfig {
    ic3Region?: Ic3DirectMessageRegion | null;
    /** Enable Teams bridge (default: false) */
    enabled?: boolean;
    /** Transport mode: 'graph' (default, uses Graph API with az tokens) or 'mcp' (Teams MCP server). */
    mode?: 'graph' | 'mcp';
    /** Message target: 'chat' sends DM to self, 'channel' posts to configured channel. Default: 'chat'. */
    target?: 'channel' | 'chat';
    /** Team display name — resolved to ID on startup, created if missing. */
    teamName?: string;
    /** Channel display name — resolved to ID on startup, created if missing. */
    channelName?: string;
    /** Team ID (GUID) — auto-resolved from teamName if not set. */
    teamId?: string;
    /** MCP server URL for the Teams server — required for mcp mode. */
    mcpServerUrl?: string;
    /** Teams channel ID for broadcast — auto-resolved from channelName if not set. */
    channelId?: string;
    /** Display name for bot in Teams messages (default: "CoC") */
    botName?: string;
    /** Active polling interval in ms (default: 12000; idle: 30000) */
    pollIntervalMs?: number;
    /** Agent ID to host global sessions (falls back to first online agent) */
    defaultAgentId?: string;
    /** Azure AD client ID for device code flow (optional, uses Azure CLI public client by default) */
    clientId?: string;
    /** OAuth2 scope for the Teams MCP resource (optional) */
    scope?: string;
    /** Enable verbose debug logging for message polling and routing (default: false) */
    debug?: boolean;
}

export interface ContainerConfig {
    serve?: {
        port?: number;
        host?: string;
        dataDir?: string;
    };
    /** Health check interval in milliseconds */
    healthCheckIntervalMs?: number;
    /** Base port for local tunnel bridge proxies (default: 10400) */
    tunnelBridgeBasePort?: number;
    /** Messaging integrations */
    messaging?: {
        whatsapp?: WhatsAppConfig;
        teams?: TeamsConfig;
    };
}

export interface ResolvedWhatsAppConfig {
    enabled: boolean;
    sessionDir: string;
    groupJid?: string;
    userName: string;
    defaultAgentId?: string;
}

export interface ResolvedTeamsConfig {
    ic3Region?: Ic3DirectMessageRegion | null;
    enabled: boolean;
    mode: 'graph' | 'mcp';
    /** Message target: 'chat' sends DM to self, 'channel' posts to configured channel. */
    target: 'channel' | 'chat';
    teamName?: string;
    channelName?: string;
    teamId?: string;
    mcpServerUrl: string;
    channelId?: string;
    botName: string;
    pollIntervalMs: number;
    defaultAgentId?: string;
    clientId?: string;
    scope?: string;
    /** Enable verbose debug logging for message polling and routing (default: false) */
    debug?: boolean;
}

export interface ResolvedContainerConfig {
    serve: {
        port: number;
        host: string;
        dataDir: string;
    };
    healthCheckIntervalMs: number;
    tunnelBridgeBasePort: number;
    messaging: {
        whatsapp: ResolvedWhatsAppConfig;
        teams: ResolvedTeamsConfig;
    };
}

const DEFAULT_DATA_DIR = path.join(os.homedir(), '.coccontainer');

const DEFAULTS: ResolvedContainerConfig = {
    serve: {
        port: 5000,
        host: '127.0.0.1',
        dataDir: DEFAULT_DATA_DIR,
    },
    healthCheckIntervalMs: 30_000,
    tunnelBridgeBasePort: 10400,
    messaging: {
        whatsapp: {
            enabled: false,
            sessionDir: path.join(DEFAULT_DATA_DIR, 'messaging', 'whatsapp', 'native', 'auth'),
            userName: 'CoC',
        },
        teams: {
            enabled: false,
            // Graph mode disabled: az CLI tokens lack ChatMessage.Send/Chat.ReadWrite scopes.
            // MCP handles discovery/reads; outbound self-chat uses IC3 with an explicit region.
            mode: 'mcp',
            target: 'chat',
            teamName: 'Coc',
            channelName: 'Coc-General',
            mcpServerUrl: 'https://agent365.svc.cloud.microsoft/agents/tenants/72f988bf-86f1-41af-91ab-2d7cd011db47/servers/mcp_TeamsServer',
            botName: 'CoC',
            pollIntervalMs: 12_000,
        },
    },
};

export function getDefaultDataDir(): string {
    return DEFAULT_DATA_DIR;
}

/**
 * Resolve configuration by merging file config with defaults.
 */
export function resolveConfig(overrides?: Partial<ContainerConfig>): ResolvedContainerConfig {
    const fileConfig = loadConfigFile(overrides?.serve?.dataDir ?? DEFAULT_DATA_DIR);
    const dataDir = overrides?.serve?.dataDir ?? fileConfig.serve?.dataDir ?? DEFAULT_DATA_DIR;
    const waFile = fileConfig.messaging?.whatsapp?.native;
    // Programmatic overrides represent fresh, explicit setup. Saved Baileys fields never do.
    const waOver = overrides?.messaging?.whatsapp?.native ?? overrides?.messaging?.whatsapp;
    const teamsFile = fileConfig.messaging?.teams;
    const teamsOver = overrides?.messaging?.teams;
    let ic3Region = teamsOver?.ic3Region !== undefined ? teamsOver.ic3Region : teamsFile?.ic3Region;
    if (ic3Region != null && !isIc3DirectMessageRegion(ic3Region)) {
        ic3Region = null;
        console.warn('[container] Invalid Teams IC3 region in configuration; left unconfigured. Set messaging.teams.ic3Region to amer, emea, or apac in config.yaml or Teams connection settings, then reconnect.');
    }
    return {
        serve: {
            port: overrides?.serve?.port ?? fileConfig.serve?.port ?? DEFAULTS.serve.port,
            host: overrides?.serve?.host ?? fileConfig.serve?.host ?? DEFAULTS.serve.host,
            dataDir,
        },
        healthCheckIntervalMs: overrides?.healthCheckIntervalMs ?? fileConfig.healthCheckIntervalMs ?? DEFAULTS.healthCheckIntervalMs,
        tunnelBridgeBasePort: overrides?.tunnelBridgeBasePort ?? fileConfig.tunnelBridgeBasePort ?? DEFAULTS.tunnelBridgeBasePort,
        messaging: {
            whatsapp: {
                enabled: waOver?.enabled ?? waFile?.enabled ?? DEFAULTS.messaging.whatsapp.enabled,
                sessionDir: path.join(dataDir, 'messaging', 'whatsapp', 'native', 'auth'),
                groupJid: waOver?.groupJid ?? waFile?.groupJid ?? DEFAULTS.messaging.whatsapp.groupJid,
                userName: waOver?.userName ?? waFile?.userName ?? DEFAULTS.messaging.whatsapp.userName,
                defaultAgentId: waOver?.defaultAgentId ?? waFile?.defaultAgentId ?? DEFAULTS.messaging.whatsapp.defaultAgentId,
            },
            teams: {
                ic3Region,
                enabled: teamsOver?.enabled ?? teamsFile?.enabled ?? DEFAULTS.messaging.teams.enabled,
                mode: teamsOver?.mode ?? teamsFile?.mode ?? DEFAULTS.messaging.teams.mode,
                target: (teamsOver as any)?.target ?? (teamsFile as any)?.target ?? DEFAULTS.messaging.teams.target,
                teamName: teamsOver?.teamName ?? teamsFile?.teamName ?? DEFAULTS.messaging.teams.teamName,
                channelName: teamsOver?.channelName ?? teamsFile?.channelName ?? DEFAULTS.messaging.teams.channelName,
                teamId: teamsOver?.teamId ?? teamsFile?.teamId ?? DEFAULTS.messaging.teams.teamId,
                mcpServerUrl: teamsOver?.mcpServerUrl ?? teamsFile?.mcpServerUrl ?? DEFAULTS.messaging.teams.mcpServerUrl,
                channelId: teamsOver?.channelId ?? teamsFile?.channelId ?? DEFAULTS.messaging.teams.channelId,
                botName: teamsOver?.botName ?? teamsFile?.botName ?? DEFAULTS.messaging.teams.botName,
                pollIntervalMs: teamsOver?.pollIntervalMs ?? teamsFile?.pollIntervalMs ?? DEFAULTS.messaging.teams.pollIntervalMs,
                defaultAgentId: teamsOver?.defaultAgentId ?? teamsFile?.defaultAgentId ?? DEFAULTS.messaging.teams.defaultAgentId,
            },
        },
    };
}

function loadConfigFile(dataDir: string): ContainerConfig {
    const configPath = path.join(dataDir, 'config.yaml');
    try {
        if (!fs.existsSync(configPath)) {
            return {};
        }
        const content = fs.readFileSync(configPath, 'utf8');
        return (yaml.load(content) as ContainerConfig) ?? {};
    } catch {
        return {};
    }
}

export function ensureDataDir(dataDir: string = DEFAULT_DATA_DIR): void {
    fs.mkdirSync(dataDir, { recursive: true });
}
