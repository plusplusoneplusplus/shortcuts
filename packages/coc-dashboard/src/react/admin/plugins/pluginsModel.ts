/** Pure helpers for the Plugins admin page. */

import type { CatalogEntryView, InstalledPluginView, MarketplaceView, PluginComponentsView, PluginsState } from './pluginsApi';

function plural(n: number, word: string): string {
    return `${n} ${word}${n === 1 ? '' : 's'}`;
}

/** "3 skills · 1 MCP server · hooks" — empty string when the plugin has nothing. */
export function componentSummary(c: PluginComponentsView): string {
    const parts: string[] = [];
    if (c.skills.length) parts.push(plural(c.skills.length, 'skill'));
    if (c.agents.length) parts.push(plural(c.agents.length, 'agent'));
    if (c.commands.length) parts.push(plural(c.commands.length, 'command'));
    if (c.mcpServers.length) parts.push(plural(c.mcpServers.length, 'MCP server'));
    if (c.lspServers) parts.push('LSP servers');
    if (c.hooks) parts.push('hooks');
    if (c.bin) parts.push('programs');
    return parts.join(' · ');
}

/** Whether a plugin runs code on this machine (hooks, MCP, LSP or bin/). */
export function runsCode(c: PluginComponentsView): boolean {
    return c.hooks || c.lspServers || c.bin || c.mcpServers.length > 0;
}

/** Global on/off: no override means on. */
export function isGloballyOn(enablement: { global: Record<string, boolean> }, id: string): boolean {
    return enablement.global[id] ?? true;
}

export function marketplaceSourceLabel(m: MarketplaceView): string {
    if (m.source.kind === 'local') return m.source.path;
    const host = m.source.host === 'github.com' ? '' : `${m.source.host}/`;
    return `${host}${m.source.owner}/${m.source.repo}${m.source.ref ? `#${m.source.ref}` : ''}`;
}

export function versionLabel(p: Pick<InstalledPluginView, 'version' | 'source'>): string {
    if (p.version) return `v${p.version}`;
    return p.source.sha ? p.source.sha.slice(0, 7) : 'local';
}

export function updateLabel(p: InstalledPluginView): string | null {
    if (!p.update) return null;
    const to = p.update.version ? `v${p.update.version}` : p.update.sha ? p.update.sha.slice(0, 7) : 'new version';
    return `Update to ${to}`;
}

/** Case-insensitive match on name, description, category and marketplace. */
export function filterCatalog(entries: CatalogEntryView[], query: string): CatalogEntryView[] {
    const q = query.trim().toLowerCase();
    if (!q) return entries;
    return entries.filter(e => [e.name, e.description, e.category, e.marketplace].some(v => v?.toLowerCase().includes(q)));
}

/** Whether a plugin is on for a chat: chat beats project beats global; default on (mirrors the server). */
export function isOnForChat(
    enablement: { global: Record<string, boolean>; projects: Record<string, Record<string, boolean>>; chats: Record<string, Record<string, boolean>> },
    id: string,
    context: { projectId?: string; chatId?: string },
): boolean {
    const chat = context.chatId ? enablement.chats[context.chatId]?.[id] : undefined;
    if (chat !== undefined) return chat;
    const project = context.projectId ? enablement.projects[context.projectId]?.[id] : undefined;
    if (project !== undefined) return project;
    return enablement.global[id] ?? true;
}

/** True for a well-formed `/api/plugins` body; anything else hides the plugin UI. */
export function isPluginsState(value: unknown): value is PluginsState {
    const v = value as PluginsState | null | undefined;
    return !!v && Array.isArray(v.plugins) && !!v.enablement && typeof v.enablement === 'object';
}
