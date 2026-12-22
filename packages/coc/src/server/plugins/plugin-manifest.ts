/**
 * Reading plugin folders and marketplace catalogs in the formats Claude Code,
 * GitHub Copilot CLI and the portable Agent Plugins 1.0 spec use. CoC only
 * reads them to list what a plugin contains and where to fetch it; each
 * provider still loads the plugin folder with its own loader.
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import { normalizeRepoPath } from './tar-extract';

export type PluginFormat = 'agent-plugins' | 'claude' | 'copilot' | 'codex' | 'none';
export type PluginProvider = 'claude' | 'copilot';

export interface PluginComponents {
    skills: string[];
    agents: string[];
    commands: string[];
    mcpServers: string[];
    hooks: boolean;
    lspServers: boolean;
    /** Has a top-level `bin/` folder put on the agent's PATH. */
    bin: boolean;
}

export interface PluginManifestSummary {
    name: string;
    version?: string;
    description?: string;
    displayName?: string;
    author?: string;
    homepage?: string;
    format: PluginFormat;
    components: PluginComponents;
    /** Providers that can load this folder. */
    providers: PluginProvider[];
}

/** Where a marketplace entry's plugin lives, normalized. */
export type PluginSourceSpec =
    | { kind: 'path'; path: string }
    | { kind: 'github'; owner: string; repo: string; ref?: string; sha?: string; path?: string }
    | { kind: 'unsupported'; type: string };

export interface MarketplaceEntry {
    name: string;
    description?: string;
    version?: string;
    category?: string;
    displayName?: string;
    author?: string;
    /** An https page about the plugin. */
    homepage?: string;
    source: PluginSourceSpec;
}

export interface MarketplaceCatalog {
    name: string;
    description?: string;
    plugins: MarketplaceEntry[];
}

/** A bad source, spec, manifest or request: the caller's input, not a server fault. */
export class PluginInputError extends Error {
    constructor(message: string) { super(message); this.name = 'PluginInputError'; }
}

const AGENT_PLUGINS_SCHEMA = /^https:\/\/agent-plugins\.org\/schemas\/\d+\.\d+\.\d+\/plugin\.schema\.json$/;

/** Marketplace file locations, in the order Copilot CLI checks them, then Codex's. */
export const MARKETPLACE_FILES = [
    'marketplace.json',
    '.plugin/marketplace.json',
    '.github/plugin/marketplace.json',
    '.claude-plugin/marketplace.json',
    '.agents/plugins/marketplace.json',
] as const;

/** JSON files `readPluginManifest` reads. Everything it looks at is at most three levels deep. */
export const PLUGIN_JSON_FILES = [
    'plugin.json', '.claude-plugin/plugin.json', '.plugin/plugin.json', '.github/plugin/plugin.json', '.codex-plugin/plugin.json',
    '.mcp.json', 'mcp.json', '.github/mcp.json',
] as const;
export const PLUGIN_MAX_DEPTH = 3;

/** Plugin and marketplace names: what all three providers accept. */
export function isValidPluginName(name: unknown): name is string {
    return typeof name === 'string' && /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/i.test(name) && !name.includes('..');
}

async function readJson(file: string): Promise<Record<string, unknown> | undefined> {
    try {
        const value = JSON.parse(await fs.readFile(file, 'utf8'));
        return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
    } catch {
        return undefined;
    }
}

async function exists(p: string): Promise<boolean> {
    return fs.stat(p).then(() => true, () => false);
}

async function listDir(dir: string): Promise<import('fs').Dirent[]> {
    return fs.readdir(dir, { withFileTypes: true }).catch(() => []);
}

