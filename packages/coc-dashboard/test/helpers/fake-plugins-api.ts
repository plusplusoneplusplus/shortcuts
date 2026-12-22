/**
 * A fake `pluginsApi(client)` for component tests: every method is a vi.fn
 * over a mutable PluginsState, so tests assert the calls the UI makes and the
 * UI re-reads the changed state.
 */

import { vi } from 'vitest';
import type { InstalledPluginView, PluginsApi, PluginsState } from '../../src/react/admin/plugins/pluginsApi';

export const pluginComponents = (over: Partial<InstalledPluginView['components']> = {}): InstalledPluginView['components'] =>
    ({ skills: [], agents: [], commands: [], mcpServers: [], hooks: false, lspServers: false, bin: false, ...over });

export const fakePlugin = (id: string, name: string, providers: string[] = ['claude', 'copilot'], over: Partial<InstalledPluginView> = {}): InstalledPluginView =>
    ({ id, name, marketplace: id.split('@')[1] ?? 'tools', providers, components: pluginComponents(), ...over });

export function fakePluginsApi(initial: PluginsState) {
    const holder = { state: initial };
    const api = {
        list: vi.fn(async () => structuredClone(holder.state)),
        catalog: vi.fn(async () => ({ plugins: [] as Awaited<ReturnType<PluginsApi['catalog']>>['plugins'] })),
        details: vi.fn(async (id: string) => ({ id, name: id.split('@')[0], marketplace: id.split('@')[1], installed: false, supported: true, components: pluginComponents() })),
        addMarketplace: vi.fn(),
        setMarketplaceAutoUpdate: vi.fn(async () => {}),
        refreshMarketplace: vi.fn(),
        removeMarketplace: vi.fn(async () => {}),
        install: vi.fn(),
        checkUpdates: vi.fn(async () => ({ results: holder.state.plugins.filter(p => p.update) })),
        update: vi.fn(),
        setAutoUpdate: vi.fn(async () => {}),
        setEnabled: vi.fn(async (id: string, scope: 'global' | 'project' | 'chat', enabled: boolean | null, key?: string) => {
            const e = holder.state.enablement;
            const map = scope === 'global' ? e.global : ((scope === 'project' ? e.projects : e.chats)[key!] ??= {});
            if (enabled === null) {delete map[id];} else {map[id] = enabled;}
        }),
        remove: vi.fn(async (id: string) => { holder.state.plugins = holder.state.plugins.filter(p => p.id !== id); }),
    } satisfies Record<keyof PluginsApi, unknown>;
    return { api: api as unknown as PluginsApi & typeof api, holder };
}
