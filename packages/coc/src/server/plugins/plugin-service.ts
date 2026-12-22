/**
 * CoC's own plugin store: marketplaces, installed plugins and where they are
 * enabled. Plugins are downloaded from GitHub with the account the accounts
 * resolver picks (so private repos work), pinned to a commit, and kept under
 * `<dataDir>/plugins/`. Nothing is written into ~/.claude, ~/.copilot or
 * ~/.codex: chats get the enabled plugin folders handed to their SDK.
 *
 *   plugins/state.json                         marketplaces, installs, enablement, settings
 *   plugins/marketplaces/<name>/               extracted marketplace repo
 *   plugins/cache/<marketplace>/<plugin>/<v>/  installed plugin, <v> = sha12 (or "local")
 *   plugins/data/<id>/                         plugin's persistent data (PLUGIN_DATA)
 */

import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { extractGitHubTarball, normalizeRepoPath } from './tar-extract';
import { GitHubSource, type GitHubRepoRef, type PluginFetch, type RepoTokenResolver } from './github-source';
import {
    PluginInputError, PLUGIN_JSON_FILES, PLUGIN_MAX_DEPTH, isValidPluginName, parseGitHubRepo, readMarketplace, readPluginManifest,
    type MarketplaceEntry, type PluginManifestSummary, type PluginProvider, type PluginSourceSpec,
} from './plugin-manifest';

export const DIRECT_MARKETPLACE = 'direct';
const MAX_PREVIEWS = 200;
/** Built-in Global skill plugin; it has no install record or plugin directory. */
export const GLOBAL_SKILLS_PLUGIN_ID = 'global@coc';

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

interface PluginsState {
    version: 1;
    marketplaces: MarketplaceRecord[];
    plugins: InstalledPlugin[];
    enablement: {
        global: Record<string, boolean>;
        projects: Record<string, Record<string, boolean>>;
        chats: Record<string, Record<string, boolean>>;
    };
    settings: { autoUpdate: boolean };
}

export interface UpdateCheckResult {
    id: string;
    from: { sha?: string; version?: string };
    to: PendingUpdate;
    applied: boolean;
}

export { PluginInputError };

export class PluginNotFoundError extends Error {
    constructor(what: string) { super(`${what} not found`); this.name = 'PluginNotFoundError'; }
}

function emptyState(): PluginsState {
    return { version: 1, marketplaces: [], plugins: [], enablement: { global: {}, projects: {}, chats: {} }, settings: { autoUpdate: false } };
}

function normalizeState(raw: unknown): PluginsState {
    const s = emptyState();
    if (!raw || typeof raw !== 'object') return s;
    const r = raw as Partial<PluginsState>;
    if (Array.isArray(r.marketplaces)) s.marketplaces = r.marketplaces;
    if (Array.isArray(r.plugins)) s.plugins = r.plugins;
    if (r.enablement && typeof r.enablement === 'object') {
        s.enablement.global = r.enablement.global ?? {};
        s.enablement.projects = r.enablement.projects ?? {};
        s.enablement.chats = r.enablement.chats ?? {};
    }
    if (r.settings && typeof r.settings.autoUpdate === 'boolean') s.settings.autoUpdate = r.settings.autoUpdate;
    return s;
}

function expandHome(p: string): string {
    return p === '~' ? os.homedir() : p.startsWith('~/') || p.startsWith('~\\') ? path.join(os.homedir(), p.slice(2)) : p;
}

function isLocalSpec(spec: string): boolean {
    return path.isAbsolute(spec) || spec.startsWith('.') || spec.startsWith('~') || /^[a-zA-Z]:[\\/]/.test(spec);
}

/**
 * Parse a GitHub marketplace or plugin spec: `owner/repo`, `owner/repo#ref`,
 * `owner/repo:path`, `https://<host>/owner/repo(.git)(#ref)`,
 * `https://<host>/owner/repo/tree/<ref>(/path)`.
 */
