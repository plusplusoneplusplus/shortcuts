import { clone, create, type MessageInitShape } from '@bufbuild/protobuf';
import { Code, ConnectError, type ServiceImpl } from '@connectrpc/connect';
import { ExtensionKind, ExtensionSchema, ExtensionService, ExtensionSetting, type Extension } from '../gen/coc/v1/extension_pb';
import { isSkillId, isSkillKind, type MockSkillExtensions } from './mock-skills';
import { createMockMcp, defaultMockMcp, isMcpId, type MockMcpExtensions } from './mock-mcp';
import { createMockPrompts, isPromptId, type MockPromptExtensions } from './mock-prompts';
import { createMockLanguageServers } from './mock-language-servers';
import { createMockLlmTools, isLlmToolId, type MockLlmToolExtensions } from './mock-llm-tools';
import { createMockMcpAuth } from './mock-mcp-auth';

/** Overrides as the real store keeps them: plugin id -> on/off, per scope key. */
export interface MockPluginEnablement {
    global: Record<string, boolean>;
    projects: Record<string, Record<string, boolean>>;
    chats: Record<string, Record<string, boolean>>;
}

export interface MockExtensions {
    /** Installed plugins and marketplaces. */
    extensions: Extension[];
    /** Catalog entries not installed yet. */
    catalog: Extension[];
    enablement: MockPluginEnablement;
    autoUpdate: boolean;
}

const plugin = (init: MessageInitShape<typeof ExtensionSchema> & { name: string; marketplace: string }) => create(ExtensionSchema, {
    id: `plugin:${init.name}@${init.marketplace}`, kind: ExtensionKind.PLUGIN, installed: true, supported: true,
    source: init.marketplace, ...init,
});

export function defaultMockExtensions(): MockExtensions {
    return {
        extensions: [
            plugin({
                name: 'code-review', marketplace: 'claude-plugins', version: '1.2.0',
                description: 'Review a diff against your repo rules.', providers: ['claude', 'copilot'],
                skills: ['code-review'], commands: ['review'], agents: ['reviewer'],
            }),
            plugin({
                name: 'github-tools', marketplace: 'acme-plugins', version: '0.4.1',
                description: 'GitHub issues and PRs over MCP.', providers: ['claude'], mcpServers: ['github'],
                updateVersion: '0.5.0', updateNeedsConfirm: true,
            }),
            create(ExtensionSchema, {
                id: 'marketplace:claude-plugins', kind: ExtensionKind.MARKETPLACE, name: 'claude-plugins', installed: true, supported: true,
                source: 'anthropics/claude-plugins', description: 'Official plugins.', pluginCount: 3,
            }),
            create(ExtensionSchema, {
                id: 'marketplace:acme-plugins', kind: ExtensionKind.MARKETPLACE, name: 'acme-plugins', installed: true, supported: true,
                source: 'acme/plugins', pluginCount: 1, autoUpdate: ExtensionSetting.OFF,
            }),
        ],
        catalog: [
            plugin({ name: 'docs-writer', marketplace: 'claude-plugins', installed: false, description: 'Write and update docs.', category: 'writing', author: 'Acme', homepage: 'https://github.com/acme/docs-writer', skills: ['docs'], hooks: true }),
            plugin({ name: 'lsp-pack', marketplace: 'claude-plugins', installed: false, supported: false, description: 'Language servers.' }),
        ],
        // github-tools is off everywhere except the CoC project.
        enablement: { global: { 'github-tools@acme-plugins': false }, projects: { 'proj-coc': { 'github-tools@acme-plugins': true } }, chats: {} },
        autoUpdate: true,
    };
}

const setting = (value: boolean | undefined) => value === undefined ? ExtensionSetting.UNSPECIFIED : value ? ExtensionSetting.ON : ExtensionSetting.OFF;
const pluginKey = (id: string) => id.replace(/^plugin:/, '');
const KINDS: Record<string, ExtensionKind> = { plugin: ExtensionKind.PLUGIN, marketplace: ExtensionKind.MARKETPLACE };
const SETTING_PATHS = ['global_setting', 'project_setting', 'chat_setting', 'auto_update'];

