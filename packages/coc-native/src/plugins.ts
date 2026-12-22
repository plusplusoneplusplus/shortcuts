/**
 * CoC's plugin store logic, now in Rust (`rust/core/src/plugins`): reading
 * plugin folders and marketplace catalogs (Claude Code, GitHub Copilot CLI,
 * Codex and Agent Plugins 1.0 layouts), extracting GitHub tarballs, parsing
 * marketplace and plugin specs, install paths, and `plugins/state.json` with
 * its installed-plugin records, enablement and update decisions.
 *
 * coc's `PluginService` keeps the GitHub downloads, the per-process write
 * queue and the folder moves. Structured values cross as JSON text, so record
 * key order is what the Rust side builds. There is no TypeScript fallback.
 */

import * as os from 'os';
import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import type { NativeAddonStatus } from './types';

const FUNCTIONS = [
    'pluginsIsValidName', 'pluginsNormalizeRepoPath', 'pluginsParseGithubRepo', 'pluginsParseSource', 'pluginsReadMarketplace',
    'pluginsReadManifest', 'pluginsSkillDirectories', 'pluginsExtractTarball', 'pluginsParseGithubSpec', 'pluginsSourceUrl',
    'pluginsDataKey', 'pluginsIsLocalSpec', 'pluginsParseMarketplaceSpec', 'pluginsClassifySpec', 'pluginsEntryDir',
    'pluginsCacheDir', 'pluginsDataDir', 'pluginsAddsRisk', 'pluginsReadState', 'pluginsWriteState', 'pluginsIsEnabled',
    'pluginsSetEnabled', 'pluginsDropEnablement', 'pluginsBrowse', 'pluginsRecord', 'pluginsUpdatePlan', 'pluginsStageOutline',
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

/** What an install spec names. */
export type PluginSpecTarget =
    | { kind: 'catalog'; name: string; marketplace: string }
    | { kind: 'local'; dir: string }
    | { kind: 'github'; spec: GitHubRepoRef & { ref?: string; path?: string } };

/** What to do with a freshly fetched version of an installed plugin. */
export interface PluginUpdatePlan {
    /** A versioned plugin changed version, or an unversioned one changed commit. */
    changed: boolean;
    from: { sha?: string; version?: string };
    to: PendingUpdate;
    /** `to`, plus `needsConfirm` when the update adds hooks, MCP, LSP or `bin/`. */
    pending: PendingUpdate;
    apply: boolean;
}

export interface TarExtractOptions {
    /** Only entries under this repo-relative folder are written, re-rooted at `destDir`. */
    subdir?: string;
}

export interface TarExtractResult {
    files: number;
    /** Entries skipped because they would escape `destDir` or are unsupported types. */
    skipped: string[];
}

/** `mode` is the git file mode; "120000" is a symlink. */
export interface GitHubTreeEntry { path: string; mode: string; type: 'blob' | 'tree' | 'commit' }

/** A bad source, spec, manifest or request: the caller's input, not a server fault. */
export class PluginInputError extends Error {
    constructor(message: string) { super(message); this.name = 'PluginInputError'; }
}

export class PluginNotFoundError extends Error {
    constructor(what: string) { super(`${what} not found`); this.name = 'PluginNotFoundError'; }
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

type Envelope<T> = { ok: T } | { error: { kind: 'input' | 'not-found' | 'other'; message: string } };

function unwrap<T>(text: string): T {
    const result = JSON.parse(text) as Envelope<T>;
    if ('ok' in result) return result.ok;
    const { kind, message } = result.error;
    if (kind === 'input') throw new PluginInputError(message);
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

/** A local folder spec: absolute, `.`-relative, `~`, or `C:\`. */
export function isLocalPluginSpec(spec: string): boolean {
    return loadNativePlugins().pluginsIsLocalSpec(spec);
}

/** The source a marketplace spec names (`owner/repo(#ref)`, a GitHub URL, or a local folder). */
export function parseMarketplaceSpec(spec: string): MarketplaceSource {
    return unwrap(loadNativePlugins().pluginsParseMarketplaceSpec(spec, process.cwd(), os.homedir()));
}

/** What an install spec names: `plugin@marketplace`, a local folder, or a GitHub repo. */
export function classifyPluginSpec(spec: string): PluginSpecTarget {
    return unwrap(loadNativePlugins().pluginsClassifySpec(spec, process.cwd(), os.homedir()));
}

/** Folder of a plugin that lives inside its marketplace (`root` is `<dataDir>/plugins`). */
export function pluginEntryDir(root: string, marketplace: MarketplaceRecord, name: string, rel: string): string {
    return unwrap(loadNativePlugins().pluginsEntryDir(root, JSON.stringify(marketplace), name, rel, process.cwd()));
}

/** `<root>/cache/<marketplace>/<name>[/<version>]`. */
export function pluginCacheDir(root: string, marketplace: string, name: string, version?: string): string {
    return loadNativePlugins().pluginsCacheDir(root, marketplace, name, version);
}

/** `<root>/data/<key>`: a plugin's persistent data folder, kept across updates. */
export function pluginDataDir(root: string, id: string): string {
    return loadNativePlugins().pluginsDataDir(root, id);
}

/** Whether an update adds hooks, LSP servers, `bin/` or a new MCP server. */
export function pluginAddsRisk(before: PluginManifestSummary, after: PluginManifestSummary): boolean {
    return loadNativePlugins().pluginsAddsRisk(JSON.stringify(before), JSON.stringify(after));
}

/** `<root>/state.json`, normalized; the empty state when missing or unreadable. */
export async function readPluginsState(root: string): Promise<PluginsState> {
    return JSON.parse(await loadNativePlugins().pluginsReadState(root));
}

/** Write `<root>/state.json` as `JSON.stringify(state, null, 2)` through a temp file and a rename. */
export async function writePluginsState(root: string, state: PluginsState): Promise<void> {
    unwrap<null>(await loadNativePlugins().pluginsWriteState(root, JSON.stringify(state)));
}

/** Whether a plugin is on for a chat: chat beats project beats global; default on. */
export function isPluginEnabled(enablement: PluginEnablement, id: string, context: { projectId?: string; chatId?: string } = {}): boolean {
    return loadNativePlugins().pluginsIsEnabled(JSON.stringify(enablement), id, context.projectId, context.chatId);
}

/**
 * The enablement with a plugin turned on or off at a scope; `null` removes the
 * override. Throws `PluginNotFoundError` for a plugin that is not installed
 * (unless `allowUninstalled` and a project or chat scope).
 */
export function setPluginEnabled(
    enablement: PluginEnablement, id: string, scope: EnablementScope, enabled: boolean | null,
    key: string | undefined, installed: boolean, allowUninstalled: boolean,
): PluginEnablement {
    return unwrap(loadNativePlugins().pluginsSetEnabled(JSON.stringify(enablement), id, scope, enabled, key, installed, allowUninstalled));
}

/** The enablement without any override for a removed plugin. */
export function dropPluginEnablement(enablement: PluginEnablement, id: string): PluginEnablement {
    return JSON.parse(loadNativePlugins().pluginsDropEnablement(JSON.stringify(enablement), id));
}

/** Catalog entries of one or every marketplace, with the installed id when installed. */
export function browsePluginCatalog(state: PluginsState, marketplace?: string): CatalogListing[] {
    return unwrap(loadNativePlugins().pluginsBrowse(JSON.stringify(state), marketplace));
}

/** A new installed-plugin record; the manifest's version wins over the catalog entry's. */
export function pluginRecord(
    name: string, marketplace: string, source: InstalledSource, dir: string, manifest: PluginManifestSummary,
    entryVersion: string | undefined, now: string,
): InstalledPlugin {
    return unwrap(loadNativePlugins().pluginsRecord(name, marketplace, JSON.stringify(source), dir, JSON.stringify(manifest), entryVersion, now));
}

/** What to do with a freshly fetched version of an installed plugin. */
export function pluginUpdatePlan(plugin: InstalledPlugin, fresh: InstalledPlugin, autoUpdate: boolean, manual: boolean): PluginUpdatePlan {
    return JSON.parse(loadNativePlugins().pluginsUpdatePlan(JSON.stringify(plugin), JSON.stringify(fresh), autoUpdate, manual));
}

/**
 * Lay out under `dest` the folders and empty files of a GitHub tree listing,
 * as far as the manifest reader looks. Answers the `[repoPath, localPath]`
 * JSON files to fetch and write, or null when the outline can't stand in for
 * the files (nothing there, or symlinks to follow).
 */
export async function stagePluginOutline(tree: GitHubTreeEntry[], subdir: string | undefined, dest: string): Promise<Array<[string, string]> | null> {
    return unwrap(await loadNativePlugins().pluginsStageOutline(JSON.stringify(tree), subdir, dest));
}