export function parseGitHubSpec(spec: string): (GitHubRepoRef & { ref?: string; path?: string }) | null {
    let s = spec.trim();
    let ref: string | undefined;
    const hash = s.indexOf('#');
    if (hash >= 0) { ref = s.slice(hash + 1) || undefined; s = s.slice(0, hash); }
    const short = s.match(/^([A-Za-z0-9-]+\/[A-Za-z0-9._-]+?)(?::(.+))?$/);
    if (short && !s.includes('://')) {
        const repo = parseGitHubRepo(short[1]);
        if (!repo) return null;
        const p = normalizeRepoPath(short[2]);
        return { host: 'github.com', ...repo, ...(ref ? { ref } : {}), ...(p ? { path: p } : {}) };
    }
    let url: URL;
    try { url = new URL(s); } catch { return null; }
    if (url.protocol !== 'https:') return null;
    const parts = url.pathname.split('/').filter(Boolean);
    if (parts.length < 2) return null;
    const owner = parts[0];
    const repo = parts[1].replace(/\.git$/, '');
    if (!/^[A-Za-z0-9-]+$/.test(owner) || !/^[A-Za-z0-9._-]+$/.test(repo)) return null;
    let p: string | undefined;
    if (parts[2] === 'tree' && parts[3]) {
        ref = ref ?? parts[3];
        p = normalizeRepoPath(parts.slice(4).join('/')) || undefined;
    }
    return { host: url.hostname.toLowerCase(), owner, repo, ...(ref ? { ref } : {}), ...(p ? { path: p } : {}) };
}

/** The GitHub page of a plugin's source folder, or undefined for a local one. */
export function pluginSourceUrl(source: InstalledSource | PluginSourceSpec, marketplace?: MarketplaceRecord): string | undefined {
    const market = marketplace?.source.kind === 'github' ? marketplace.source : undefined;
    let repo: GitHubRepoRef | undefined;
    let ref: string | undefined;
    if (source.kind === 'github') {
        repo = { host: 'host' in source ? source.host : market?.host ?? 'github.com', owner: source.owner, repo: source.repo };
        ref = source.sha ?? source.ref;
    } else if ((source.kind === 'path' || source.kind === 'marketplace') && market) {
        repo = market;
        ref = source.kind === 'marketplace' ? source.sha : marketplace?.sha;
    }
    if (!repo) return undefined;
    const rel = 'path' in source ? source.path : undefined;
    const base = `https://${repo.host}/${repo.owner}/${repo.repo}`;
    return ref || rel ? `${base}/tree/${encodeURIComponent(ref ?? 'HEAD')}${rel ? `/${rel.split('/').map(encodeURIComponent).join('/')}` : ''}` : base;
}

/** Folder-name-safe form of a plugin id, for data dirs. */
export function pluginDataKey(id: string): string {
    return id.replace(/[^A-Za-z0-9_-]/g, '-');
}

function addsRisk(before: PluginManifestSummary, after: PluginManifestSummary): boolean {
    const a = before.components;
    const b = after.components;
    return (!a.hooks && b.hooks) || (!a.lspServers && b.lspServers) || (!a.bin && b.bin)
        || b.mcpServers.some(n => !a.mcpServers.includes(n));
}

export interface PluginServiceDeps {
    tokenFor: RepoTokenResolver;
    fetch?: PluginFetch;
    now?: () => Date;
}

export class PluginService {
    private readonly root: string;
    private readonly github: GitHubSource;
    private readonly now: () => Date;
    private queue: Promise<unknown> = Promise.resolve();
    /** Previews by repo, folder and commit, which never change; the oldest go first. */
    private readonly previews = new Map<string, PluginManifestSummary>();

    constructor(dataDir: string, deps: PluginServiceDeps) {
        this.root = path.join(dataDir, 'plugins');
        this.github = new GitHubSource(deps.tokenFor, deps.fetch);
        this.now = deps.now ?? (() => new Date());
    }

    // -- State -----------------------------------------------------------------

    private get statePath(): string { return path.join(this.root, 'state.json'); }

    async read(): Promise<PluginsState> {
        try { return normalizeState(JSON.parse(await fs.readFile(this.statePath, 'utf8'))); } catch { return emptyState(); }
    }

    private async write(state: PluginsState): Promise<void> {
        await fs.mkdir(this.root, { recursive: true });
        const tmp = `${this.statePath}.${process.pid}.${randomUUID()}.tmp`;
        await fs.writeFile(tmp, JSON.stringify(state, null, 2), 'utf8');
        await fs.rename(tmp, this.statePath);
    }

