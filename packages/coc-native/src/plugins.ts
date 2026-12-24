/**
 * CoC's plugin store logic, now in Rust (`rust/core/src/plugins`): reading
 * plugin folders and marketplace catalogs (Claude Code, GitHub Copilot CLI,
 * Codex and Agent Plugins 1.0 layouts), extracting GitHub tarballs, parsing
 * marketplace and plugin specs, and `PluginService`, the store of marketplaces
 * and installed plugins with its GitHub downloads. The caller supplies the
 * token to read each repo with.
 *
 * Structured values cross as JSON text, so record
 * key order is what the Rust side builds. There is no TypeScript fallback.
 */

import * as os from 'os';
import * as path from 'path';
import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import type { NativeAddonStatus } from './types';

const FUNCTIONS = [
    'pluginsIsValidName', 'pluginsNormalizeRepoPath', 'pluginsParseGithubRepo', 'pluginsParseSource', 'pluginsReadMarketplace',
    'pluginsReadManifest', 'pluginsSkillDirectories', 'pluginsExtractTarball', 'pluginsParseGithubSpec', 'pluginsSourceUrl',
    'pluginsDataKey', 'pluginsDataDir', 'pluginsReadState', 'pluginsIsEnabled', 'NativePluginStore',
] as const;

export type NativePluginsAddon = Pick<typeof Bindings, typeof FUNCTIONS[number]>;

function isPluginsAddon(addon: unknown): addon is NativePluginsAddon {
    const candidate = addon as NativePluginsAddon | null;
    return !!candidate && FUNCTIONS.every(name => typeof candidate[name] === 'function');
}

