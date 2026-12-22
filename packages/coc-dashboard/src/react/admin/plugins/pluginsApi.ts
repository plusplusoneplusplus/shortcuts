/**
 * Plugins over ExtensionService (plugins and marketplaces), aimed at the same server, through the same fetch, as the
 * `CocClient` the caller holds. `list(context)` reports enablement only for the global scope and the given
 * project/chat, which is all the pages read.
 */

import { Code, ConnectError, type Client } from '@connectrpc/connect';
import { ExtensionKind, ExtensionService, ExtensionSetting, type Extension } from '@plusplusoneplusplus/coc-api';
import type { CocClient } from '../../api/coc-client';
import { createRpcClient } from '../../api/rpc';
import { backgroundReadsReady } from '../../api/backgroundReads';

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
    /** `plugin@marketplace`. */
    id: string;
    name: string;
    marketplace: string;
    version?: string;
    displayName?: string;
    description?: string;
    author?: string;
    category?: string;
    homepage?: string;
    providers: string[];
    components: PluginComponentsView;
    update?: { version?: string; needsConfirm?: boolean };
}

export interface MarketplaceView {
    name: string;
    description?: string;
    /** "owner/repo#ref" or a folder. */
    source: string;
    fetchedAt?: string;
    fetchedWith?: string;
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
    displayName?: string;
    author?: string;
    homepage?: string;
    installed: boolean;
    supported: boolean;
}

/** A plugin's details page: a catalog entry's contents are read from its source, without installing it. */
export type PluginDetailsView = CatalogEntryView & { components: PluginComponentsView };

export interface PluginsEnablement {
    global: Record<string, boolean>;
    projects: Record<string, Record<string, boolean>>;
    chats: Record<string, Record<string, boolean>>;
}

export interface PluginsState {
    plugins: InstalledPluginView[];
    marketplaces: MarketplaceView[];
    enablement: PluginsEnablement;
    settings: { autoUpdate: boolean };
}

export type PluginScopeName = 'global' | 'project' | 'chat';

const pluginKey = (id: string) => id.replace(/^plugin:/, '');
const flag = (s: ExtensionSetting): boolean | undefined => s === ExtensionSetting.ON ? true : s === ExtensionSetting.OFF ? false : undefined;
const toSetting = (on: boolean | null): ExtensionSetting => on === null ? ExtensionSetting.UNSPECIFIED : on ? ExtensionSetting.ON : ExtensionSetting.OFF;
const SCOPE_PATH: Record<PluginScopeName, string> = { global: 'global_setting', project: 'project_setting', chat: 'chat_setting' };

const toComponents = (x: Extension): PluginComponentsView =>
    ({ skills: x.skills, agents: x.agents, commands: x.commands, mcpServers: x.mcpServers, hooks: x.hooks, lspServers: x.lspServers, bin: x.programs });