    /** Serialize every mutation (downloads included) within this process. */
    private exclusive<T>(fn: (state: PluginsState) => Promise<T>): Promise<T> {
        const run = this.queue.then(async () => {
            const state = await this.read();
            const result = await fn(state);
            await this.write(state);
            return result;
        });
        this.queue = run.catch(() => undefined);
        return run;
    }

    private stamp(): string { return this.now().toISOString(); }

    private async tempDir(): Promise<string> {
        const dir = path.join(this.root, 'tmp', randomUUID());
        await fs.mkdir(dir, { recursive: true });
        return dir;
    }

    private async extract(repo: GitHubRepoRef, sha: string, dest: string, subdir?: string): Promise<void> {
        const gz = await this.github.tarball(repo, sha);
        await extractGitHubTarball(gz, dest, { subdir });
    }

    // -- Marketplaces ------------------------------------------------------------

    async listMarketplaces(): Promise<MarketplaceRecord[]> {
        return (await this.read()).marketplaces;
    }

    /** Add a marketplace from `owner/repo(#ref)`, a GitHub URL, or a local folder. */
    addMarketplace(spec: string): Promise<MarketplaceRecord> {
        return this.exclusive(async state => {
            const record = await this.fetchMarketplace(this.parseMarketplaceSpec(spec));
            if (record.name === DIRECT_MARKETPLACE) throw new PluginInputError(`"${DIRECT_MARKETPLACE}" is reserved`);
            if (state.marketplaces.some(m => m.name === record.name)) {
                await this.discardStaged(record);
                throw new PluginInputError(`A marketplace named "${record.name}" is already added`);
            }
            await this.commitStaged(record);
            state.marketplaces.push(record);
            return record;
        });
    }

    refreshMarketplace(name: string): Promise<MarketplaceRecord> {
        return this.exclusive(async state => this.refreshIn(state, name));
    }

    removeMarketplace(name: string, options: { force?: boolean } = {}): Promise<void> {
        return this.exclusive(async state => {
            const i = state.marketplaces.findIndex(m => m.name === name);
            if (i < 0) throw new PluginNotFoundError(`Marketplace "${name}"`);
            const installed = state.plugins.filter(p => p.marketplace === name);
            if (installed.length && !options.force) {
                throw new PluginInputError(`Plugins from "${name}" are still installed (${installed.map(p => p.name).join(', ')}). Remove them first or use force.`);
            }
            for (const p of installed) await this.removeIn(state, p.id, {});
            state.marketplaces.splice(i, 1);
            await fs.rm(path.join(this.root, 'marketplaces', name), { recursive: true, force: true });
        });
    }

    setMarketplaceAutoUpdate(name: string, autoUpdate: boolean | null): Promise<void> {
        return this.exclusive(async state => {
            const m = state.marketplaces.find(x => x.name === name);
            if (!m) throw new PluginNotFoundError(`Marketplace "${name}"`);
            if (autoUpdate === null) delete m.autoUpdate; else m.autoUpdate = autoUpdate;
        });
    }

    private parseMarketplaceSpec(spec: string): MarketplaceSource {
        if (isLocalSpec(spec)) return { kind: 'local', path: path.resolve(expandHome(spec)) };
        const gh = parseGitHubSpec(spec);
        if (!gh || gh.path) throw new PluginInputError(`Not a marketplace source: ${spec}. Use owner/repo, owner/repo#ref, a GitHub URL or a local folder.`);
        return { kind: 'github', host: gh.host, owner: gh.owner, repo: gh.repo, ...(gh.ref ? { ref: gh.ref } : {}) };
    }

