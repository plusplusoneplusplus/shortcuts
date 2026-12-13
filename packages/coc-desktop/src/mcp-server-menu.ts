/**
 * CoC Desktop — the "MCP Server" menu.
 *
 * Turns the server's local MCP endpoint (`/mcp`, Streamable HTTP) on and off
 * through the server's own admin API (`features.mcpServer`), so it works the
 * same whether the desktop forked its server or attached to an external
 * `coc serve`. The setting is live on the server and persists in `~/.coc`.
 *
 * Electron-free (type-only electron import) so the template and the admin
 * calls are unit-testable under plain Node; `main.ts` wires the clipboard and
 * `Menu` rebuilds.
 */

import type { MenuItemConstructorOptions } from 'electron';

export const MCP_SERVER_MENU_LABEL = 'MCP Server';
export const MCP_SERVER_ENABLE_LABEL = 'Enable MCP Server';
export const MCP_SERVER_COPY_URL_LABEL = 'Copy MCP URL';
export const MCP_SERVER_COPY_CLAUDE_COMMAND_LABEL = 'Copy Claude Code Command';

/** The admin setting key that switches the endpoint. */
export const MCP_SERVER_SETTING_KEY = 'features.mcpServer';

export interface McpServerMenuInput {
    /** Base URL of the server the desktop is showing; undefined until it is up. */
    serverUrl?: string;
    /** Last known setting; undefined while unknown (server not up or read failed). */
    enabled?: boolean;
    handlers: {
        onSetEnabled: (enabled: boolean) => void;
        onCopy: (text: string) => void;
    };
}

/** The MCP endpoint URL for a server base URL. */
export function mcpEndpointUrl(serverUrl: string): string {
    return `${serverUrl.replace(/\/+$/, '')}/mcp`;
}

/** The Claude Code command that registers the endpoint. */
export function claudeCodeAddCommand(serverUrl: string): string {
    return `claude mcp add --transport http coc ${mcpEndpointUrl(serverUrl)}`;
}

export function mcpServerStatusLabel(serverUrl: string | undefined, enabled: boolean | undefined): string {
    if (!serverUrl || enabled === undefined) {return 'Status: Unknown';}
    return enabled ? `Status: On at ${mcpEndpointUrl(serverUrl)}` : 'Status: Off';
}

/**
 * Rows, in order: a disabled status row; the Enable checkbox (disabled until
 * the state is known); and, while on, Copy MCP URL and Copy Claude Code Command.
 */
export function buildMcpServerMenu(input: McpServerMenuInput): MenuItemConstructorOptions {
    const { serverUrl, enabled, handlers } = input;
    const known = serverUrl !== undefined && enabled !== undefined;
    const items: MenuItemConstructorOptions[] = [
        { label: mcpServerStatusLabel(serverUrl, enabled), enabled: false },
        { type: 'separator' },
        {
            label: MCP_SERVER_ENABLE_LABEL,
            type: 'checkbox',
            checked: enabled === true,
            enabled: known,
            click: () => handlers.onSetEnabled(!enabled),
        },
    ];
    if (serverUrl && enabled) {
        items.push(
            { type: 'separator' },
            { label: MCP_SERVER_COPY_URL_LABEL, click: () => handlers.onCopy(mcpEndpointUrl(serverUrl)) },
            { label: MCP_SERVER_COPY_CLAUDE_COMMAND_LABEL, click: () => handlers.onCopy(claudeCodeAddCommand(serverUrl)) },
        );
    }
    return { label: MCP_SERVER_MENU_LABEL, submenu: items };
}

type FetchLike = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<{
    ok: boolean;
    status: number;
    json(): Promise<unknown>;
}>;

const SERVER_SCOPE = { kind: 'SETTING_SCOPE_KIND_SERVER' };

/** POST a Connect JSON call to the server's SettingService. */
async function callSettings(serverUrl: string, method: 'GetSettings' | 'UpdateSettings', body: unknown, fetchImpl: FetchLike) {
    return fetchImpl(`${serverUrl.replace(/\/+$/, '')}/rpc/coc.v1.SettingService/${method}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
    });
}

/** Read `features.mcpServer` from the server's settings (SERVER scope). */
export async function readMcpServerEnabled(serverUrl: string, fetchImpl: FetchLike = fetch): Promise<boolean> {
    const res = await callSettings(serverUrl, 'GetSettings', { scope: SERVER_SCOPE, keys: [MCP_SERVER_SETTING_KEY] }, fetchImpl);
    if (!res.ok) {throw new Error(`Reading CoC settings failed (HTTP ${res.status}).`);}
    const values = (await res.json() as { values?: Record<string, unknown> } | null)?.values;
    return values?.[MCP_SERVER_SETTING_KEY] === true;
}

/** Write `features.mcpServer`; resolves to the value the server now holds. */
export async function writeMcpServerEnabled(serverUrl: string, enabled: boolean, fetchImpl: FetchLike = fetch): Promise<boolean> {
    const res = await callSettings(serverUrl, 'UpdateSettings', { scope: SERVER_SCOPE, values: { [MCP_SERVER_SETTING_KEY]: enabled } }, fetchImpl);
    if (!res.ok) {throw new Error(`Saving the MCP Server setting failed (HTTP ${res.status}).`);}
    // UpdateSettings answers the whole config by its top-level sections.
    const values = (await res.json() as { values?: { features?: { mcpServer?: unknown } } } | null)?.values;
    return values?.features?.mcpServer === true;
}