export function loadNativePlugins(): NativePluginsAddon {
    const addon = loadNativeAddon();
    if (isPluginsAddon(addon)) return addon;
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} does not export the plugins capability.\n` +
        'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

export function nativePluginsStatus(): NativeAddonStatus {
    const status = nativeAddonStatus();
    if (!status.loaded || isPluginsAddon(loadNativeAddon())) return status;
    return { loaded: false, binaryPath: status.binaryPath, reason: 'Missing plugins capability' };
}

// ============================================================================
// Types
// ============================================================================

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

export interface GitHubRepoRef { host: string; owner: string; repo: string }

export type MarketplaceSource =
    | { kind: 'github'; host: string; owner: string; repo: string; ref?: string }
    | { kind: 'local'; path: string };

export interface MarketplaceRecord {
    name: string;
    source: MarketplaceSource;
    description?: string;
    /** Commit the catalog was read from (GitHub sources). */
    sha?: string;
    /** Login of the account that fetched it, for display. */
    fetchedWith?: string;
    fetchedAt: string;
    /** Overrides the global auto-update setting when set. */
    autoUpdate?: boolean;
    catalog: MarketplaceEntry[];
}

export type InstalledSource =
    | { kind: 'github'; host: string; owner: string; repo: string; path?: string; ref?: string; sha: string }
    /** A folder inside its GitHub marketplace repo, at the marketplace's commit. */
    | { kind: 'marketplace'; path: string; sha: string }
    /** Loaded in place from a local folder; never copied or deleted by CoC. */
    | { kind: 'local'; path: string };

export interface PendingUpdate {
    sha?: string;
    version?: string;
    /** The new version adds hooks, MCP servers, LSP servers or bin/ files: install it by hand. */
    needsConfirm?: boolean;
}

export interface InstalledPlugin {
    /** `plugin@marketplace`. */
    id: string;
    name: string;
    marketplace: string;
    source: InstalledSource;
    version?: string;
    dir: string;
    installedAt: string;
    updatedAt: string;
    manifest: PluginManifestSummary;
    update?: PendingUpdate;
}

export type EnablementScope = 'global' | 'project' | 'chat';

export interface PluginEnablement {
    global: Record<string, boolean>;
    projects: Record<string, Record<string, boolean>>;
    chats: Record<string, Record<string, boolean>>;
}

export interface PluginsState {
    version: 1;
    marketplaces: MarketplaceRecord[];
    plugins: InstalledPlugin[];
    enablement: PluginEnablement;
    settings: { autoUpdate: boolean };
}

export interface UpdateCheckResult {
    id: string;
    from: { sha?: string; version?: string };
    to: PendingUpdate;
    applied: boolean;
}

/** A catalog entry with where it comes from and whether it is installed. */
export type CatalogListing = MarketplaceEntry & { marketplace: string; id: string; installed: boolean; supported: boolean };

export interface TarExtractOptions {
    /** Only entries under this repo-relative folder are written, re-rooted at `destDir`. */
    subdir?: string;
}

export interface TarExtractResult {
    files: number;
    /** Entries skipped because they would escape `destDir` or are unsupported types. */
    skipped: string[];
}

/** A bad source, spec, manifest or request: the caller's input, not a server fault. */
export class PluginInputError extends Error {
    constructor(message: string) { super(message); this.name = 'PluginInputError'; }
}

export class PluginNotFoundError extends Error {
    constructor(what: string) { super(`${what} not found`); this.name = 'PluginNotFoundError'; }
}

/** GitHub did not let a plugin's or marketplace's repo be read. */
export class PluginSourceAccessError extends Error {
    constructor(message: string, readonly repo: string, readonly status: number) { super(message); this.name = 'PluginSourceAccessError'; }
}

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

/** Plugins installed straight from a repo or folder. */
export const DIRECT_MARKETPLACE = 'direct';
/** Built-in Global skill plugin; it has no install record or plugin directory. */
export const GLOBAL_SKILLS_PLUGIN_ID = 'global@coc';

// ============================================================================
// Calls
// ============================================================================

type Failure = { kind: 'input' | 'not-found' | 'access' | 'host' | 'other'; message: string; repo?: string; status?: number; id?: number };
type Envelope<T> = { ok: T } | { error: Failure };

/** `thrown` holds the errors the caller's own functions threw, by the id Rust answers with. */
function unwrap<T>(text: string, thrown: unknown[] = []): T {
    const result = JSON.parse(text) as Envelope<T>;
    if ('ok' in result) return result.ok;
    const { kind, message } = result.error;
    if (kind === 'host') throw thrown[result.error.id!];
    if (kind === 'input') throw new PluginInputError(message);
    if (kind === 'access') throw new PluginSourceAccessError(message, result.error.repo!, result.error.status!);
    if (kind === 'not-found') {
        const error = new PluginNotFoundError('');
        error.message = message;
        throw error;
    }
    throw new Error(message);
}

const json = (value: unknown): string => (value === undefined ? 'null' : JSON.stringify(value));

/** Plugin and marketplace names: what all three providers accept. */
export function isValidPluginName(name: unknown): name is string {
    return typeof name === 'string' && loadNativePlugins().pluginsIsValidName(name);
}

/** Normalize a repo-relative path to forward slashes with no leading `./` or trailing `/`. */
export function normalizeRepoPath(p: string | undefined): string {
    return loadNativePlugins().pluginsNormalizeRepoPath(p ?? '');
}

/** `owner/repo`, `https://github.com/owner/repo(.git)` -> parts; anything else -> null. */
export function parseGitHubRepo(value: string): { owner: string; repo: string } | null {
    const text = loadNativePlugins().pluginsParseGithubRepo(value);
    return text == null ? null : JSON.parse(text);
}

/** Normalize a marketplace entry's `source` (string path or object). */
export function parsePluginSource(source: unknown, pluginRoot = ''): PluginSourceSpec {
    return JSON.parse(loadNativePlugins().pluginsParseSource(json(source), pluginRoot));
}

/** Find and parse the marketplace file under an extracted marketplace root. */
export async function readMarketplace(root: string): Promise<MarketplaceCatalog> {
    return unwrap(await loadNativePlugins().pluginsReadMarketplace(root));
}

/**
 * Detect a plugin folder's format and list its components. Throws when the
 * folder holds no manifest and no component at all (not a plugin). `fallbackName`
 * is used when the manifest has no name or one that is no folder name.
 */
export async function readPluginManifest(dir: string, fallbackName?: string): Promise<PluginManifestSummary> {
    return unwrap(await loadNativePlugins().pluginsReadManifest(dir, fallbackName));
}

/**
 * Skill folders of plugins that have skills: `<dir>/skills` when it exists,
 * else the plugin folder itself when it holds a `SKILL.md`.
 */
export async function pluginSkillDirectories(plugins: ReadonlyArray<{ dir: string; hasSkills: boolean }>): Promise<string[]> {
    return loadNativePlugins().pluginsSkillDirectories(JSON.stringify(plugins.map(p => ({ dir: p.dir, hasSkills: p.hasSkills }))));
}

