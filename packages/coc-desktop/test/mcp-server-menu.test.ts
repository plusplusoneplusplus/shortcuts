/**
 * Unit tests for the "MCP Server" menu and its admin-config calls.
 */

import { describe, it, expect, vi } from 'vitest';
import type { MenuItemConstructorOptions } from 'electron';
import {
    buildMcpServerMenu,
    claudeCodeAddCommand,
    mcpEndpointUrl,
    mcpServerStatusLabel,
    readMcpServerEnabled,
    writeMcpServerEnabled,
    MCP_SERVER_MENU_LABEL,
    MCP_SERVER_ENABLE_LABEL,
    MCP_SERVER_COPY_URL_LABEL,
    MCP_SERVER_COPY_CLAUDE_COMMAND_LABEL,
    type McpServerMenuInput,
} from '../src/mcp-server-menu';
import { buildAppMenuTemplate } from '../src/app-menu';

type Item = MenuItemConstructorOptions;
const URL_BASE = 'http://127.0.0.1:4000';

function rows(input: Partial<McpServerMenuInput>) {
    const handlers = { onSetEnabled: vi.fn(), onCopy: vi.fn() };
    const menu = buildMcpServerMenu({ handlers, ...input });
    return { menu, items: menu.submenu as Item[], handlers };
}

function find(items: Item[], label: string): Item | undefined {
    return items.find(i => i.label === label);
}

describe('MCP Server menu', () => {
    it('builds the endpoint URL and Claude Code command', () => {
        expect(mcpEndpointUrl(`${URL_BASE}/`)).toBe(`${URL_BASE}/mcp`);
        expect(claudeCodeAddCommand(URL_BASE)).toBe(`claude mcp add --transport http coc ${URL_BASE}/mcp`);
    });

    it('labels the status', () => {
        expect(mcpServerStatusLabel(undefined, undefined)).toBe('Status: Unknown');
        expect(mcpServerStatusLabel(URL_BASE, false)).toBe('Status: Off');
        expect(mcpServerStatusLabel(URL_BASE, true)).toBe(`Status: On at ${URL_BASE}/mcp`);
    });

    it('while off: unchecked Enable turns it on, no copy rows', () => {
        const { menu, items, handlers } = rows({ serverUrl: URL_BASE, enabled: false });
        expect(menu.label).toBe(MCP_SERVER_MENU_LABEL);
        expect(items[0]).toMatchObject({ label: 'Status: Off', enabled: false });
        const enable = find(items, MCP_SERVER_ENABLE_LABEL)!;
        expect(enable).toMatchObject({ type: 'checkbox', checked: false, enabled: true });
        (enable.click as () => void)();
        expect(handlers.onSetEnabled).toHaveBeenCalledWith(true);
        expect(find(items, MCP_SERVER_COPY_URL_LABEL)).toBeUndefined();
    });

    it('while on: checked Enable turns it off, copy rows copy URL and command', () => {
        const { items, handlers } = rows({ serverUrl: URL_BASE, enabled: true });
        const enable = find(items, MCP_SERVER_ENABLE_LABEL)!;
        expect(enable.checked).toBe(true);
        (enable.click as () => void)();
        expect(handlers.onSetEnabled).toHaveBeenCalledWith(false);
        (find(items, MCP_SERVER_COPY_URL_LABEL)!.click as () => void)();
        (find(items, MCP_SERVER_COPY_CLAUDE_COMMAND_LABEL)!.click as () => void)();
        expect(handlers.onCopy.mock.calls).toEqual([[`${URL_BASE}/mcp`], [claudeCodeAddCommand(URL_BASE)]]);
    });

    it('disables Enable while the state is unknown', () => {
        const { items } = rows({ serverUrl: URL_BASE, enabled: undefined });
        expect(find(items, MCP_SERVER_ENABLE_LABEL)).toMatchObject({ enabled: false, checked: false });
    });

    it.each(['darwin', 'win32', 'linux'] as const)('appears in the %s application menu before Debug', platform => {
        const handlers = { onSetEnabled: vi.fn(), onCopy: vi.fn() };
        const template = buildAppMenuTemplate(platform, 'CoC', {
            onCheckForUpdates: vi.fn(),
            mcpServer: { serverUrl: URL_BASE, enabled: false, handlers },
            debug: { onOpenLogsViewer: vi.fn(), onRevealLogFiles: vi.fn(), onToggleDevTools: vi.fn() },
        });
        const labels = template.map(i => i.label);
        expect(labels.indexOf(MCP_SERVER_MENU_LABEL)).toBeGreaterThan(-1);
        expect(labels.indexOf(MCP_SERVER_MENU_LABEL)).toBe(labels.indexOf('Debug') - 1);
    });

    it('is absent when no input is given', () => {
        const template = buildAppMenuTemplate('win32', 'CoC', { onCheckForUpdates: vi.fn() });
        expect(template.map(i => i.label)).not.toContain(MCP_SERVER_MENU_LABEL);
    });
});

describe('MCP Server admin calls', () => {
    const reply = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body });

    it('reads features.mcpServer through SettingService.GetSettings at SERVER scope', async () => {
        const fetchImpl = vi.fn(async () => reply({ values: { 'features.mcpServer': true } }));
        await expect(readMcpServerEnabled(`${URL_BASE}/`, fetchImpl)).resolves.toBe(true);
        expect(fetchImpl).toHaveBeenCalledWith(`${URL_BASE}/rpc/coc.v1.SettingService/GetSettings`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ scope: { kind: 'SETTING_SCOPE_KIND_SERVER' }, keys: ['features.mcpServer'] }),
        });
    });

    it('treats a missing value as off', async () => {
        await expect(readMcpServerEnabled(URL_BASE, vi.fn(async () => reply({ values: {} })))).resolves.toBe(false);
    });

    it('writes the setting key through UpdateSettings and returns the saved value', async () => {
        const fetchImpl = vi.fn(async () => reply({ values: { features: { mcpServer: true } } }));
        await expect(writeMcpServerEnabled(URL_BASE, true, fetchImpl)).resolves.toBe(true);
        expect(fetchImpl).toHaveBeenCalledWith(`${URL_BASE}/rpc/coc.v1.SettingService/UpdateSettings`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ scope: { kind: 'SETTING_SCOPE_KIND_SERVER' }, values: { 'features.mcpServer': true } }),
        });
    });

    it('throws on HTTP failure', async () => {
        await expect(writeMcpServerEnabled(URL_BASE, true, vi.fn(async () => reply({}, 400)))).rejects.toThrow('HTTP 400');
        await expect(readMcpServerEnabled(URL_BASE, vi.fn(async () => reply({}, 500)))).rejects.toThrow('HTTP 500');
    });
});