    /** Fetch a marketplace into a staging folder; `commitStaged` moves it into place. */
    private async fetchMarketplace(source: MarketplaceSource): Promise<MarketplaceRecord & { staged?: string }> {
        if (source.kind === 'local') {
            const catalog = await readMarketplace(source.path);
            return { name: catalog.name, source, ...(catalog.description ? { description: catalog.description } : {}), fetchedAt: this.stamp(), catalog: catalog.plugins };
        }
        const { sha, login } = await this.github.resolveSha(source, source.ref);
        const staged = await this.tempDir();
        try {
            await this.extract(source, sha, staged);
            const catalog = await readMarketplace(staged);
            return {
                name: catalog.name, source, ...(catalog.description ? { description: catalog.description } : {}),
                sha, ...(login ? { fetchedWith: login } : {}), fetchedAt: this.stamp(), catalog: catalog.plugins, staged,
            };
        } catch (error) {
            await fs.rm(staged, { recursive: true, force: true });
            throw error;
        }
    }

    private async commitStaged(record: MarketplaceRecord & { staged?: string }): Promise<void> {
        if (!record.staged) return;
        const dest = path.join(this.root, 'marketplaces', record.name);
        await fs.rm(dest, { recursive: true, force: true });
        await fs.mkdir(path.dirname(dest), { recursive: true });
        await fs.rename(record.staged, dest);
        delete record.staged;
    }

    private async discardStaged(record: { staged?: string }): Promise<void> {
        if (record.staged) await fs.rm(record.staged, { recursive: true, force: true });
    }

    private async refreshIn(state: PluginsState, name: string): Promise<MarketplaceRecord> {
        const i = state.marketplaces.findIndex(m => m.name === name);
        if (i < 0) throw new PluginNotFoundError(`Marketplace "${name}"`);
        const old = state.marketplaces[i];
        const fresh = await this.fetchMarketplace(old.source);
        if (fresh.name !== old.name) {
            await this.discardStaged(fresh);
            throw new PluginInputError(`The marketplace now calls itself "${fresh.name}", not "${old.name}". Remove and add it again.`);
        }
        await this.commitStaged(fresh);
        const record: MarketplaceRecord = { ...fresh, ...(old.autoUpdate !== undefined ? { autoUpdate: old.autoUpdate } : {}) };
        state.marketplaces[i] = record;
        return record;
    }

    /** Catalog entries of one or every marketplace, with the installed id when installed. */
    async browse(marketplace?: string): Promise<Array<MarketplaceEntry & { marketplace: string; id: string; installed: boolean; supported: boolean }>> {
        const state = await this.read();
        const markets = marketplace ? state.marketplaces.filter(m => m.name === marketplace) : state.marketplaces;
        if (marketplace && !markets.length) throw new PluginNotFoundError(`Marketplace "${marketplace}"`);
        return markets.flatMap(m => m.catalog.map(e => {
            const id = `${e.name}@${m.name}`;
            return { ...e, marketplace: m.name, id, installed: state.plugins.some(p => p.id === id), supported: e.source.kind !== 'unsupported' };
        }));
    }

    /** What a catalog plugin would add, read from its source without installing it. */
    async preview(id: string): Promise<PluginManifestSummary> {
        const at = id.lastIndexOf('@');
        const [name, market] = [id.slice(0, at), id.slice(at + 1)];
        const m = (await this.read()).marketplaces.find(x => x.name === market);
        const entry = m?.catalog.find(e => e.name === name);
        if (!m || !entry) throw new PluginNotFoundError(`Plugin ${id}`);
        const src = entry.source;
        if (src.kind === 'unsupported') throw new PluginInputError(`${id} uses a "${src.type}" source, which CoC does not support yet (GitHub only)`);
        if (src.kind === 'path') return readPluginManifest(this.entryDir(m, entry.name, src.path), entry.name);
        const repo: GitHubRepoRef = { host: m.source.kind === 'github' ? m.source.host : 'github.com', owner: src.owner, repo: src.repo };
        const sha = src.sha ?? (await this.github.resolveSha(repo, src.ref)).sha;
        const key = `${repo.host}/${repo.owner}/${repo.repo}/${src.path ?? ''}@${sha}#${entry.name}`;
        const known = this.previews.get(key);
        if (known) return known;
        const staged = await this.tempDir();
        try {
            const outline = path.join(staged, 'outline');
            const full = path.join(staged, 'full');
            const outlined = await this.stageOutline(repo, sha, outline, src.path).catch(() => false);
            if (!outlined) await this.extract(repo, sha, full, src.path);
            const summary = await readPluginManifest(outlined ? outline : full, entry.name);
            if (this.previews.size >= MAX_PREVIEWS) this.previews.delete(this.previews.keys().next().value!);
            this.previews.set(key, summary);
            return summary;
        } finally {
            await fs.rm(staged, { recursive: true, force: true });
        }
    }

