import { clone, create, type MessageInitShape } from '@bufbuild/protobuf';
import { Code, ConnectError } from '@connectrpc/connect';
import {
    ExtensionKind, ExtensionSchema, McpPolicySchema, type Extension, type GetExtensionRequest, type InstallExtensionRequest,
    type ListExtensionsRequest, type ListExtensionsResponseSchema, type McpPolicy, type UpdateExtensionRequest,
} from '../gen/coc/v1/extension_pb';

/** MCP servers: the global config's and each repo's own, plus each repo's policy. */
export interface MockMcp {
    global: Extension[];
    repos: Record<string, Extension[]>;
    policies: Record<string, McpPolicy>;
}

const server = (name: string, source: 'global' | 'workspace', mcp: MessageInitShape<typeof ExtensionSchema>['mcp'], description = '') => create(ExtensionSchema, {
    id: `mcp:${name}`, kind: ExtensionKind.MCP_SERVER, name, description, installed: true, supported: true, enabled: true, source,
    mcp: { toolScope: 'all', effective: true, status: 'ok', ...mcp, source },
});

export function defaultMockMcp(): MockMcp {
    return {
        global: [
            server('github', 'global', { transport: 'http', url: 'https://api.example.com/mcp', authStatus: 'authenticated' }, 'GitHub issues and PRs'),
        ],
        repos: {
            'repo-shortcuts': [server('playwright', 'workspace', { transport: 'stdio', command: 'npx', args: ['@playwright/mcp'] }, 'Browser automation')],
        },
        policies: {},
    };
}

export const isMcpId = (id: string) => id.startsWith('mcp:');

export function createMockMcp(data: MockMcp) {
    const needRepo = (repoId: string) => {
        if (!repoId) {throw new ConnectError('repo_id is required for MCP servers', Code.InvalidArgument);}
    };
    const policy = (repoId: string) => data.policies[repoId] ?? create(McpPolicySchema);
    const own = (repoId: string) => (data.repos[repoId] ??= []);
    const visible = (repoId: string) => {
        const mine = own(repoId);
        const p = policy(repoId);
        const names = new Set(mine.map(s => s.name));
        return [...data.global.filter(s => !names.has(s.name)), ...mine].map(s => {
            const out = clone(ExtensionSchema, s);
            out.enabled = !p.serversRestricted || p.enabledServers.includes(s.name);
            if (out.mcp) {out.mcp.status = out.enabled ? out.mcp.status : 'off';}
            return out;
        });
    };
    const locate = (repoId: string, name: string) => {
        for (const list of [own(repoId), data.global]) {
            const at = list.findIndex(s => s.name === name);
            if (at >= 0) {return { list, at };}
        }
        throw new ConnectError(`MCP server ${name} not found`, Code.NotFound);
    };
    return {
        list(req: ListExtensionsRequest): MessageInitShape<typeof ListExtensionsResponseSchema> {
            needRepo(req.repoId);
            const extensions = visible(req.repoId);
            if (req.discoverTools) {
                for (const x of extensions) {
                    if (x.enabled && x.mcp) {
                        x.mcp.discoveryStatus = 'ok';
                        x.mcp.tools = [{ $typeName: 'coc.v1.McpTool', name: `${x.name}_search`, description: `Search ${x.name}` }];
                    }
                }
            }
            const section = (scope: string, configPath: string, servers: Extension[]) => ({ scope, configPath, fileExists: true, success: true, servers });
            return {
                extensions,
                mcpPolicy: policy(req.repoId),
                mcpSources: [
                    section('global', '~/.copilot/mcp-config.json', data.global),
                    section('workspace', '.vscode/mcp.json', own(req.repoId)),
                ],
            };
        },
        get(req: GetExtensionRequest) {
            needRepo(req.repoId);
            const { list, at } = locate(req.repoId, req.id.slice(4));
            const out = clone(ExtensionSchema, list[at]);
            if (out.mcp) {out.mcp.envKeys = Object.keys(out.mcp.env); out.mcp.env = {};}
            return { extension: out };
        },
        install(req: InstallExtensionRequest) {
            needRepo(req.repoId);
            const x = req.extension;
            if (!x?.name || !x.mcp) {throw new ConnectError('extension with name and mcp is required', Code.InvalidArgument);}
            if (visible(req.repoId).some(s => s.name === x.name)) {throw new ConnectError(`Server "${x.name}" already exists`, Code.AlreadyExists);}
            const scope = x.mcp.source === 'global' ? 'global' : 'workspace';
            const added = server(x.name, scope, { ...x.mcp, $typeName: undefined } as never, x.description);
            (scope === 'global' ? data.global : own(req.repoId)).push(added);
            return { extension: clone(ExtensionSchema, added) };
        },
        update(req: UpdateExtensionRequest) {
            needRepo(req.repoId);
            const paths = req.updateMask?.paths ?? [];
            const x = req.extension!;
            if (!x.id) {
                const p = clone(McpPolicySchema, policy(req.repoId));
                if (paths.includes('mcp_policy.enabled_servers')) {
                    p.serversRestricted = !!x.mcpPolicy?.serversRestricted;
                    p.enabledServers = p.serversRestricted ? [...x.mcpPolicy!.enabledServers] : [];
                }
                if (paths.includes('mcp_policy.enabled_tools')) {
                    p.toolsRestricted = !!x.mcpPolicy?.toolsRestricted;
                    p.enabledTools = p.toolsRestricted ? { ...x.mcpPolicy!.enabledTools } : {};
                }
                data.policies[req.repoId] = p;
                return { extension: create(ExtensionSchema, { kind: ExtensionKind.MCP_SERVER, mcpPolicy: p }) };
            }
            const name = x.id.slice(4);
            const { list, at } = locate(req.repoId, name);
            const s = clone(ExtensionSchema, list[at]);
            if (paths.includes('description')) {s.description = x.description;}
            if (s.mcp && x.mcp) {
                if (paths.includes('mcp.args')) {s.mcp.args = [...x.mcp.args];}
                if (paths.includes('mcp.env')) {s.mcp.env = { ...x.mcp.env };}
                if (paths.includes('mcp.tool_scope')) {s.mcp.toolScope = x.mcp.toolScope;}
            }
            list.splice(at, 1);
            const target = paths.includes('mcp.source') && x.mcp?.source === 'global' ? data.global
                : paths.includes('mcp.source') ? own(req.repoId) : list;
            if (s.mcp && paths.includes('mcp.source')) {s.mcp.source = x.mcp?.source ?? s.mcp.source; s.source = s.mcp.source;}
            target.push(s);
            return this.get({ id: x.id, repoId: req.repoId } as GetExtensionRequest);
        },
        delete(id: string, repoId: string) {
            needRepo(repoId);
            const { list, at } = locate(repoId, id.slice(4));
            list.splice(at, 1);
            return {};
        },
    };
}

export type MockMcpExtensions = ReturnType<typeof createMockMcp>;
