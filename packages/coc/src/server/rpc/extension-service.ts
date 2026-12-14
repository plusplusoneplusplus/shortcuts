/**
 * ExtensionService: installed agent plugins and their marketplaces, straight
 * over the plugin store (`plugins/`). Off (FailedPrecondition) while the
 * `plugins.enabled` flag is off.
 */

import { create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type ConnectRouter, type ServiceImpl } from '@connectrpc/connect';
import { ExtensionKind, ExtensionSchema, ExtensionService, ExtensionSetting, type Extension } from '@plusplusoneplusplus/coc-api';
import { AccountNotSignedInError } from '../accounts/accounts-service';
import {
    getPluginService, PluginInputError, PluginNotFoundError, PluginSourceAccessError,
    type EnablementScope, type InstalledPlugin, type MarketplaceEntry, type MarketplaceRecord, type PluginService as PluginStore,
} from '../plugins';

export interface ExtensionServiceDeps {
    dataDir: string;
    /** The `plugins.enabled` flag. */
    isEnabled: () => boolean;
    /** Tests inject a store; otherwise the shared one for dataDir. */
    store?: PluginStore;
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

function parseId(id: string): { kind: ExtensionKind; key: string } {
    const at = id.indexOf(':');
    const prefix = at > 0 ? id.slice(0, at) : '';
    const key = id.slice(at + 1);
    if (prefix === 'plugin' && key) {return { kind: ExtensionKind.PLUGIN, key };}
    if (prefix === 'marketplace' && key) {return { kind: ExtensionKind.MARKETPLACE, key };}
    throw new ConnectError(`not an extension id: ${id}`, Code.InvalidArgument);
}

function pluginSource(p: InstalledPlugin): string {
    const s = p.source;
    if (s.kind === 'github') {return `${s.owner}/${s.repo}${s.path ? `/${s.path}` : ''}`;}
    if (s.kind === 'local') {return s.path;}
    return p.marketplace;
}

/** An installed plugin for a project/chat: chat beats project beats global; on by default. */
export function pluginExtension(p: InstalledPlugin, e: Enablement, projectId: string, chatId: string): Extension {
    const chat = chatId ? e.chats?.[chatId]?.[p.id] : undefined;
    const project = projectId ? e.projects?.[projectId]?.[p.id] : undefined;
    const global = e.global?.[p.id];
    const c = p.manifest.components;
    return create(ExtensionSchema, {
        id: pluginExtensionId(p.id), kind: ExtensionKind.PLUGIN, name: p.name, marketplace: p.marketplace,
        description: p.manifest.description ?? '', version: p.version ?? p.manifest.version ?? ('sha' in p.source ? p.source.sha.slice(0, 7) : ''),
        source: pluginSource(p), installed: true, supported: true, updatedAt: time(p.updatedAt),
        providers: [...p.manifest.providers], enabled: chat ?? project ?? global ?? true,
        globalSetting: setting(global), projectSetting: setting(project), chatSetting: setting(chat),
        skills: c.skills, commands: c.commands, agents: c.agents, mcpServers: c.mcpServers, hooks: c.hooks, lspServers: c.lspServers, programs: c.bin,
        updateVersion: p.update ? (p.update.version ?? p.update.sha?.slice(0, 7) ?? 'new') : '',
        updateNeedsConfirm: p.update?.needsConfirm === true,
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

function catalogExtension(entry: CatalogEntry): Extension {
    return create(ExtensionSchema, {
        id: pluginExtensionId(entry.id), kind: ExtensionKind.PLUGIN, name: entry.name, marketplace: entry.marketplace,
        description: entry.description ?? '', version: entry.version ?? '', category: entry.category ?? '',
        source: entry.marketplace, installed: false, supported: entry.supported,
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
        const plugin = (await s.list()).find(p => p.id === id);
        if (!plugin) {throw new ConnectError(`plugin ${id} not found`, Code.NotFound);}
        return pluginExtension(plugin, await s.enablement(), projectId, chatId);
    };
    const marketplaceView = async (s: PluginStore, name: string) => {
        const m = (await s.listMarketplaces()).find(x => x.name === name);
        if (!m) {throw new ConnectError(`marketplace ${name} not found`, Code.NotFound);}
        return marketplaceExtension(m);
    };

    return {
        listExtensions: guarded(async (s, req) => {
            const kinds = req.kinds.length ? req.kinds : KINDS;
            if (req.checkUpdates) {await s.checkUpdates();}
            const extensions: Extension[] = [];
            if (kinds.includes(ExtensionKind.PLUGIN)) {
                const enablement = await s.enablement();
                extensions.push(...(await s.list()).map(p => pluginExtension(p, enablement, req.projectId, req.chatId)));
                if (req.available) {extensions.push(...(await s.browse()).filter(e => !e.installed).map(catalogExtension));}
            }
            if (kinds.includes(ExtensionKind.MARKETPLACE)) {extensions.push(...(await s.listMarketplaces()).map(marketplaceExtension));}
            return { extensions, autoUpdate: (await s.settings()).autoUpdate };
        }),

        getExtension: guarded(async (s, req) => {
            const { kind, key } = parseId(req.id);
            return { extension: kind === ExtensionKind.PLUGIN ? await pluginView(s, key, req.projectId, req.chatId) : await marketplaceView(s, key) };
        }),

        installExtension: guarded(async (s, req) => {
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

        updateExtension: guarded(async (s, req) => {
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
            for (const path of paths) {
                const scope = PLUGIN_PATHS[path];
                const value = scope === 'global' ? x.globalSetting : scope === 'project' ? x.projectSetting : x.chatSetting;
                await s.setEnabled(key, scope, fromSetting(value), scope === 'project' ? req.projectId : scope === 'chat' ? req.chatId : undefined);
            }
            return { extension: await pluginView(s, key, req.projectId, req.chatId) };
        }),

        deleteExtension: guarded(async (s, req) => {
            const { kind, key } = parseId(req.id);
            if (kind === ExtensionKind.PLUGIN) {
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
}

export function registerExtensionService(router: ConnectRouter, deps: ExtensionServiceDeps): void {
    router.service(ExtensionService, createExtensionService(deps));
}