    /**
     * Lay out just what `readPluginManifest` looks at: file names from the repo's
     * tree, empty except for the JSON files it reads. A plugin's repo can be tens
     * of MB, so this is much faster than its tarball. False when it can't tell
     * (list cut short, or symlinks to follow).
     */
    private async stageOutline(repo: GitHubRepoRef, sha: string, dest: string, subdir?: string): Promise<boolean> {
        const tree = await this.github.tree(repo, sha);
        if (!tree) return false;
        const prefix = subdir ? `${subdir}/` : '';
        const entries = tree.filter(e => e.path.startsWith(prefix))
            .map(e => ({ ...e, rel: e.path.slice(prefix.length) }))
            .filter(e => e.rel.split('/').length <= PLUGIN_MAX_DEPTH);
        if (!entries.length || entries.some(e => e.mode === '120000' || e.rel.split(/[\\/]/).includes('..'))) return false;
        await fs.mkdir(dest, { recursive: true });
        await Promise.all(entries.map(async e => {
            const target = path.join(dest, ...e.rel.split('/'));
            if (e.type === 'tree') { await fs.mkdir(target, { recursive: true }); return; }
            if (e.type !== 'blob') return;
            const content = (PLUGIN_JSON_FILES as readonly string[]).includes(e.rel) ? await this.github.file(repo, sha, e.path) : '';
            await fs.mkdir(path.dirname(target), { recursive: true });
            await fs.writeFile(target, content);
        }));
        return true;
    }

    /** Folder of a plugin that lives inside its marketplace. */
    private entryDir(m: MarketplaceRecord, name: string, rel: string): string {
        if (m.source.kind !== 'local') return path.join(this.root, 'marketplaces', m.name, ...rel.split('/').filter(Boolean));
        const dir = path.resolve(m.source.path, rel);
        if (path.relative(m.source.path, dir).startsWith('..')) throw new PluginInputError(`${name} points outside its marketplace`);
        return dir;
    }

    // -- Install, update, remove ---------------------------------------------------

    async list(): Promise<InstalledPlugin[]> {
        return (await this.read()).plugins;
    }

    /**
     * Install `plugin@marketplace`, a GitHub repo (`owner/repo`, `owner/repo:path`,
     * with optional `#ref`), or a local folder. New installs are on for every chat.
     */
    install(spec: string): Promise<InstalledPlugin> {
        return this.exclusive(async state => {
            const plugin = await this.resolveAndFetch(state, spec);
            if (state.plugins.some(p => p.id === plugin.id)) {
                if (plugin.source.kind !== 'local') await fs.rm(plugin.dir, { recursive: true, force: true }).catch(() => undefined);
                throw new PluginInputError(`${plugin.id} is already installed. Use update instead.`);
            }
            state.plugins.push(plugin);
            return plugin;
        });
    }

    private async resolveAndFetch(state: PluginsState, spec: string): Promise<InstalledPlugin> {
        const at = spec.lastIndexOf('@');
        if (at > 0 && !spec.includes('/') && !isLocalSpec(spec)) {
            const name = spec.slice(0, at);
            const market = spec.slice(at + 1);
            const m = state.marketplaces.find(x => x.name === market);
            if (!m) throw new PluginNotFoundError(`Marketplace "${market}"`);
            const entry = m.catalog.find(e => e.name === name);
            if (!entry) throw new PluginNotFoundError(`Plugin "${name}" in marketplace "${market}"`);
            return this.fetchEntry(m, entry);
        }
        if (isLocalSpec(spec)) {
            const dir = path.resolve(expandHome(spec));
            const manifest = await readPluginManifest(dir);
            return this.record(manifest.name, DIRECT_MARKETPLACE, { kind: 'local', path: dir }, dir, manifest);
        }
        const gh = parseGitHubSpec(spec);
        if (!gh) throw new PluginInputError(`Not a plugin source: ${spec}. Use plugin@marketplace, owner/repo, owner/repo:path or a local folder.`);
        const { sha } = await this.github.resolveSha(gh, gh.ref);
        const staged = await this.tempDir();
        try {
            await this.extract(gh, sha, staged, gh.path);
            const manifest = await readPluginManifest(staged, gh.path ? path.posix.basename(gh.path) : gh.repo);
            const dir = await this.placeInCache(DIRECT_MARKETPLACE, manifest.name, sha.slice(0, 12), staged);
            const source: InstalledSource = { kind: 'github', host: gh.host, owner: gh.owner, repo: gh.repo, sha, ...(gh.path ? { path: gh.path } : {}), ...(gh.ref ? { ref: gh.ref } : {}) };
            return this.record(manifest.name, DIRECT_MARKETPLACE, source, dir, manifest);
        } finally {
            await fs.rm(staged, { recursive: true, force: true });
        }
    }

