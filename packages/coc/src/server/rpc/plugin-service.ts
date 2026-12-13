import { create } from '@bufbuild/protobuf';
import { Code, ConnectError, type ConnectRouter, type ServiceImpl } from '@connectrpc/connect';
import { PluginSchema, PluginScope, PluginService, PluginSetting, type Plugin } from '@plusplusoneplusplus/coc-api';
import { loopbackJson } from './loopback';

export interface PluginServiceDeps {
    /** This server's own REST base URL; every call goes through its /api/plugins routes. */
    getLocalBaseUrl: () => string;
}

interface InstalledPluginJson {
    id: string; name: string; marketplace: string; version?: string;
    manifest?: { description?: string; version?: string; providers?: string[]; components?: { skills?: string[]; commands?: string[]; agents?: string[]; mcpServers?: string[] } };
}

interface PluginsJson {
    plugins: InstalledPluginJson[];
    enablement: { global: Record<string, boolean>; projects: Record<string, Record<string, boolean>>; chats: Record<string, Record<string, boolean>> };
}

const setting = (value: boolean | undefined) => value === undefined ? PluginSetting.UNSPECIFIED : value ? PluginSetting.ON : PluginSetting.OFF;

/** A plugin as the app sees it for a project/chat: chat beats project beats global; on by default (PluginService.isEnabled). */
export function toPlugin(p: InstalledPluginJson, enablement: PluginsJson['enablement'], projectId: string, chatId: string): Plugin {
    const chat = chatId ? enablement.chats?.[chatId]?.[p.id] : undefined;
    const project = projectId ? enablement.projects?.[projectId]?.[p.id] : undefined;
    const global = enablement.global?.[p.id];
    const c = p.manifest?.components ?? {};
    return create(PluginSchema, {
        id: p.id, name: p.name, marketplace: p.marketplace, version: p.version ?? p.manifest?.version ?? '',
        description: p.manifest?.description ?? '', providers: p.manifest?.providers ?? [],
        enabled: chat ?? project ?? global ?? true,
        globalSetting: setting(global), projectSetting: setting(project), chatSetting: setting(chat),
        skills: c.skills ?? [], commands: c.commands ?? [], agents: c.agents ?? [], mcpServers: c.mcpServers ?? [],
    });
}

const SCOPES: Partial<Record<PluginScope, string>> = { [PluginScope.GLOBAL]: 'global', [PluginScope.PROJECT]: 'project', [PluginScope.CHAT]: 'chat' };

export function createPluginService(deps: PluginServiceDeps): ServiceImpl<typeof PluginService> {
    const call = <T>(pathname: string, method = 'GET', body?: unknown) => loopbackJson<T>(deps.getLocalBaseUrl(), pathname, method, body);
    return {
        async listPlugins(req) {
            const state = await call<PluginsJson>('/api/plugins');
            return { plugins: state.plugins.map(p => toPlugin(p, state.enablement, req.projectId, req.chatId)) };
        },

        async setPluginEnabled(req) {
            const scope = SCOPES[req.scope];
            if (!scope) {throw new ConnectError('scope is required', Code.InvalidArgument);}
            if (scope !== 'global' && !req.scopeId) {throw new ConnectError('scope_id is required for project and chat scope', Code.InvalidArgument);}
            await call(`/api/plugins/${encodeURIComponent(req.pluginId)}/enabled`, 'PUT', {
                scope, enabled: req.setting === PluginSetting.UNSPECIFIED ? null : req.setting === PluginSetting.ON,
                ...(scope !== 'global' ? { key: req.scopeId } : {}),
            });
            const state = await call<PluginsJson>('/api/plugins');
            const plugin = state.plugins.find(p => p.id === req.pluginId);
            if (!plugin) {throw new ConnectError(`plugin ${req.pluginId} not found`, Code.NotFound);}
            const projectId = req.projectId || (scope === 'project' ? req.scopeId : '');
            const chatId = req.chatId || (scope === 'chat' ? req.scopeId : '');
            return { plugin: toPlugin(plugin, state.enablement, projectId, chatId) };
        },
    };
}

export function registerPluginService(router: ConnectRouter, deps: PluginServiceDeps): void {
    router.service(PluginService, createPluginService(deps));
}
