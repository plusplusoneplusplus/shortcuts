/**
 * ExtensionService: installed agent plugins and their marketplaces, straight
 * over the plugin store (`plugins/`), off (FailedPrecondition) while the
 * `plugins.enabled` flag is off; and skills and skill folders over
 * `skills/skill-ops.ts`, and MCP servers over `rpc/mcp-extensions.ts`,
 * always on; the built-in LLM tools over `rpc/llm-tool-extensions.ts`; and
 * agent providers over `rpc/provider-extensions.ts`.
 */

import { create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type ConnectRouter, type ServiceImpl } from '@connectrpc/connect';
import {
    ExtensionKind, ExtensionSchema, ExtensionService, ExtensionSetting, type DeleteExtensionRequest, type Extension, type GetExtensionRequest,
    type InstallExtensionRequest, type ListExtensionsRequest, type UpdateExtensionRequest,
} from '@plusplusoneplusplus/coc-api';
import { AccountNotSignedInError } from '../accounts/accounts-service';
import type { LanguageServerOps } from '../language-servers';
import { createLanguageServerRpcs } from './language-server-extensions';
import {
    getPluginService, GLOBAL_SKILLS_PLUGIN_ID, PluginService, pluginSourceUrl, pluginSkillDirectories, PluginInputError, PluginNotFoundError, PluginSourceAccessError,
    type EnablementScope, type InstalledPlugin, type MarketplaceEntry, type MarketplaceRecord, type PluginManifestSummary, type PluginService as PluginStore,
} from '../plugins';
import type { SkillOps } from '../skills/skill-ops';
import type { LlmToolExtensions } from './llm-tool-extensions';
import type { McpExtensions } from './mcp-extensions';
import { createMcpAuthRpcs } from './mcp-auth';
import type { McpOauthOps } from '../mcp-oauth/mcp-oauth-ops';
import { getPromptExtension, listPromptExtensions } from './prompt-extensions';
import type { CanvasExtensionOps } from '../canvas-extensions/canvas-extension-ops';
import { createProviderExtensions, type ProviderExtensionDeps } from './provider-extensions';
import { sandboxPlugins, type PreparedSandboxPlugins } from '../sandboxes/sandbox-plugins';

export interface ExtensionServiceDeps {
    dataDir: string;
    /** Language-server config and sessions; those RPCs are Unimplemented without it. */
    languageServers?: LanguageServerOps;
    /** The `plugins.enabled` flag. */
    isEnabled: () => boolean;
    /** Tests inject a store; otherwise the shared one for dataDir. */
    store?: PluginStore;
    /** Skills and skill folders. */
    skills: SkillOps;
    /** MCP servers (rpc/mcp-extensions.ts); without it MCP calls fail (FailedPrecondition). */
    mcp?: McpExtensions;
    /** Built-in LLM tools (rpc/llm-tool-extensions.ts); without it LLM tool calls fail (FailedPrecondition). */
    llmTools?: LlmToolExtensions;
    /** MCP sign-in ops; absent when MCP OAuth is off. */
    mcpAuthOps?: McpOauthOps;
    /** Copilot extensions that open canvases; listed empty without it. */
    canvasExtensions?: Pick<CanvasExtensionOps, 'list'>;
    /** Agent providers (rpc/provider-extensions.ts); without it provider calls fail (FailedPrecondition). */
    providers?: ProviderExtensionDeps;
}

type Enablement = Awaited<ReturnType<PluginStore['enablement']>>;
type CatalogEntry = MarketplaceEntry & { marketplace: string; id: string; installed: boolean; supported: boolean };

const setting = (value: boolean | undefined) => value === undefined ? ExtensionSetting.UNSPECIFIED : value ? ExtensionSetting.ON : ExtensionSetting.OFF;
const fromSetting = (value: ExtensionSetting) => value === ExtensionSetting.UNSPECIFIED ? null : value === ExtensionSetting.ON;
const time = (iso: string | undefined) => {
    const date = iso ? new Date(iso) : undefined;
    return date && !Number.isNaN(date.getTime()) ? timestampFromDate(date) : undefined;
};

export const pluginExtensionId = (id: string) => `plugin:${id}`;
export const marketplaceExtensionId = (name: string) => `marketplace:${name}`;