    private async fetchEntry(m: MarketplaceRecord, entry: MarketplaceEntry): Promise<InstalledPlugin> {
        const src = entry.source;
        if (src.kind === 'unsupported') throw new PluginInputError(`${entry.name}@${m.name} uses a "${src.type}" source, which CoC does not support yet (GitHub only)`);
        if (src.kind === 'path') {
            if (m.source.kind === 'local') {
                const dir = this.entryDir(m, entry.name, src.path);
                const manifest = await readPluginManifest(dir, entry.name);
                return this.record(entry.name, m.name, { kind: 'local', path: dir }, dir, manifest, entry.version);
            }
            const from = this.entryDir(m, entry.name, src.path);
            const manifest = await readPluginManifest(from, entry.name);
            const staged = await this.tempDir();
            try {
                await fs.cp(from, staged, { recursive: true, verbatimSymlinks: true });
                const dir = await this.placeInCache(m.name, entry.name, m.sha!.slice(0, 12), staged);
                return this.record(entry.name, m.name, { kind: 'marketplace', path: src.path, sha: m.sha! }, dir, manifest, entry.version);
            } finally {
                await fs.rm(staged, { recursive: true, force: true });
            }
        }
        const repo: GitHubRepoRef = { host: m.source.kind === 'github' ? m.source.host : 'github.com', owner: src.owner, repo: src.repo };
        const sha = src.sha ?? (await this.github.resolveSha(repo, src.ref)).sha;
        const staged = await this.tempDir();
        try {
            await this.extract(repo, sha, staged, src.path);
            const manifest = await readPluginManifest(staged, entry.name);
            const dir = await this.placeInCache(m.name, entry.name, sha.slice(0, 12), staged);
            const source: InstalledSource = { kind: 'github', ...repo, sha, ...(src.path ? { path: src.path } : {}), ...(src.ref ? { ref: src.ref } : {}) };
            return this.record(entry.name, m.name, source, dir, manifest, entry.version);
        } finally {
            await fs.rm(staged, { recursive: true, force: true });
        }
    }

    private async placeInCache(marketplace: string, name: string, version: string, staged: string): Promise<string> {
        const dest = path.join(this.root, 'cache', marketplace, name, version);
        await fs.rm(dest, { recursive: true, force: true });
        await fs.mkdir(path.dirname(dest), { recursive: true });
        await fs.rename(staged, dest);
        await fs.mkdir(staged, { recursive: true }); // callers rm it in finally
        return dest;
    }

    private record(name: string, marketplace: string, source: InstalledSource, dir: string, manifest: PluginManifestSummary, entryVersion?: string): InstalledPlugin {
        if (!isValidPluginName(name)) throw new PluginInputError(`Invalid plugin name "${name}"`);
        const now = this.stamp();
        const version = manifest.version ?? entryVersion;
        return { id: `${name}@${marketplace}`, name, marketplace, source, ...(version ? { version } : {}), dir, installedAt: now, updatedAt: now, manifest };
    }