/**
 * Extract a GitHub tarball into `destDir` (created if needed). The first path
 * segment of every entry (GitHub's `<owner>-<repo>-<sha>/` folder) is dropped.
 */
export async function extractGitHubTarball(gz: Buffer, destDir: string, options: TarExtractOptions = {}): Promise<TarExtractResult> {
    return unwrap(await loadNativePlugins().pluginsExtractTarball(gz, destDir, options.subdir, process.cwd()));
}

/**
 * Parse a GitHub marketplace or plugin spec: `owner/repo`, `owner/repo#ref`,
 * `owner/repo:path`, `https://<host>/owner/repo(.git)(#ref)`,
 * `https://<host>/owner/repo/tree/<ref>(/path)`.
 */
export function parseGitHubSpec(spec: string): (GitHubRepoRef & { ref?: string; path?: string }) | null {
    const text = loadNativePlugins().pluginsParseGithubSpec(spec);
    return text == null ? null : JSON.parse(text);
}

/** The GitHub page of a plugin's source folder, or undefined for a local one. */
export function pluginSourceUrl(source: InstalledSource | PluginSourceSpec, marketplace?: MarketplaceRecord): string | undefined {
    return loadNativePlugins().pluginsSourceUrl(json(source), marketplace ? JSON.stringify(marketplace) : undefined) ?? undefined;
}

/** Folder-name-safe form of a plugin id, for data dirs. */
export function pluginDataKey(id: string): string {
    return loadNativePlugins().pluginsDataKey(id);
}

/** `<root>/data/<key>`: a plugin's persistent data folder, kept across updates. */
export function pluginDataDir(root: string, id: string): string {
    return loadNativePlugins().pluginsDataDir(root, id);
}

/** `<root>/state.json`, normalized; the empty state when missing or unreadable. */
export async function readPluginsState(root: string): Promise<PluginsState> {
    return JSON.parse(await loadNativePlugins().pluginsReadState(root));
}

/** Whether a plugin is on for a chat: chat beats project beats global; default on. */
export function isPluginEnabled(enablement: PluginEnablement, id: string, context: { projectId?: string; chatId?: string } = {}): boolean {
    return loadNativePlugins().pluginsIsEnabled(JSON.stringify(enablement), id, context.projectId, context.chatId);
}

// ============================================================================
// The store
// ============================================================================

/** Token for a repo remote, or none for anonymous access. Throws when the chosen account is not signed in. */
export type RepoTokenResolver = (remoteUrl: string) => Promise<{ token?: string; login?: string }>;

/** Answers GitHub requests instead of the network (tests). */
export type PluginFetch = (url: string, init: { headers: Record<string, string> }) => Promise<{ status: number; body: Buffer }>;

export interface PluginServiceDeps {
    tokenFor: RepoTokenResolver;
    fetch?: PluginFetch;
    now?: () => Date;
}

/** A GitHub repo folder at a commit. */
export interface PluginDownloadSource extends GitHubRepoRef { sha: string; path?: string }

export interface EnablementContext { projectId?: string; chatId?: string }

/**
 * CoC's own plugin store: marketplaces, installed plugins and where they are
 * enabled. Plugins are downloaded from GitHub with the token `tokenFor` picks
 * (so private repos work), pinned to a commit, and kept under
 * `<dataDir>/plugins/`. Nothing is written into ~/.claude, ~/.copilot or
 * ~/.codex: chats get the enabled plugin folders handed to their SDK.
 * Changes run one at a time, downloads included, also across processes
 * (`plugins/state.lock`).
 */
export class PluginService {
    private readonly root: string;
    private readonly store: Bindings.NativePluginStore;

    constructor(dataDir: string, private readonly deps: PluginServiceDeps) {
        this.root = path.join(dataDir, 'plugins');
        this.store = new (loadNativePlugins().NativePluginStore)(this.root);
    }