/** Display fields, left out when empty. Only https links are kept: they come from third-party catalogs. */
function toDisplay(x: Extension) {
    return {
        ...(x.displayName ? { displayName: x.displayName } : {}), ...(x.author ? { author: x.author } : {}),
        ...(x.category ? { category: x.category } : {}), ...(/^https:\/\//i.test(x.homepage) ? { homepage: x.homepage } : {}),
    };
}

function toInstalled(x: Extension): InstalledPluginView {
    return {
        id: pluginKey(x.id), name: x.name, marketplace: x.marketplace, providers: x.providers,
        ...(x.version ? { version: x.version } : {}), ...(x.description ? { description: x.description } : {}),
        ...toDisplay(x), components: toComponents(x),
        ...(x.updateVersion ? { update: { version: x.updateVersion, needsConfirm: x.updateNeedsConfirm } } : {}),
    };
}

function toMarketplace(x: Extension): MarketplaceView {
    const auto = flag(x.autoUpdate);
    return {
        name: x.name, source: x.source, plugins: x.pluginCount,
        ...(x.description ? { description: x.description } : {}),
        ...(x.updatedAt ? { fetchedAt: new Date(Number(x.updatedAt.seconds) * 1000).toISOString() } : {}),
        ...(x.fetchedWith ? { fetchedWith: x.fetchedWith } : {}),
        ...(auto !== undefined ? { autoUpdate: auto } : {}),
    };
}

function toCatalog(x: Extension): CatalogEntryView {
    return {
        id: pluginKey(x.id), name: x.name, marketplace: x.marketplace, installed: x.installed, supported: x.supported,
        ...(x.description ? { description: x.description } : {}), ...(x.version ? { version: x.version } : {}),
        ...toDisplay(x),
    };
}

/** True when the server has plugins turned off (or predates ExtensionService). */
export function isPluginsOff(error: unknown): boolean {
    const e = ConnectError.from(error);
    return e.code === Code.Unimplemented || e.code === Code.NotFound && /404/.test(e.rawMessage)
        || e.code === Code.FailedPrecondition && /plugins are turned off/.test(e.rawMessage);
}

export function pluginsApi(client: Pick<CocClient, 'options'>) {
    // Built on first call: callers (and test doubles of the client) may not
    // carry `options` until a request is actually made.
    let cached: Client<typeof ExtensionService> | undefined;
    const rpcClient = () => {
        if (!cached) {
            const { baseUrl, apiBasePath, fetch } = client.options;
            cached = createRpcClient(ExtensionService, { apiBase: `${baseUrl ?? ''}${apiBasePath ?? '/api'}`, fetch });
        }
        return cached;
    };
    const rpc = new Proxy({} as ReturnType<typeof rpcClient>, {
        get: (_target, prop) => Reflect.get(rpcClient(), prop),
    });
    return {
        async list(context: { projectId?: string; chatId?: string } = {}): Promise<PluginsState> {
            await backgroundReadsReady();
            const service = rpcClient();
            const [installed, markets] = await Promise.all([
                service.listExtensions({ kinds: [ExtensionKind.PLUGIN], projectId: context.projectId ?? '', chatId: context.chatId ?? '' }),
                service.listExtensions({ kinds: [ExtensionKind.MARKETPLACE] }),
            ]);
            const enablement: PluginsEnablement = { global: {}, projects: {}, chats: {} };
            for (const x of installed.extensions) {
                const id = pluginKey(x.id);
                const global = flag(x.globalSetting);
                const project = flag(x.projectSetting);
                const chat = flag(x.chatSetting);
                if (global !== undefined) {enablement.global[id] = global;}
                if (context.projectId && project !== undefined) {(enablement.projects[context.projectId] ??= {})[id] = project;}
                if (context.chatId && chat !== undefined) {(enablement.chats[context.chatId] ??= {})[id] = chat;}
            }
            return {
                plugins: installed.extensions.map(toInstalled),
                marketplaces: markets.extensions.map(toMarketplace),
                enablement,
                settings: { autoUpdate: installed.autoUpdate },
            };
        },
        /** Every catalog entry, installed or not. */
        async catalog(): Promise<{ plugins: CatalogEntryView[] }> {
            const { extensions } = await rpc.listExtensions({ kinds: [ExtensionKind.PLUGIN], available: true });
            return { plugins: extensions.map(toCatalog) };
        },
        async details(id: string): Promise<PluginDetailsView> {
            const x = (await rpc.getExtension({ id: `plugin:${id}` })).extension!;
            return { ...toCatalog(x), components: toComponents(x) };
        },
        async addMarketplace(source: string): Promise<MarketplaceView> {
            return toMarketplace((await rpc.installExtension({ kind: ExtensionKind.MARKETPLACE, source })).extension!);
        },
        async refreshMarketplace(name: string): Promise<MarketplaceView> {
            return toMarketplace((await rpc.installExtension({ kind: ExtensionKind.MARKETPLACE, source: name })).extension!);
        },
        async setMarketplaceAutoUpdate(name: string, autoUpdate: boolean): Promise<void> {
            await rpc.updateExtension({ extension: { id: `marketplace:${name}`, autoUpdate: toSetting(autoUpdate) }, updateMask: { paths: ['auto_update'] } });
        },
        async removeMarketplace(name: string, force = false): Promise<void> {
            await rpc.deleteExtension({ id: `marketplace:${name}`, force });
        },
        async install(spec: string): Promise<InstalledPluginView> {
            return toInstalled((await rpc.installExtension({ kind: ExtensionKind.PLUGIN, source: spec })).extension!);
        },
        /** Looks for updates; returns the plugins with one waiting. */
        async checkUpdates(): Promise<{ results: InstalledPluginView[] }> {
            const { extensions } = await rpc.listExtensions({ kinds: [ExtensionKind.PLUGIN], checkUpdates: true });
            return { results: extensions.filter(x => x.updateVersion).map(toInstalled) };
        },
        async update(id: string): Promise<InstalledPluginView> {
            return toInstalled((await rpc.installExtension({ kind: ExtensionKind.PLUGIN, source: id })).extension!);
        },
        async setAutoUpdate(autoUpdate: boolean): Promise<void> {
            await rpc.updateExtension({ extension: { autoUpdate: toSetting(autoUpdate) }, updateMask: { paths: ['auto_update'] } });
        },
        /** `enabled: null` clears the scope's setting; `key` is the project or chat id. */
        async setEnabled(id: string, scope: PluginScopeName, enabled: boolean | null, key?: string, projectId?: string): Promise<void> {
            const value = toSetting(enabled);
            await rpc.updateExtension({
                extension: { id: `plugin:${id}`, globalSetting: value, projectSetting: value, chatSetting: value },
                updateMask: { paths: [SCOPE_PATH[scope]] },
                projectId: scope === 'project' ? key ?? '' : projectId ?? '', chatId: scope === 'chat' ? key ?? '' : '',
            });
        },
        async remove(id: string): Promise<void> {
            await rpc.deleteExtension({ id: `plugin:${id}` });
        },
    };
}

export type PluginsApi = ReturnType<typeof pluginsApi>;
