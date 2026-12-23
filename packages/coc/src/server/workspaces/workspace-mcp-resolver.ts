/**
 * The one effective-MCP resolver for a workspace. Settings (list, detail,
 * mutations, OAuth start), live tool discovery, and every chat turn read the
 * same resolution, so what the page shows is what a chat runs.
 *
 * Loads the sources (global config, the workspace's own `.vscode/mcp.json`,
 * and a group's live members' files); coc-native merges them and has the
 * rules (`project_activity/mcp.rs`).
 */

import * as os from 'os';
import * as path from 'path';
import {
    mergeWorkspaceMcpServers, type EffectiveMcpServerOf, type McpMemberDefinitionsOf, type McpMemberRef,
} from '@plusplusoneplusplus/coc-native';
import type { MCPServerConfig } from '../../agents';
import type { ProcessStore, WorkspaceInfo } from '@plusplusoneplusplus/forge';
import { loadDefaultMcpConfig, loadWorkspaceMcpConfig } from '../../agents';
import { readRepoPreferences } from '../preferences-handler';
import { isRepoGroupWorkspaceId, readRepoGroup, resolveRepoGroupMembers } from './repo-group-workspace';

export {
    anchorStdioServer, mcpConnectionFingerprint, mergeWorkspaceMcpServers, toRuntimeMcpServers, type McpDefinitionSource, type McpMemberRef,
} from '@plusplusoneplusplus/coc-native';

type McpLoadResult = ReturnType<typeof loadDefaultMcpConfig>;

export type EffectiveMcpServer = EffectiveMcpServerOf<MCPServerConfig>;

/** One member's contribution, as reported to settings. */
export interface McpMemberSourceStatus extends McpMemberRef {
    rootPath?: string;
    stale?: boolean;
    staleReason?: 'workspace-removed' | 'path-missing';
    configPath: string;
    fileExists: boolean;
    success: boolean;
    error?: string;
    /** The member's raw definitions (before its own policy filter); may hold secrets, never serialize. */
    servers: Record<string, MCPServerConfig>;
    /** Names the member's own `enabledMcpServers` excludes from the group. */
    disabledByMember: string[];
}

export interface WorkspaceMcpResolution {
    isGroup: boolean;
    global: McpLoadResult;
    /** This workspace's own `.vscode/mcp.json` (the group root for a group). */
    workspace: McpLoadResult;
    /** Group members in membership order; empty for ordinary repos. */
    members: McpMemberSourceStatus[];
    /** Set when a group's membership could not be read. */
    membersError?: string;
    servers: Record<string, EffectiveMcpServer>;
}

function memberRef(member: McpMemberRef): McpMemberRef {
    return { workspaceId: member.workspaceId, ...(member.name ? { name: member.name } : {}) };
}

function emptyLoad(): McpLoadResult {
    return { success: true, mcpServers: {}, configPath: '', fileExists: false };
}

/**
 * Load and merge every MCP source for a workspace. Never throws: a member whose
 * config fails to parse, or a group whose membership is unreadable, is reported
 * on the resolution and contributes nothing.
 */
export async function resolveWorkspaceMcp(opts: {
    store: ProcessStore;
    dataDir: string | undefined;
    workspace: Pick<WorkspaceInfo, 'id' | 'rootPath'>;
    forceReload?: boolean;
}): Promise<WorkspaceMcpResolution> {
    const { workspace, forceReload } = opts;
    const global = loadDefaultMcpConfig(forceReload);
    const own = workspace.rootPath ? loadWorkspaceMcpConfig(workspace.rootPath, forceReload) : emptyLoad();
    const isGroup = isRepoGroupWorkspaceId(workspace.id);
    const members: McpMemberSourceStatus[] = [];
    const definitions: McpMemberDefinitionsOf<MCPServerConfig>[] = [];
    let membersError: string | undefined;

    if (isGroup) {
        const dataDir = opts.dataDir ?? path.join(os.homedir(), '.coc');
        try {
            if (!readRepoGroup(dataDir, workspace.id)) throw new Error('Project membership is unavailable');
            const resolved = await resolveRepoGroupMembers(dataDir, opts.store, workspace.id);
            const registry = new Map((await opts.store.getWorkspaces()).map(ws => [ws.id, ws]));
            for (const member of resolved) {
                const ref = memberRef(member);
                if (member.stale || !member.rootPath) {
                    members.push({
                        ...ref,
                        ...(member.rootPath ? { rootPath: member.rootPath } : {}),
                        stale: true,
                        ...(member.staleReason ? { staleReason: member.staleReason } : {}),
                        configPath: '', fileExists: false, success: true, servers: {}, disabledByMember: [],
                    });
                    continue;
                }
                const load = loadWorkspaceMcpConfig(member.rootPath, forceReload);
                const enabledMcpServers = registry.get(member.workspaceId)?.enabledMcpServers;
                members.push({
                    ...ref,
                    rootPath: member.rootPath,
                    configPath: load.configPath,
                    fileExists: load.fileExists,
                    success: load.success,
                    ...(load.error ? { error: load.error } : {}),
                    servers: load.mcpServers,
                    disabledByMember: Object.keys(load.mcpServers).filter(name => enabledMcpServers && !enabledMcpServers.includes(name)),
                });
                definitions.push({
                    ...ref,
                    rootPath: member.rootPath,
                    servers: load.mcpServers,
                    enabledMcpServers,
                    enabledMcpTools: opts.dataDir
                        ? readRepoPreferences(opts.dataDir, member.workspaceId).enabledMcpTools ?? null
                        : null,
                });
            }
        } catch (error) {
            membersError = error instanceof Error ? error.message : String(error);
        }
    }

    return {
        isGroup,
        global,
        workspace: own,
        members,
        ...(membersError ? { membersError } : {}),
        servers: mergeWorkspaceMcpServers({
            global: global.mcpServers,
            workspace: own.mcpServers,
            workspaceRoot: workspace.rootPath,
            members: definitions,
        }),
    };
}