    private async run<T = void>(op: string, args: Record<string, unknown> = {}): Promise<T> {
        const { tokenFor, fetch, now } = this.deps;
        const thrown: unknown[] = [];
        const keep = (error: unknown) => ({ error: thrown.push(error) - 1, message: error instanceof Error ? error.message : String(error) });
        const text = await this.store.run(
            op, JSON.stringify(args), process.cwd(), os.homedir(), (now?.() ?? new Date()).getTime(),
            async url => {
                try { return JSON.stringify(await tokenFor(url)); } catch (error) { return JSON.stringify(keep(error)); }
            },
            fetch && (async request => {
                const { url, headers } = JSON.parse(request);
                try { return await fetch(url, { headers }); } catch (error) { return { status: 0, body: Buffer.alloc(0), ...keep(error) }; }
            }),
        );
        return unwrap<T>(text, thrown);
    }

    async read(): Promise<PluginsState> { return readPluginsState(this.root); }
    async listMarketplaces(): Promise<MarketplaceRecord[]> { return (await this.read()).marketplaces; }
    async list(): Promise<InstalledPlugin[]> { return (await this.read()).plugins; }
    async settings(): Promise<PluginsState['settings']> { return (await this.read()).settings; }
    async enablement(): Promise<PluginEnablement> { return (await this.read()).enablement; }

    /** Add a marketplace from `owner/repo(#ref)`, a GitHub URL, or a local folder. */
    addMarketplace(spec: string): Promise<MarketplaceRecord> { return this.run('addMarketplace', { spec }); }
    refreshMarketplace(name: string): Promise<MarketplaceRecord> { return this.run('refreshMarketplace', { name }); }
    /** `force` removes its installed plugins too. */
    removeMarketplace(name: string, options: { force?: boolean } = {}): Promise<void> { return this.run('removeMarketplace', { name, force: options.force }); }
    /** `null` follows the global setting. */
    setMarketplaceAutoUpdate(name: string, autoUpdate: boolean | null): Promise<void> { return this.run('setMarketplaceAutoUpdate', { name, autoUpdate }); }

    /** Catalog entries of one or every marketplace, with the installed id when installed. */
    browse(marketplace?: string): Promise<CatalogListing[]> { return this.run('browse', { marketplace }); }
    /** What a catalog plugin would add, read from its source without installing it. */
    preview(id: string): Promise<PluginManifestSummary> { return this.run('preview', { id }); }

    /**
     * Install `plugin@marketplace`, a GitHub repo (`owner/repo`, `owner/repo:path`,
     * with optional `#ref`), or a local folder. New installs are on for every chat.
     */
    install(spec: string): Promise<InstalledPlugin> { return this.run('install', { spec }); }
    /**
     * Look for newer versions of every installed plugin (refreshing their
     * marketplaces first). With `apply`, or where auto-update is on, install
     * them, except ones that add hooks, MCP, LSP or bin/ (left for a manual update).
     */
    checkUpdates(options: { apply?: boolean; ids?: string[] } = {}): Promise<UpdateCheckResult[]> { return this.run('checkUpdates', { ...options }); }
    /** Install the newest version of one plugin now (the manual Update button). */
    update(id: string): Promise<UpdateCheckResult | null> { return this.run('update', { id }); }
    remove(id: string, options: { deleteData?: boolean } = {}): Promise<void> { return this.run('remove', { id, deleteData: options.deleteData }); }
    /** Extract a repo folder into `dir`, outside the store. */
    download(source: PluginDownloadSource, dir: string): Promise<void> { return this.run('download', { source, dir }); }
    /** Persistent data folder for a plugin (kept across updates). */
    dataDirFor(id: string): string { return pluginDataDir(this.root, id); }

    setAutoUpdate(autoUpdate: boolean): Promise<void> { return this.run('setAutoUpdate', { autoUpdate }); }
    /** Turn a plugin on or off at a scope; `null` removes the override (inherit). */
    setEnabled(id: string, scope: EnablementScope, enabled: boolean | null, key?: string, allowUninstalled = false): Promise<void> {
        return this.run('setEnabled', { id, scope, enabled, key, allowUninstalled });
    }

    /** Whether a plugin is on for a chat: chat beats project beats global; default on. */
    static isEnabled(state: Pick<PluginsState, 'enablement'>, id: string, context: EnablementContext = {}): boolean {
        return isPluginEnabled(state.enablement, id, context);
    }

    /** Plugins a chat should load for a provider. */
    async enabledFor(provider: PluginProvider, context: EnablementContext = {}): Promise<InstalledPlugin[]> {
        const state = await this.read();
        return state.plugins.filter(p => p.manifest.providers.includes(provider) && PluginService.isEnabled(state, p.id, context));
    }
}
