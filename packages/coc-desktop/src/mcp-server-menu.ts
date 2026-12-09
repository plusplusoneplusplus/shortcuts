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

/** Read `features.mcpServer` from the server's admin config. */
export async function readMcpServerEnabled(serverUrl: string, fetchImpl: FetchLike = fetch): Promise<boolean> {
    const res = await fetchImpl(`${serverUrl.replace(/\/+$/, '')}/api/admin/config`);
    if (!res.ok) {throw new Error(`Reading CoC settings failed (HTTP ${res.status}).`);}
    return readEnabled(await res.json());
}

/** Write `features.mcpServer`; resolves to the value the server now holds. */
export async function writeMcpServerEnabled(serverUrl: string, enabled: boolean, fetchImpl: FetchLike = fetch): Promise<boolean> {
    const res = await fetchImpl(`${serverUrl.replace(/\/+$/, '')}/api/admin/config`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ [MCP_SERVER_SETTING_KEY]: enabled }),
    });
    if (!res.ok) {throw new Error(`Saving the MCP Server setting failed (HTTP ${res.status}).`);}
    return readEnabled(await res.json());
}

function readEnabled(body: unknown): boolean {
    const resolved = (body as { resolved?: { features?: { mcpServer?: unknown } } } | null)?.resolved;
    return resolved?.features?.mcpServer === true;
}