    /**
     * Look for newer versions of every installed plugin (refreshing their
     * marketplaces first). With `apply`, or where auto-update is on, install
     * them, except ones that add hooks, MCP, LSP or bin/ (left for a manual update).
     */
    checkUpdates(options: { apply?: boolean; ids?: string[] } = {}): Promise<UpdateCheckResult[]> {
        return this.exclusive(async state => {
            const targets = state.plugins.filter(p => p.source.kind !== 'local' && (!options.ids || options.ids.includes(p.id)));
            for (const name of new Set(targets.map(p => p.marketplace))) {
                if (name !== DIRECT_MARKETPLACE && state.marketplaces.some(m => m.name === name)) await this.refreshIn(state, name);
            }
            const results: UpdateCheckResult[] = [];
            for (const plugin of targets) {
                const result = await this.updateOne(state, plugin, options.apply === true);
                if (result) results.push(result);
            }
            return results;
        });
    }

    /** Install the newest version of one plugin now (the manual Update button). */
    async update(id: string): Promise<UpdateCheckResult | null> {
        const state = await this.read();
        if (!state.plugins.some(p => p.id === id)) throw new PluginNotFoundError(`Plugin ${id}`);
        const [result] = await this.checkUpdates({ apply: true, ids: [id] });
        return result ?? null;
    }

    private autoUpdateFor(state: PluginsState, marketplace: string): boolean {
        return state.marketplaces.find(m => m.name === marketplace)?.autoUpdate ?? state.settings.autoUpdate;
    }

    private async updateOne(state: PluginsState, plugin: InstalledPlugin, manual: boolean): Promise<UpdateCheckResult | null> {
        let fresh: InstalledPlugin;
        if (plugin.marketplace === DIRECT_MARKETPLACE) {
            const s = plugin.source as Extract<InstalledSource, { kind: 'github' }>;
            const { sha } = await this.github.resolveSha(s, s.ref);
            if (sha === s.sha) { delete plugin.update; return null; }
            const spec = `https://${s.host}/${s.owner}/${s.repo}${s.path ? `/tree/${sha}/${s.path}` : `#${sha}`}`;
            fresh = await this.resolveAndFetch(state, spec);
            fresh = { ...fresh, source: { ...s, sha } };
        } else {
            const m = state.marketplaces.find(x => x.name === plugin.marketplace);
            const entry = m?.catalog.find(e => e.name === plugin.name);
            if (!m || !entry) return null;
            let sameCommit = false;
            if (entry.source.kind === 'path') {
                sameCommit = plugin.source.kind === 'marketplace' && plugin.source.sha === m.sha;
            } else if (entry.source.kind === 'github' && plugin.source.kind === 'github') {
                const repo: GitHubRepoRef = { host: plugin.source.host, owner: entry.source.owner, repo: entry.source.repo };
                const latest = entry.source.sha ?? (await this.github.resolveSha(repo, entry.source.ref)).sha;
                sameCommit = latest === plugin.source.sha;
            }
            if (sameCommit) { delete plugin.update; return null; }
            fresh = await this.fetchEntry(m, entry);
        }

        const from = { ...('sha' in plugin.source ? { sha: plugin.source.sha } : {}), ...(plugin.version ? { version: plugin.version } : {}) };
        const freshSha = 'sha' in fresh.source ? fresh.source.sha : undefined;
        // A plugin that declares a version only updates when the version changes.
        const changed = plugin.version && fresh.version ? plugin.version !== fresh.version : freshSha !== from.sha;
        if (!changed) {
            if (fresh.dir !== plugin.dir) await fs.rm(fresh.dir, { recursive: true, force: true });
            if (plugin.source.kind !== 'local' && freshSha) (plugin.source as { sha: string }).sha = freshSha;
            delete plugin.update;
            return null;
        }
        const to: PendingUpdate = { ...(freshSha ? { sha: freshSha } : {}), ...(fresh.version ? { version: fresh.version } : {}) };
        const risky = addsRisk(plugin.manifest, fresh.manifest);
        const apply = manual || (this.autoUpdateFor(state, plugin.marketplace) && !risky);
        if (!apply) {
            if (fresh.dir !== plugin.dir) await fs.rm(fresh.dir, { recursive: true, force: true });
            plugin.update = { ...to, ...(risky ? { needsConfirm: true } : {}) };
            return { id: plugin.id, from, to: plugin.update, applied: false };
        }
        const previousDir = plugin.dir;
        Object.assign(plugin, { source: fresh.source, dir: fresh.dir, manifest: fresh.manifest, updatedAt: this.stamp() });
        if (fresh.version) plugin.version = fresh.version; else delete plugin.version;
        delete plugin.update;
        await this.pruneVersions(plugin.dir, previousDir);
        return { id: plugin.id, from, to, applied: true };
    }

