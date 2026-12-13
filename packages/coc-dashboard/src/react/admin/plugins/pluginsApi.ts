/**
 * Plugins API client (`/api/plugins`). Shapes mirror `coc/src/server/plugins`.
 * Every route answers 404 while the `plugins.enabled` flag is off.
 */

import type { CocClient } from '@plusplusoneplusplus/coc-client';

export interface PluginComponentsView {
    skills: string[];
    agents: string[];
    commands: string[];
    mcpServers: string[];
    hooks: boolean;
    lspServers: boolean;
    bin: boolean;
}

export interface InstalledPluginView {
    id: string;
    name: string;
    marketplace: string;
    version?: string;
    installedAt: string;
    updatedAt: string;
    source: { kind: 'github' | 'marketplace' | 'local'; owner?: string; repo?: string; path?: string; sha?: string };
    manifest: { name: string; version?: string; description?: string; format: string; components: PluginComponentsView; providers: Array<'claude' | 'copilot'> };
    update?: { sha?: string; version?: string; needsConfirm?: boolean };
}

export interface MarketplaceView {
    name: string;
    description?: string;
    source: { kind: 'github'; host: string; owner: string; repo: string; ref?: string } | { kind: 'local'; path: string };
    sha?: string;
    fetchedWith?: string;
    fetchedAt: string;
    autoUpdate?: boolean;
    /** Number of plugins in its catalog. */
    plugins: number;
}

export interface CatalogEntryView {
    id: string;
    name: string;
    marketplace: string;
    description?: string;
    version?: string;
    category?: string;
    installed: boolean;
    supported: boolean;
}

export interface PluginsState {
    plugins: InstalledPluginView[];
    marketplaces: MarketplaceView[];
    enablement: { global: Record<string, boolean>; projects: Record<string, Record<string, boolean>>; chats: Record<string, Record<string, boolean>> };
    settings: { autoUpdate: boolean };
}

export interface UpdateResultView {
    id: string;
    from: { sha?: string; version?: string };
    to: { sha?: string; version?: string; needsConfirm?: boolean };
    applied: boolean;
}

const enc = encodeURIComponent;

export function pluginsApi(client: CocClient) {
    return {
        list: () => client.request<PluginsState>('/plugins'),
        catalog: () => client.request<{ plugins: CatalogEntryView[] }>('/plugins/catalog'),
        addMarketplace: (source: string) => client.request<MarketplaceView>('/plugins/marketplaces', { method: 'POST', body: { source } }),
        refreshMarketplace: (name: string) => client.request<MarketplaceView>(`/plugins/marketplaces/${enc(name)}/refresh`, { method: 'POST', body: {} }),
        removeMarketplace: (name: string, force = false) =>
            client.request<{ ok: true }>(`/plugins/marketplaces/${enc(name)}${force ? '?force=1' : ''}`, { method: 'DELETE' }),
        install: (spec: string) => client.request<InstalledPluginView>('/plugins/install', { method: 'POST', body: { spec } }),
        checkUpdates: () => client.request<{ results: UpdateResultView[] }>('/plugins/check-updates', { method: 'POST', body: {} }),
        update: (id: string) => client.request<{ result: UpdateResultView }>(`/plugins/${enc(id)}/update`, { method: 'POST', body: {} }),
        setAutoUpdate: (autoUpdate: boolean) => client.request<{ autoUpdate: boolean }>('/plugins/settings', { method: 'PUT', body: { autoUpdate } }),
        setEnabled: (id: string, scope: 'global' | 'project' | 'chat', enabled: boolean | null, key?: string) =>
            client.request<{ ok: true }>(`/plugins/${enc(id)}/enabled`, { method: 'PUT', body: { scope, enabled, ...(key ? { key } : {}) } }),
        remove: (id: string) => client.request<{ ok: true }>(`/plugins/${enc(id)}`, { method: 'DELETE' }),
    };
}

export type PluginsApi = ReturnType<typeof pluginsApi>;
