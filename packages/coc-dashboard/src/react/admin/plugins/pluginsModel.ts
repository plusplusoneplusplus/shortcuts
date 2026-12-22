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
    return m.source;
}

/** Well-known public marketplaces offered as one-click adds. */
export const SUGGESTED_MARKETPLACES: ReadonlyArray<{ source: string; label: string; description: string }> = [
    { source: 'anthropics/claude-plugins-official', label: 'Claude Code plugins', description: "Anthropic's official Claude Code marketplace." },
    { source: 'github/copilot-plugins', label: 'Copilot plugins', description: "GitHub's official Copilot plugin marketplace." },
    { source: 'github/awesome-copilot', label: 'Awesome Copilot', description: 'Community Copilot plugins curated by GitHub.' },
];

function repoKey(source: string): string {
    return source.trim().toLowerCase().replace(/^https?:\/\/github\.com\//, '').replace(/(\.git)?([#@].*)?\/?$/, '');
}

/** Suggested marketplaces that are not added yet. */
export function suggestedMarketplaces(added: Pick<MarketplaceView, 'source'>[]): typeof SUGGESTED_MARKETPLACES {
    const have = new Set(added.map(m => repoKey(m.source)));
    return SUGGESTED_MARKETPLACES.filter(s => !have.has(repoKey(s.source)));
}

/** "v1.2.0" for a version number, a short commit as is. */
function versionText(version: string): string {
    return /^\d+(\.\d+)+/.test(version) ? `v${version}` : version;
}

export function versionLabel(p: Pick<InstalledPluginView, 'version'>): string {
    return p.version ? versionText(p.version) : 'local';
}

export function updateLabel(p: InstalledPluginView): string | null {
    if (!p.update) return null;
    const to = p.update.version && p.update.version !== 'new' ? versionText(p.update.version) : 'new version';
    return `Update to ${to}`;
}

/** The name to show for a plugin. */
export function pluginTitle(p: { name: string; displayName?: string }): string {
    return p.displayName || p.name;
}

export interface CatalogFilter { query?: string; marketplace?: string; category?: string }

/** Lowercase without spaces, dashes and underscores, so "work iq" finds "work-iq". */
const squash = (text: string | undefined) => (text ?? '').toLowerCase().replace(/[\s_-]+/g, '');

/** Entries that match every filter; ones whose name matches the query come first. */
export function filterCatalog<T extends Pick<CatalogEntryView, 'name' | 'displayName' | 'description' | 'category' | 'marketplace' | 'author'>>(entries: T[], { query = '', marketplace, category }: CatalogFilter): T[] {
    const q = squash(query);
    const kept = entries.filter(e => (!marketplace || e.marketplace === marketplace) && (!category || e.category?.toLowerCase() === category));
    if (!q) return kept;
    const inName = (e: T) => squash(e.name).includes(q) || squash(e.displayName).includes(q);
    const named = kept.filter(inName);
    const others = kept.filter(e => !inName(e) && [e.description, e.category, e.marketplace, e.author].some(v => squash(v).includes(q)));
    return [...named, ...others];
}

/** Categories in use, lowercased, the biggest first. */
export function catalogCategories(entries: Pick<CatalogEntryView, 'category'>[]): string[] {
    const counts = new Map<string, number>();
    for (const { category } of entries) {
        if (category) counts.set(category.toLowerCase(), (counts.get(category.toLowerCase()) ?? 0) + 1);
    }
    return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([name]) => name);
}

/** What a plugin adds, as titled lists for the details dialog. */
export function componentGroups(c: PluginComponentsView): Array<{ title: string; names: string[] }> {
    const runs = [...(c.hooks ? ['Hooks'] : []), ...(c.lspServers ? ['Language servers'] : []), ...(c.bin ? ['Programs'] : [])];
    return [
        { title: 'Skills', names: c.skills }, { title: 'Agents', names: c.agents }, { title: 'Commands', names: c.commands },
        { title: 'MCP servers', names: c.mcpServers }, { title: 'Also runs', names: runs },
    ].filter(g => g.names.length > 0);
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

/** True for a well-formed plugins state; anything else hides the plugin UI. */
export function isPluginsState(value: unknown): value is PluginsState {
    const v = value as PluginsState | null | undefined;
    return !!v && Array.isArray(v.plugins) && !!v.enablement && typeof v.enablement === 'object';
}