const PREFIX: Record<string, ExtensionKind> = {
    'plugin': ExtensionKind.PLUGIN, 'marketplace': ExtensionKind.MARKETPLACE, 'skill': ExtensionKind.SKILL, 'skill-folder': ExtensionKind.SKILL_FOLDER,
    'mcp': ExtensionKind.MCP_SERVER, 'prompt': ExtensionKind.PROMPT, 'tool': ExtensionKind.LLM_TOOL, 'provider': ExtensionKind.PROVIDER,
};
const isSkill = (kind: ExtensionKind) => kind === ExtensionKind.SKILL || kind === ExtensionKind.SKILL_FOLDER;
const isOwn = (kind: ExtensionKind) => isSkill(kind) || kind === ExtensionKind.MCP_SERVER;

function parseId(id: string): { kind: ExtensionKind; key: string } {
    const at = id.indexOf(':');
    const kind = at > 0 ? PREFIX[id.slice(0, at)] : undefined;
    const key = id.slice(at + 1);
    if (kind !== undefined && key) {return { kind, key };}
    throw new ConnectError(`not an extension id: ${id}`, Code.InvalidArgument);
}

function pluginSource(p: InstalledPlugin): string {
    const s = p.source;
    if (s.kind === 'github') {return `${s.owner}/${s.repo}${s.path ? `/${s.path}` : ''}`;}
    if (s.kind === 'local') {return s.path;}
    return p.marketplace;
}

/** An installed plugin for a project/chat: chat beats project beats global; on by default. */
export function pluginExtension(p: InstalledPlugin, e: Enablement, projectId: string, chatId: string, marketplace?: MarketplaceRecord): Extension {
    const chat = chatId ? e.chats?.[chatId]?.[p.id] : undefined;
    const project = projectId ? e.projects?.[projectId]?.[p.id] : undefined;
    const global = e.global?.[p.id];
    const c = p.manifest.components;
    const entry = marketplace?.catalog.find(x => x.name === p.name);
    return create(ExtensionSchema, {
        id: pluginExtensionId(p.id), kind: ExtensionKind.PLUGIN, name: p.name, marketplace: p.marketplace,
        description: p.manifest.description ?? entry?.description ?? '', category: entry?.category ?? '',
        displayName: p.manifest.displayName ?? entry?.displayName ?? '', author: p.manifest.author ?? entry?.author ?? '',
        homepage: p.manifest.homepage ?? entry?.homepage ?? pluginSourceUrl(p.source, marketplace) ?? '',
        version: p.version ?? p.manifest.version ?? ('sha' in p.source ? p.source.sha.slice(0, 7) : ''),
        source: pluginSource(p), installed: true, supported: true, updatedAt: time(p.updatedAt),
        providers: [...p.manifest.providers], enabled: chat ?? project ?? global ?? true,
        globalSetting: setting(global), projectSetting: setting(project), chatSetting: setting(chat),
        skills: c.skills, commands: c.commands, agents: c.agents, mcpServers: c.mcpServers, hooks: c.hooks, lspServers: c.lspServers, programs: c.bin,
        updateVersion: p.update ? (p.update.version ?? p.update.sha?.slice(0, 7) ?? 'new') : '',
        updateNeedsConfirm: p.update?.needsConfirm === true,
    });
}

function globalSkillsExtension(e: Enablement, projectId: string, chatId: string, forwardedGlobal?: boolean): Extension {
    const global = forwardedGlobal ?? e.global?.[GLOBAL_SKILLS_PLUGIN_ID];
    const project = projectId ? e.projects?.[projectId]?.[GLOBAL_SKILLS_PLUGIN_ID] : undefined;
    const chat = chatId ? e.chats?.[chatId]?.[GLOBAL_SKILLS_PLUGIN_ID] : undefined;
    return create(ExtensionSchema, {
        id: pluginExtensionId(GLOBAL_SKILLS_PLUGIN_ID), kind: ExtensionKind.PLUGIN, name: 'Global',
        marketplace: 'CoC', description: 'Global and bundled skills',
        installed: true, supported: true, providers: ['claude', 'copilot', 'codex'],
        enabled: forwardedGlobal === false ? false : chat ?? project ?? global ?? true,
        globalSetting: setting(global), projectSetting: setting(project), chatSetting: setting(chat),
    });
}

