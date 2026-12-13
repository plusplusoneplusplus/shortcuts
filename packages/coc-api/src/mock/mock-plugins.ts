import { clone, create } from '@bufbuild/protobuf';
import { Code, ConnectError, type ServiceImpl } from '@connectrpc/connect';
import { PluginScope, PluginSchema, PluginService, PluginSetting, type Plugin } from '../gen/coc/v1/plugin_pb';

/** Overrides as the real store keeps them: plugin id -> on/off, per scope key. */
export interface MockPluginEnablement {
    global: Record<string, boolean>;
    projects: Record<string, Record<string, boolean>>;
    chats: Record<string, Record<string, boolean>>;
}

export function defaultMockPlugins(): { plugins: Plugin[]; enablement: MockPluginEnablement } {
    return {
        plugins: [
            create(PluginSchema, {
                id: 'code-review@claude-plugins', name: 'code-review', marketplace: 'claude-plugins', version: '1.2.0',
                description: 'Review a diff against your repo rules.', providers: ['claude', 'copilot'],
                skills: ['code-review'], commands: ['review'], agents: ['reviewer'],
            }),
            create(PluginSchema, {
                id: 'github-tools@acme-plugins', name: 'github-tools', marketplace: 'acme-plugins', version: '0.4.1',
                description: 'GitHub issues and PRs over MCP.', providers: ['claude'], mcpServers: ['github'],
            }),
        ],
        // github-tools is off everywhere except the CoC project.
        enablement: { global: { 'github-tools@acme-plugins': false }, projects: { 'proj-coc': { 'github-tools@acme-plugins': true } }, chats: {} },
    };
}

const setting = (value: boolean | undefined) => value === undefined ? PluginSetting.UNSPECIFIED : value ? PluginSetting.ON : PluginSetting.OFF;

/** Same rules as the real server: chat beats project beats global; on by default. */
export function createMockPluginService(data: { plugins: Plugin[]; enablement: MockPluginEnablement }): ServiceImpl<typeof PluginService> {
    const { plugins, enablement: e } = data;
    const view = (p: Plugin, projectId: string, chatId: string) => {
        const out = clone(PluginSchema, p);
        const chat = chatId ? e.chats[chatId]?.[p.id] : undefined;
        const project = projectId ? e.projects[projectId]?.[p.id] : undefined;
        out.globalSetting = setting(e.global[p.id]);
        out.projectSetting = setting(project);
        out.chatSetting = setting(chat);
        out.enabled = chat ?? project ?? e.global[p.id] ?? true;
        return out;
    };
    return {
        listPlugins: (req) => ({ plugins: plugins.map(p => view(p, req.projectId, req.chatId)) }),
        setPluginEnabled: (req) => {
            const plugin = plugins.find(p => p.id === req.pluginId);
            if (!plugin) {throw new ConnectError(`plugin ${req.pluginId} not found`, Code.NotFound);}
            if (req.scope === PluginScope.UNSPECIFIED) {throw new ConnectError('scope is required', Code.InvalidArgument);}
            if (req.scope !== PluginScope.GLOBAL && !req.scopeId) {throw new ConnectError('scope_id is required for project and chat scope', Code.InvalidArgument);}
            const all = req.scope === PluginScope.PROJECT ? e.projects : e.chats;
            const map = req.scope === PluginScope.GLOBAL ? e.global : (all[req.scopeId] ??= {});
            if (req.setting === PluginSetting.UNSPECIFIED) {delete map[req.pluginId];} else {map[req.pluginId] = req.setting === PluginSetting.ON;}
            const projectId = req.projectId || (req.scope === PluginScope.PROJECT ? req.scopeId : '');
            const chatId = req.chatId || (req.scope === PluginScope.CHAT ? req.scopeId : '');
            return { plugin: view(plugin, projectId, chatId) };
        },
    };
}