/** Same rules as the real server: chat beats project beats global; on by default. */
export function createMockExtensionService(
    data: MockExtensions, skills: MockSkillExtensions, mcp: MockMcpExtensions = createMockMcp(defaultMockMcp()),
    prompts: MockPromptExtensions = createMockPrompts(),
    llmTools: MockLlmToolExtensions = createMockLlmTools(),
): Omit<ServiceImpl<typeof ExtensionService>, 'queryModel'> {
    const e = data.enablement;
    const view = (x: Extension, projectId: string, chatId: string) => {
        const out = clone(ExtensionSchema, x);
        if (x.kind !== ExtensionKind.PLUGIN || !x.installed) {return out;}
        const key = pluginKey(x.id);
        const chat = chatId ? e.chats[chatId]?.[key] : undefined;
        const project = projectId ? e.projects[projectId]?.[key] : undefined;
        out.globalSetting = setting(e.global[key]);
        out.projectSetting = setting(project);
        out.chatSetting = setting(chat);
        out.enabled = chat ?? project ?? e.global[key] ?? true;
        return out;
    };
    const find = (id: string) => {
        const found = data.extensions.find(x => x.id === id);
        if (!found) {throw new ConnectError(`extension ${id} not found`, Code.NotFound);}
        return found;
    };
    const apply = (map: Record<string, boolean>, key: string, value: ExtensionSetting) => {
        if (value === ExtensionSetting.UNSPECIFIED) {delete map[key];} else {map[key] = value === ExtensionSetting.ON;}
    };
    return {
        ...createMockMcpAuth(),
        ...createMockLanguageServers(),
        listExtensions: (req) => {
            const kinds = req.kinds.length ? req.kinds : [ExtensionKind.PLUGIN, ExtensionKind.MARKETPLACE];
            if (kinds.includes(ExtensionKind.MCP_SERVER)) {return mcp.list(req);}
            // Canvas extensions are off in the mock.
            if (kinds.includes(ExtensionKind.CANVAS_EXTENSION)) {return { extensions: [], autoUpdate: false };}
            if (kinds.includes(ExtensionKind.PROMPT)) {
                if (kinds.length > 1) {throw new ConnectError('list prompts on their own', Code.InvalidArgument);}
                return { extensions: prompts.list(), autoUpdate: false };
            }
            if (kinds.includes(ExtensionKind.LLM_TOOL)) {
                if (kinds.length > 1) {throw new ConnectError('list LLM tools on their own', Code.InvalidArgument);}
                return llmTools.list(req);
            }
            const all = [...data.extensions, ...(req.available ? data.catalog : [])];
            const wanted = all.filter(x => kinds.includes(x.kind));
            return {
                extensions: [...wanted.map(x => view(x, req.projectId, req.chatId)), ...skills.list(req)],
                autoUpdate: data.autoUpdate, autoDetect: skills.autoDetect,
            };
        },
        getExtension: (req) => isLlmToolId(req.id) ? { extension: llmTools.get(req.repoId, req.id) } : isPromptId(req.id) ? { extension: prompts.get(req.id) } : isMcpId(req.id) ? mcp.get(req) : isSkillId(req.id) ? skills.get(req)
            : ({ extension: view(data.catalog.find(x => x.id === req.id) ?? find(req.id), req.projectId, req.chatId) }),
        installExtension: (req) => {
            if (req.kind === ExtensionKind.MCP_SERVER) {return mcp.install(req);}
            if (req.kind === ExtensionKind.PROMPT) {throw new ConnectError('built-in prompts are not installed', Code.InvalidArgument);}
            if (req.kind === ExtensionKind.LLM_TOOL) {throw new ConnectError('LLM tools are built in', Code.InvalidArgument);}
            if (isSkillKind(req.kind)) {return skills.install(req);}
            const source = req.source.trim();
            if (!source) {throw new ConnectError('source is required', Code.InvalidArgument);}
            if (req.kind === ExtensionKind.PLUGIN) {
                const entry = data.catalog.find(x => pluginKey(x.id) === source);
                const existing = data.extensions.find(x => pluginKey(x.id) === source);
                if (existing) {
                    if (existing.updateVersion) {existing.version = existing.updateVersion;}
                    existing.updateVersion = ''; existing.updateNeedsConfirm = false;
                    return { extension: view(existing, '', '') };
                }
                if (!entry) {throw new ConnectError(`no plugin ${source} in any marketplace`, Code.NotFound);}
                if (!entry.supported) {throw new ConnectError(`${source} has nothing Claude, Copilot or Codex can load`, Code.FailedPrecondition);}
                data.catalog = data.catalog.filter(x => x !== entry);
                const installed = clone(ExtensionSchema, entry);
                installed.installed = true; installed.version ||= '1.0.0';
                data.extensions.push(installed);
                return { extension: view(installed, '', '') };
            }
            if (req.kind === ExtensionKind.MARKETPLACE) {
                const name = source.split('/').pop()!.replace(/\.git$/, '');
                const existing = data.extensions.find(x => x.id === `marketplace:${name}`);
                if (existing) {return { extension: clone(ExtensionSchema, existing) };}
                const added = create(ExtensionSchema, { id: `marketplace:${name}`, kind: ExtensionKind.MARKETPLACE, name, source, installed: true, supported: true });
                data.extensions.push(added);
                return { extension: clone(ExtensionSchema, added) };
            }
            throw new ConnectError('kind is required', Code.InvalidArgument);
        },
        updateExtension: (req) => {
            const paths = req.updateMask?.paths ?? [];
            if (!paths.length) {throw new ConnectError('update_mask is required', Code.InvalidArgument);}
            if (req.extension && isPromptId(req.extension.id)) {throw new ConnectError('built-in prompts are read-only', Code.InvalidArgument);}
            if (req.extension && (isLlmToolId(req.extension.id) || (!req.extension.id && req.extension.kind === ExtensionKind.LLM_TOOL))) {return llmTools.update(req);}
            if (req.extension && (isMcpId(req.extension.id) || (!req.extension.id && req.extension.kind === ExtensionKind.MCP_SERVER))) {return mcp.update(req);}
            if (req.extension && (isSkillId(req.extension.id) || (!req.extension.id && paths.join() === 'auto_detect'))) {return skills.update(req);}
            const bad = paths.find(p => !SETTING_PATHS.includes(p));
            if (bad) {throw new ConnectError(`cannot update ${bad}`, Code.InvalidArgument);}
            const x = req.extension;
            if (!x?.id) {
                if (paths.join() !== 'auto_update' || x?.autoUpdate === undefined || x.autoUpdate === ExtensionSetting.UNSPECIFIED) {
                    throw new ConnectError('without an id only auto_update (ON or OFF) can be set', Code.InvalidArgument);
                }
                data.autoUpdate = x.autoUpdate === ExtensionSetting.ON;
                return {};
            }
            const target = find(x.id);
            const kind = KINDS[x.id.split(':')[0]];
            for (const path of paths) {
                if (path === 'auto_update') {
                    if (kind !== ExtensionKind.MARKETPLACE) {throw new ConnectError('auto_update is for marketplaces', Code.InvalidArgument);}
                    target.autoUpdate = x.autoUpdate;
                    continue;
                }
                if (kind !== ExtensionKind.PLUGIN) {throw new ConnectError(`${path} is for plugins`, Code.InvalidArgument);}
                const key = pluginKey(x.id);
                if (path === 'global_setting') {apply(e.global, key, x.globalSetting);}
                if (path === 'project_setting') {
                    if (!req.projectId) {throw new ConnectError('project_id is required for project_setting', Code.InvalidArgument);}
                    apply(e.projects[req.projectId] ??= {}, key, x.projectSetting);
                }
                if (path === 'chat_setting') {
                    if (!req.chatId) {throw new ConnectError('chat_id is required for chat_setting', Code.InvalidArgument);}
                    apply(e.chats[req.chatId] ??= {}, key, x.chatSetting);
                }
            }
            return { extension: view(target, req.projectId, req.chatId) };
        },
        deleteExtension: (req) => {
            if (isMcpId(req.id)) {return mcp.delete(req.id, req.repoId);}
            if (isPromptId(req.id)) {throw new ConnectError('built-in prompts are read-only', Code.InvalidArgument);}
            if (isLlmToolId(req.id)) {throw new ConnectError('LLM tools are built in; turn one off instead', Code.InvalidArgument);}
            if (isSkillId(req.id)) {return skills.delete(req.id, req.repoId);}
            const target = find(req.id);
            if (target.kind === ExtensionKind.MARKETPLACE) {
                const plugins = data.extensions.filter(x => x.kind === ExtensionKind.PLUGIN && x.marketplace === target.name);
                if (plugins.length && !req.force) {throw new ConnectError(`${target.name} has installed plugins; pass force to remove them too`, Code.FailedPrecondition);}
                data.extensions = data.extensions.filter(x => !plugins.includes(x));
            }
            data.extensions = data.extensions.filter(x => x !== target);
            return {};
        },
    };
}