function forwardedPluginExtension(plugin: PreparedSandboxPlugins['plugins'][number], e: Enablement, projectId: string, chatId: string): Extension {
    const project = projectId ? e.projects?.[projectId]?.[plugin.id] : undefined;
    const chat = chatId ? e.chats?.[chatId]?.[plugin.id] : undefined;
    const [name, marketplace] = plugin.id.split('@');
    const c = plugin.manifest.components;
    return create(ExtensionSchema, {
        id: pluginExtensionId(plugin.id), kind: ExtensionKind.PLUGIN, name, marketplace,
        description: plugin.manifest.description ?? '', version: plugin.manifest.version ?? '',
        installed: true, supported: true, providers: [...plugin.manifest.providers],
        enabled: chat ?? project ?? true, globalSetting: ExtensionSetting.ON,
        projectSetting: setting(project), chatSetting: setting(chat),
        skills: c.skills, commands: c.commands, agents: c.agents, mcpServers: c.mcpServers,
        hooks: c.hooks, lspServers: c.lspServers, programs: c.bin,
    });
}

export function marketplaceExtension(m: MarketplaceRecord): Extension {
    const s = m.source;
    return create(ExtensionSchema, {
        id: marketplaceExtensionId(m.name), kind: ExtensionKind.MARKETPLACE, name: m.name, description: m.description ?? '',
        source: s.kind === 'github' ? `${s.owner}/${s.repo}${s.ref ? `#${s.ref}` : ''}` : s.path,
        installed: true, supported: true, updatedAt: time(m.fetchedAt), version: m.sha?.slice(0, 12) ?? '',
        autoUpdate: setting(m.autoUpdate), pluginCount: m.catalog.length, fetchedWith: m.fetchedWith ?? '',
    });
}

function catalogExtension(entry: CatalogEntry, marketplace?: MarketplaceRecord, manifest?: PluginManifestSummary): Extension {
    const c = manifest?.components;
    return create(ExtensionSchema, {
        id: pluginExtensionId(entry.id), kind: ExtensionKind.PLUGIN, name: entry.name, marketplace: entry.marketplace,
        description: entry.description ?? manifest?.description ?? '', version: manifest?.version ?? entry.version ?? '', category: entry.category ?? '',
        displayName: entry.displayName ?? manifest?.displayName ?? '', author: entry.author ?? manifest?.author ?? '',
        homepage: entry.homepage ?? manifest?.homepage ?? pluginSourceUrl(entry.source, marketplace) ?? '',
        source: entry.marketplace, installed: false, supported: entry.supported,
        ...(manifest && c ? {
            providers: [...manifest.providers], skills: c.skills, commands: c.commands, agents: c.agents, mcpServers: c.mcpServers,
            hooks: c.hooks, lspServers: c.lspServers, programs: c.bin,
        } : {}),
    });
}

/** Store errors as Connect codes. */
function connectError(error: unknown): unknown {
    if (error instanceof ConnectError) {return error;}
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof PluginNotFoundError) {return new ConnectError(message, Code.NotFound);}
    if (error instanceof PluginSourceAccessError || error instanceof AccountNotSignedInError) {return new ConnectError(message, Code.FailedPrecondition);}
    if (error instanceof PluginInputError) {return new ConnectError(message, Code.InvalidArgument);}
    return error;
}

const KINDS = [ExtensionKind.PLUGIN, ExtensionKind.MARKETPLACE];
const PLUGIN_PATHS: Record<string, EnablementScope> = { global_setting: 'global', project_setting: 'project', chat_setting: 'chat' };