function str(value: unknown): string | undefined {
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/** Display-only fields plugin manifests and marketplace entries share. */
function displayFields(raw: Record<string, unknown> | undefined): { displayName?: string; author?: string; homepage?: string } {
    const author = str(raw?.author) ?? str((raw?.author as Record<string, unknown> | undefined)?.name);
    const homepage = [str(raw?.homepage), str(raw?.repository)].find(url => url && /^https:\/\/\S+$/i.test(url));
    const displayName = str(raw?.displayName);
    return { ...(displayName ? { displayName } : {}), ...(author ? { author } : {}), ...(homepage ? { homepage } : {}) };
}

/** `owner/repo`, `https://github.com/owner/repo(.git)` -> parts; anything else -> null. */
export function parseGitHubRepo(value: string): { owner: string; repo: string } | null {
    const v = value.trim().replace(/\.git$/, '');
    const short = v.match(/^([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)$/);
    if (short) return { owner: short[1], repo: short[2] };
    const url = v.match(/^(?:https?:\/\/|git@)github\.com[/:]([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)\/?$/);
    return url ? { owner: url[1], repo: url[2] } : null;
}

/** Normalize a marketplace entry's `source` (string path or object). */
export function parsePluginSource(source: unknown, pluginRoot = ''): PluginSourceSpec {
    if (typeof source === 'string') {
        const gh = /^(?:\.|\/)/.test(source) ? null : parseGitHubRepo(source);
        if (gh) return { kind: 'github', ...gh };
        const p = normalizeRepoPath(pluginRoot && !source.startsWith('./') ? `${pluginRoot}/${source}` : source);
        return source.split(/[\\/]/).includes('..') ? { kind: 'unsupported', type: 'path-outside-marketplace' } : { kind: 'path', path: p };
    }
    if (!source || typeof source !== 'object') return { kind: 'unsupported', type: 'missing' };
    const s = source as Record<string, unknown>;
    const type = str(s.source) ?? 'unknown';
    const ref = str(s.ref);
    const sha = str(s.sha);
    const subPath = str(s.path);
    if (subPath?.split(/[\\/]/).includes('..')) return { kind: 'unsupported', type };
    if (type === 'local') return parsePluginSource(str(s.path) ?? '', pluginRoot);
    let repo: { owner: string; repo: string } | null = null;
    if (type === 'github') repo = str(s.repo) ? parseGitHubRepo(str(s.repo)!) : null;
    else if (type === 'url' || type === 'git-subdir') repo = str(s.url) ? parseGitHubRepo(str(s.url)!) : null;
    if (!repo) return { kind: 'unsupported', type };
    return {
        kind: 'github', ...repo,
        ...(ref ? { ref } : {}), ...(sha ? { sha } : {}),
        ...(subPath && normalizeRepoPath(subPath) ? { path: normalizeRepoPath(subPath) } : {}),
    };
}

/** Find and parse the marketplace file under an extracted marketplace root. */
export async function readMarketplace(root: string): Promise<MarketplaceCatalog> {
    for (const rel of MARKETPLACE_FILES) {
        const json = await readJson(path.join(root, rel));
        if (!json) continue;
        const name = str(json.name);
        if (!isValidPluginName(name)) throw new PluginInputError(`${rel} has no valid "name"`);
        const metadata = (json.metadata && typeof json.metadata === 'object' ? json.metadata : {}) as Record<string, unknown>;
        const pluginRoot = normalizeRepoPath(str(metadata.pluginRoot));
        const entries = Array.isArray(json.plugins) ? json.plugins : [];
        const plugins: MarketplaceEntry[] = [];
        for (const raw of entries) {
            if (!raw || typeof raw !== 'object') continue;
            const e = raw as Record<string, unknown>;
            if (!isValidPluginName(e.name)) continue;
            plugins.push({
                name: e.name,
                ...(str(e.description) ? { description: str(e.description) } : {}),
                ...(str(e.version) ? { version: str(e.version) } : {}),
                ...(str(e.category) ? { category: str(e.category) } : {}),
                ...displayFields(e),
                source: parsePluginSource(e.source, pluginRoot),
            });
        }
        const description = str(json.description) ?? str(metadata.description);
        return { name, ...(description ? { description } : {}), plugins };
    }
    throw new PluginInputError(`No marketplace file found (looked for ${MARKETPLACE_FILES.join(', ')})`);
}

async function mdNames(dir: string, suffix = '.md'): Promise<string[]> {
    return (await listDir(dir)).filter(d => d.isFile() && d.name.endsWith(suffix)).map(d => d.name.slice(0, -suffix.length)).sort();
}

async function skillNames(dir: string): Promise<string[]> {
    const out: string[] = [];
    for (const d of await listDir(dir)) {
        if (d.isDirectory() && await exists(path.join(dir, d.name, 'SKILL.md'))) out.push(d.name);
    }
    return out.sort();
}

async function mcpNames(files: string[], inline: unknown): Promise<string[]> {
    const names = new Set<string>();
    for (const file of files) {
        const servers = (await readJson(file))?.mcpServers;
        if (servers && typeof servers === 'object') Object.keys(servers).forEach(n => names.add(n));
    }
    if (inline && typeof inline === 'object' && !Array.isArray(inline)) Object.keys(inline).forEach(n => names.add(n));
    return [...names].sort();
}

/**
 * Detect a plugin folder's format and list its components. Throws when the
 * folder holds no manifest and no component at all (not a plugin). `fallbackName`
 * is used when the manifest has no name or one that is no folder name, such as
 * "github/advanced-security".
 */
export async function readPluginManifest(dir: string, fallbackName?: string): Promise<PluginManifestSummary> {
    const root = await readJson(path.join(dir, 'plugin.json'));
    const claude = await readJson(path.join(dir, '.claude-plugin', 'plugin.json'));
    const copilot = await readJson(path.join(dir, '.plugin', 'plugin.json')) ?? await readJson(path.join(dir, '.github', 'plugin', 'plugin.json'));
    const codex = await readJson(path.join(dir, '.codex-plugin', 'plugin.json'));

    let format: PluginFormat;
    let manifest: Record<string, unknown> | undefined;
    if (root && typeof root.$schema === 'string' && AGENT_PLUGINS_SCHEMA.test(root.$schema)) { format = 'agent-plugins'; manifest = root; }
    else if (claude) { format = 'claude'; manifest = claude; }
    else if (root || copilot) { format = 'copilot'; manifest = root ?? copilot; }
    else if (codex) { format = 'codex'; manifest = codex; }
    else { format = 'none'; }

    const components: PluginComponents = {
        skills: await skillNames(path.join(dir, 'skills')),
        agents: [...new Set([
            ...await mdNames(path.join(dir, 'agents')),
            ...(await mdNames(path.join(dir, 'com.github.copilot', 'agents'))),
        ])].map(n => n.replace(/\.agent$/, '')).sort(),
        commands: [...new Set([
            ...await mdNames(path.join(dir, 'commands')),
            ...await mdNames(path.join(dir, 'com.github.copilot', 'commands')),
        ])].sort(),
        mcpServers: await mcpNames(
            ['.mcp.json', 'mcp.json', '.github/mcp.json'].map(f => path.join(dir, f)),
            manifest?.mcpServers,
        ),
        hooks: !!manifest?.hooks || await exists(path.join(dir, 'hooks', 'hooks.json')) || await exists(path.join(dir, 'hooks.json'))
            || await exists(path.join(dir, 'com.github.copilot', 'hooks', 'hooks.json')),
        lspServers: !!manifest?.lspServers || await exists(path.join(dir, '.lsp.json')) || await exists(path.join(dir, 'lsp.json')),
        bin: await exists(path.join(dir, 'bin')),
    };
    if (!components.skills.length && await exists(path.join(dir, 'SKILL.md')) && format !== 'agent-plugins') {
        components.skills.push(path.basename(dir));
    }

    const hasAny = components.skills.length || components.agents.length || components.commands.length
        || components.mcpServers.length || components.hooks || components.lspServers;
    if (format === 'none' && !hasAny) throw new PluginInputError('Not a plugin: no plugin.json and no skills, agents, commands, hooks or MCP servers');

    const own = str(manifest?.name);
    const name = own && (isValidPluginName(own) || !fallbackName) ? own : fallbackName ?? path.basename(dir);
    if (!isValidPluginName(name)) throw new PluginInputError(`Invalid plugin name "${name}"`);
    const version = str(manifest?.version);
    const description = str(manifest?.description);
    // Copilot reads `.claude-plugin/` too; neither CLI reads a Codex-only manifest.
    const providers: PluginProvider[] = format === 'codex' ? [] : ['claude', 'copilot'];
    return { name, ...(version ? { version } : {}), ...(description ? { description } : {}), ...displayFields(manifest), format, components, providers };
}