    /** Keep the current and the previous version (a running chat may still use it). */
    private async pruneVersions(current: string, previous: string): Promise<void> {
        const parent = path.dirname(current);
        for (const entry of await fs.readdir(parent).catch(() => [] as string[])) {
            const full = path.join(parent, entry);
            if (full !== current && full !== previous) await fs.rm(full, { recursive: true, force: true });
        }
    }

    remove(id: string, options: { deleteData?: boolean } = {}): Promise<void> {
        return this.exclusive(async state => this.removeIn(state, id, options));
    }

    private async removeIn(state: PluginsState, id: string, options: { deleteData?: boolean }): Promise<void> {
        const i = state.plugins.findIndex(p => p.id === id);
        if (i < 0) throw new PluginNotFoundError(`Plugin ${id}`);
        const [plugin] = state.plugins.splice(i, 1);
        if (plugin.source.kind !== 'local') {
            await fs.rm(path.join(this.root, 'cache', plugin.marketplace, plugin.name), { recursive: true, force: true });
        }
        delete state.enablement.global[id];
        for (const map of [state.enablement.projects, state.enablement.chats]) {
            for (const key of Object.keys(map)) {
                delete map[key][id];
                if (!Object.keys(map[key]).length) delete map[key];
            }
        }
        if (options.deleteData) await fs.rm(this.dataDirFor(id), { recursive: true, force: true });
    }

    /** Persistent data folder for a plugin (kept across updates). */
    dataDirFor(id: string): string {
        return path.join(this.root, 'data', pluginDataKey(id));
    }

    // -- Settings and enablement ---------------------------------------------------

    async settings(): Promise<PluginsState['settings']> {
        return (await this.read()).settings;
    }

    setAutoUpdate(autoUpdate: boolean): Promise<void> {
        return this.exclusive(async state => { state.settings.autoUpdate = autoUpdate; });
    }

    /** Turn a plugin on or off at a scope; `null` removes the override (inherit). */
    setEnabled(id: string, scope: EnablementScope, enabled: boolean | null, key?: string, allowUninstalled = false): Promise<void> {
        return this.exclusive(async state => {
            if (id !== GLOBAL_SKILLS_PLUGIN_ID && !state.plugins.some(p => p.id === id) && !(allowUninstalled && scope !== 'global')) {
                throw new PluginNotFoundError(`Plugin ${id}`);
            }
            let map: Record<string, boolean>;
            if (scope === 'global') map = state.enablement.global;
            else {
                if (!key) throw new PluginInputError(`A ${scope} id is required`);
                const all = scope === 'project' ? state.enablement.projects : state.enablement.chats;
                map = all[key] ??= {};
            }
            if (enabled === null) delete map[id]; else map[id] = enabled;
            if (scope !== 'global' && !Object.keys(map).length) {
                delete (scope === 'project' ? state.enablement.projects : state.enablement.chats)[key!];
            }
        });
    }

    /** Whether a plugin is on for a chat: chat beats project beats global; default on. */
    static isEnabled(state: Pick<PluginsState, 'enablement'>, id: string, context: { projectId?: string; chatId?: string } = {}): boolean {
        const e = state.enablement;
        const chat = context.chatId ? e.chats[context.chatId]?.[id] : undefined;
        if (chat !== undefined) return chat;
        const project = context.projectId ? e.projects[context.projectId]?.[id] : undefined;
        if (project !== undefined) return project;
        return e.global[id] ?? true;
    }

    /** Plugins a chat should load for a provider. */
    async enabledFor(provider: PluginProvider, context: { projectId?: string; chatId?: string } = {}): Promise<InstalledPlugin[]> {
        const state = await this.read();
        return state.plugins.filter(p => p.manifest.providers.includes(provider) && PluginService.isEnabled(state, p.id, context));
    }

    /** Enablement overrides, for the UI. */
    async enablement(): Promise<PluginsState['enablement']> {
        return (await this.read()).enablement;
    }
}