export function createExtensionService(deps: ExtensionServiceDeps): ServiceImpl<typeof ExtensionService> {
    const store = () => deps.store ?? getPluginService(deps.dataDir);
    const guarded = <A extends unknown[], R>(fn: (s: PluginStore, ...args: A) => Promise<R>) => async (...args: A): Promise<R> => {
        if (!deps.isEnabled()) {throw new ConnectError('plugins are turned off (plugins.enabled)', Code.FailedPrecondition);}
        try {
            return await fn(store(), ...args);
        } catch (error) {
            throw connectError(error);
        }
    };
    const pluginView = async (s: PluginStore, id: string, projectId: string, chatId: string) => {
        const forwarded = await sandboxPlugins(deps.dataDir, projectId);
        if (id === GLOBAL_SKILLS_PLUGIN_ID) {
            return globalSkillsExtension(await s.enablement(), projectId, chatId, forwarded?.globalEnabled);
        }
        if (forwarded) {
            const plugin = forwarded.plugins.find(p => p.id === id);
            if (!plugin) throw new ConnectError(`plugin ${id} not found`, Code.NotFound);
            return forwardedPluginExtension(plugin, await s.enablement(), projectId, chatId);
        }
        const plugin = (await s.list()).find(p => p.id === id);
        if (!plugin) {throw new ConnectError(`plugin ${id} not found`, Code.NotFound);}
        const marketplace = (await s.listMarketplaces()).find(m => m.name === plugin.marketplace);
        return pluginExtension(plugin, await s.enablement(), projectId, chatId, marketplace);
    };
    /** A catalog plugin that is not installed, with what installing it would add; undefined when it is not one. */
    const catalogView = async (s: PluginStore, id: string) => {
        const entry = (await s.browse()).find(e => e.id === id && !e.installed);
        if (!entry) {return undefined;}
        const marketplace = (await s.listMarketplaces()).find(m => m.name === entry.marketplace);
        return catalogExtension(entry, marketplace, entry.supported ? await s.preview(id) : undefined);
    };
    const marketplaceView = async (s: PluginStore, name: string) => {
        const m = (await s.listMarketplaces()).find(x => x.name === name);
        if (!m) {throw new ConnectError(`marketplace ${name} not found`, Code.NotFound);}
        return marketplaceExtension(m);
    };

    const plugins = {
        listExtensions: guarded(async (s, req: ListExtensionsRequest) => {
            const kinds = req.kinds.length ? req.kinds : KINDS;
            if (req.checkUpdates) {await s.checkUpdates();}
            const extensions: Extension[] = [];
            if (kinds.includes(ExtensionKind.PLUGIN)) {
                const enablement = await s.enablement();
                const forwarded = await sandboxPlugins(deps.dataDir, req.projectId);
                extensions.push(globalSkillsExtension(enablement, req.projectId, req.chatId, forwarded?.globalEnabled));
                if (forwarded) {
                    extensions.push(...forwarded.plugins.map(p => forwardedPluginExtension(p, enablement, req.projectId, req.chatId)));
                } else {
                    const markets = new Map((await s.listMarketplaces()).map(m => [m.name, m]));
                    extensions.push(...(await s.list()).map(p => pluginExtension(p, enablement, req.projectId, req.chatId, markets.get(p.marketplace))));
                    if (req.available) {extensions.push(...(await s.browse()).filter(e => !e.installed).map(e => catalogExtension(e, markets.get(e.marketplace))));}
                }
            }
            if (kinds.includes(ExtensionKind.MARKETPLACE)) {extensions.push(...(await s.listMarketplaces()).map(marketplaceExtension));}
            return { extensions, autoUpdate: (await s.settings()).autoUpdate };
        }),

        getExtension: guarded(async (s, req: GetExtensionRequest) => {
            const { kind, key } = parseId(req.id);
            if (kind !== ExtensionKind.PLUGIN) {return { extension: await marketplaceView(s, key) };}
            const offered = req.projectId || req.chatId ? undefined : await catalogView(s, key);
            return { extension: offered ?? await pluginView(s, key, req.projectId, req.chatId) };
        }),

        installExtension: guarded(async (s, req: InstallExtensionRequest) => {
            const source = req.source.trim();
            if (!source) {throw new ConnectError('source is required', Code.InvalidArgument);}
            if (req.kind === ExtensionKind.PLUGIN) {
                if ((await s.list()).some(p => p.id === source)) {
                    await s.update(source);
                    return { extension: await pluginView(s, source, '', '') };
                }
                const installed = await s.install(source);
                return { extension: await pluginView(s, installed.id, '', '') };
            }
            if (req.kind === ExtensionKind.MARKETPLACE) {
                const existing = (await s.listMarketplaces()).find(m => m.name === source);
                return { extension: marketplaceExtension(existing ? await s.refreshMarketplace(existing.name) : await s.addMarketplace(source)) };
            }
            throw new ConnectError('kind is required', Code.InvalidArgument);
        }),

        updateExtension: guarded(async (s, req: UpdateExtensionRequest) => {
            const paths = req.updateMask?.paths ?? [];
            if (!paths.length) {throw new ConnectError('update_mask is required', Code.InvalidArgument);}
            const x = req.extension;
            if (!x?.id) {
                if (paths.join() !== 'auto_update' || !x || x.autoUpdate === ExtensionSetting.UNSPECIFIED) {
                    throw new ConnectError('without an id only auto_update (ON or OFF) can be set', Code.InvalidArgument);
                }
                await s.setAutoUpdate(x.autoUpdate === ExtensionSetting.ON);
                return {};
            }
            const { kind, key } = parseId(x.id);
            for (const path of paths) {
                if (path === 'auto_update') {
                    if (kind !== ExtensionKind.MARKETPLACE) {throw new ConnectError('auto_update is for marketplaces', Code.InvalidArgument);}
                    continue;
                }
                const scope = PLUGIN_PATHS[path];
                if (!scope) {throw new ConnectError(`cannot update ${path}`, Code.InvalidArgument);}
                if (kind !== ExtensionKind.PLUGIN) {throw new ConnectError(`${path} is for plugins`, Code.InvalidArgument);}
                if (scope === 'project' && !req.projectId) {throw new ConnectError('project_id is required for project_setting', Code.InvalidArgument);}
                if (scope === 'chat' && !req.chatId) {throw new ConnectError('chat_id is required for chat_setting', Code.InvalidArgument);}
            }
            if (kind === ExtensionKind.MARKETPLACE) {
                await s.setMarketplaceAutoUpdate(key, fromSetting(x.autoUpdate));
                return { extension: await marketplaceView(s, key) };
            }
            const forwarded = await sandboxPlugins(deps.dataDir, req.projectId);
            if (forwarded) {
                if (paths.includes('global_setting')) throw new ConnectError('A remote sandbox cannot change the origin global setting', Code.FailedPrecondition);
                if (key !== GLOBAL_SKILLS_PLUGIN_ID && !forwarded.plugins.some(plugin => plugin.id === key)) {
                    throw new ConnectError(`plugin ${key} not found`, Code.NotFound);
                }
                if (key === GLOBAL_SKILLS_PLUGIN_ID && !forwarded.globalEnabled
                    && paths.some(path => (path === 'project_setting' ? x.projectSetting : x.chatSetting) === ExtensionSetting.ON)) {
                    throw new ConnectError('Global skills were disabled by the origin', Code.FailedPrecondition);
                }
            }
            for (const path of paths) {
                const scope = PLUGIN_PATHS[path];
                const value = scope === 'global' ? x.globalSetting : scope === 'project' ? x.projectSetting : x.chatSetting;
                await s.setEnabled(key, scope, fromSetting(value), scope === 'project' ? req.projectId : scope === 'chat' ? req.chatId : undefined, !!forwarded);
            }
            return { extension: await pluginView(s, key, req.projectId, req.chatId) };
        }),

        deleteExtension: guarded(async (s, req: DeleteExtensionRequest) => {
            const { kind, key } = parseId(req.id);
            if (kind === ExtensionKind.PLUGIN) {
                if (key === GLOBAL_SKILLS_PLUGIN_ID) {throw new ConnectError('Global cannot be removed', Code.FailedPrecondition);}
                await s.remove(key, { deleteData: req.deleteData });
                return {};
            }
            const installed = (await s.list()).filter(p => p.marketplace === key);
            if (installed.length && !req.force) {
                throw new ConnectError(`plugins from ${key} are still installed (${installed.map(p => p.name).join(', ')}); pass force to remove them too`, Code.FailedPrecondition);
            }
            await s.removeMarketplace(key, { force: req.force });
            return {};
        }),
    };
    const skills = deps.skills;
    const mcp: McpExtensions = deps.mcp ?? new Proxy({} as McpExtensions, {
        get: () => () => { throw new ConnectError('MCP servers are not served here', Code.FailedPrecondition); },
    });
    const llmTools: LlmToolExtensions = deps.llmTools ?? new Proxy({} as LlmToolExtensions, {
        get: () => () => { throw new ConnectError('LLM tools are not served here', Code.FailedPrecondition); },
    });
    const SKILL_PATHS = ['global_setting', 'repo_setting'];
    const unserved = () => { throw new ConnectError('agent providers are not served here', Code.FailedPrecondition); };
    const providers = deps.providers ? createProviderExtensions(deps.providers) : { list: unserved, get: unserved, install: unserved, update: unserved, queryModel: unserved };

    return {
        ...createMcpAuthRpcs(deps.mcpAuthOps),
        ...createLanguageServerRpcs(deps.languageServers),
        queryModel: (req, context) => providers.queryModel(req, context),
        async listExtensions(req) {
            const kinds = req.kinds.length ? req.kinds : KINDS;
            if (kinds.includes(ExtensionKind.PROVIDER)) {
                if (kinds.length > 1) {throw new ConnectError('list providers on their own', Code.InvalidArgument);}
                return providers.list(req);
            }
            if (kinds.includes(ExtensionKind.MCP_SERVER)) {
                if (kinds.length > 1) {throw new ConnectError('list MCP servers on their own', Code.InvalidArgument);}
                return mcp.list(req);
            }
            if (kinds.includes(ExtensionKind.PROMPT)) {
                if (kinds.length > 1) {throw new ConnectError('list prompts on their own', Code.InvalidArgument);}
                return { extensions: listPromptExtensions(), autoUpdate: false };
            }
            if (kinds.includes(ExtensionKind.LLM_TOOL)) {
                if (kinds.length > 1) {throw new ConnectError('list LLM tools on their own', Code.InvalidArgument);}
                return llmTools.list(req);
            }
            if (kinds.includes(ExtensionKind.CANVAS_EXTENSION)) {
                if (kinds.length > 1) {throw new ConnectError('list canvas extensions on their own', Code.InvalidArgument);}
                if (!req.repoId) {throw new ConnectError('repo_id is required', Code.InvalidArgument);}
                const found = await deps.canvasExtensions?.list(req.repoId) ?? [];
                return {
                    extensions: found.map(e => create(ExtensionSchema, {
                        id: `canvas-extension:${e.extensionKey}`, kind: ExtensionKind.CANVAS_EXTENSION,
                        name: e.name, description: e.description ?? '', installed: true, supported: true, enabled: true,
                    })),
                    autoUpdate: false,
                };
            }
            const plain = kinds.filter(k => !isSkill(k));
            const out = plain.length ? await plugins.listExtensions({ ...req, kinds: plain }) : { extensions: [], autoUpdate: false };
            if (kinds.includes(ExtensionKind.SKILL)) {
                out.extensions.push(...await skills.list(req.repoId, req.available, req.globalSkillSources && deps.isEnabled()));
            }
            if (kinds.includes(ExtensionKind.SKILL_FOLDER)) {out.extensions.push(...await skills.folders(req.repoId));}
            const skillConflicts = req.skillConflicts && req.repoId && deps.isEnabled()
                ? (await skills.shadowed(req.repoId, await pluginSkillDirectories(store(), { projectId: req.repoId }),
                    PluginService.isEnabled(await store().read(), GLOBAL_SKILLS_PLUGIN_ID, { projectId: req.repoId })))
                    .map(s => ({ name: s.name, source: s.source, shadowedBy: s.shadowedBy.source }))
                : [];
            return { ...out, autoDetect: skills.autoDetect, skillConflicts };
        },

        async getExtension(req) {
            const { kind, key } = parseId(req.id);
            if (kind === ExtensionKind.SKILL) {return skills.get(req.repoId, key, req.filePath);}
            if (kind === ExtensionKind.SKILL_FOLDER) {return { extension: await skills.getFolder(req.repoId, key) };}
            if (kind === ExtensionKind.MCP_SERVER) {return mcp.get(req, key);}
            if (kind === ExtensionKind.PROMPT) {return { extension: getPromptExtension(key) };}
            if (kind === ExtensionKind.LLM_TOOL) {return { extension: await llmTools.get(req.repoId, key) };}
            if (kind === ExtensionKind.PROVIDER) {return { extension: await providers.get(key) };}
            return plugins.getExtension(req);
        },

        async installExtension(req) {
            if (req.kind === ExtensionKind.MCP_SERVER) {return mcp.install(req);}
            if (req.kind === ExtensionKind.PROVIDER) {return { extension: await providers.install(req.source.trim()) };}
            if (req.kind === ExtensionKind.PROMPT) {throw new ConnectError('built-in prompts are not installed', Code.InvalidArgument);}
            if (req.kind === ExtensionKind.LLM_TOOL) {throw new ConnectError('built-in LLM tools are not installed', Code.InvalidArgument);}
            if (!isSkill(req.kind)) {return plugins.installExtension(req);}
            const source = req.source.trim();
            if (!source) {throw new ConnectError('source is required', Code.InvalidArgument);}
            if (req.kind === ExtensionKind.SKILL_FOLDER) {return { extension: await skills.addFolder(req.repoId, source) };}
            return skills.install(req.repoId, { source, names: req.names, replace: req.replace, dryRun: req.dryRun });
        },

        async updateExtension(req) {
            const paths = req.updateMask?.paths ?? [];
            const x = req.extension;
            if (!x?.id && paths.join() === 'auto_detect') {
                if (!x || x.autoDetect === ExtensionSetting.UNSPECIFIED) {throw new ConnectError('auto_detect must be ON or OFF', Code.InvalidArgument);}
                await skills.setAutoDetect(x.autoDetect === ExtensionSetting.ON);
                return {};
            }
            if (!x?.id && x?.kind === ExtensionKind.MCP_SERVER) {return mcp.update(req, undefined);}
            if (!x?.id && x?.kind === ExtensionKind.LLM_TOOL) {return llmTools.update(req);}
            const kind = x?.id ? parseId(x.id).kind : undefined;
            if (kind === ExtensionKind.LLM_TOOL) {return llmTools.update(req);}
            if (kind === ExtensionKind.PROVIDER) {return { extension: await providers.update(req, parseId(x!.id).key) };}
            if (kind === ExtensionKind.MCP_SERVER) {return mcp.update(req, parseId(x!.id).key);}
            if (kind === ExtensionKind.PROMPT) {throw new ConnectError('built-in prompts are read-only', Code.InvalidArgument);}
            if (kind === undefined || !isOwn(kind)) {return plugins.updateExtension(req);}
            if (kind === ExtensionKind.SKILL_FOLDER) {throw new ConnectError('a skill folder has nothing to update; delete it and add another', Code.InvalidArgument);}
            if (!paths.length) {throw new ConnectError('update_mask is required', Code.InvalidArgument);}
            const bad = paths.find(p => !SKILL_PATHS.includes(p));
            if (bad) {throw new ConnectError(`cannot update ${bad} of a skill`, Code.InvalidArgument);}
            if (paths.includes('repo_setting') && !req.repoId) {throw new ConnectError('repo_id is required for repo_setting', Code.InvalidArgument);}
            const name = parseId(x!.id).key;
            let extension: Extension | undefined;
            if (paths.includes('global_setting')) {extension = await skills.setOff('', name, x!.globalSetting === ExtensionSetting.OFF);}
            if (paths.includes('repo_setting')) {extension = await skills.setOff(req.repoId, name, x!.repoSetting === ExtensionSetting.OFF);}
            if (req.repoId && !paths.includes('repo_setting')) {extension = (await skills.get(req.repoId, name, '')).extension;}
            if (extension) {extension.body = ''; extension.relativePath = '';}
            return { extension };
        },

        async deleteExtension(req) {
            const { kind, key } = parseId(req.id);
            if (kind === ExtensionKind.SKILL) {await skills.delete(req.repoId, key); return {};}
            if (kind === ExtensionKind.SKILL_FOLDER) {await skills.removeFolder(req.repoId, key); return {};}
            if (kind === ExtensionKind.MCP_SERVER) {await mcp.delete(req.repoId, key); return {};}
            if (kind === ExtensionKind.PROMPT) {throw new ConnectError('built-in prompts are read-only', Code.InvalidArgument);}
            if (kind === ExtensionKind.LLM_TOOL) {throw new ConnectError('built-in LLM tools cannot be deleted; turn them off instead', Code.InvalidArgument);}
            if (kind === ExtensionKind.PROVIDER) {throw new ConnectError('agent providers cannot be deleted; turn them off in settings instead', Code.InvalidArgument);}
            return plugins.deleteExtension(req);
        },
    };
}


export function registerExtensionService(router: ConnectRouter, deps: ExtensionServiceDeps): void {
    router.service(ExtensionService, createExtensionService(deps));
}
