/**
 * The merge behind a workspace's effective MCP servers, run natively
 * (`rust/core/src/project_activity/mcp.rs`, which has the rules): global
 * config < a project's member repos < the workspace's own file, member
 * servers run from their member's root, and same-name definitions compared by
 * their full connection. coc's `workspace-mcp-resolver.ts` loads the files.
 *
 * Configs can hold secrets, and so can a fingerprint be traced to them:
 * neither is logged or shown.
 */

import { runProjectActivityOp } from './project-activity';

/** The fields of an MCP server definition the merge reads. */
export interface WorkspaceMcpServerConfig {
    type?: string;
    tools?: string[];
    enabled?: boolean;
    command?: string;
    cwd?: string;
}

/** A member repo referenced by a resolved server. */
export interface McpMemberRef {
    workspaceId: string;
    name?: string;
}

/** Which config defines an effective server. `workspace` = this workspace's own file (the group root for a group). */
export type McpDefinitionSource = 'global' | 'workspace' | 'member';

export interface EffectiveMcpServerOf<Config> {
    /** Runtime config; member stdio servers are already anchored to the member root. */
    config: Config;
    source: McpDefinitionSource;
    /** Defining member (`member` source only). */
    member?: McpMemberRef & { rootPath: string };
    /** Other members with an identical definition, folded into this one. */
    sharedWith?: McpMemberRef[];
    /** Members whose distinct same-name definition lost to the first member. */
    conflicts?: McpMemberRef[];
    /** Directory the server's stdio process runs from when it has no own `cwd`. */
    executionRoot: string;
}

/** One live member's servers and its own policy, in group order. */
export interface McpMemberDefinitionsOf<Config> extends McpMemberRef {
    rootPath: string;
    servers: Record<string, Config>;
    enabledMcpServers?: string[] | null;
    enabledMcpTools?: Record<string, string[]> | null;
}

/**
 * Anchor a member's stdio server to the member root. Bare commands (`npx`,
 * `node`) keep PATH lookup; only explicit relative paths are resolved.
 */
export function anchorStdioServer<Config extends object>(config: Config, rootPath: string): Config {
    return runProjectActivityOp({ op: 'anchorMcpServer', config, rootPath });
}

/** Opaque identity of a fully resolved connection, secrets included; never expose it. */
export function mcpConnectionFingerprint(config: object): string {
    return runProjectActivityOp({ op: 'mcpFingerprint', config });
}

/** Merge of loaded sources by server name. */
export function mergeWorkspaceMcpServers<Config extends object>(input: {
    global: Record<string, Config>;
    workspace: Record<string, Config>;
    workspaceRoot: string;
    members?: McpMemberDefinitionsOf<Config>[];
}): Record<string, EffectiveMcpServerOf<Config>> {
    return runProjectActivityOp({ op: 'mergeMcpServers', ...input });
}

/**
 * Apply the workspace's own server/tool allow-lists to a resolution and return
 * the map a chat turn sends. `undefined` means nothing is configured at all, so
 * callers keep the SDK default load; `{}` means everything is disabled.
 *
 * A tool entry replaces the tool list of global/workspace servers but only
 * intersects a member-sourced list, so a group can never re-enable a tool a
 * member's own policy turned off.
 */
export function toRuntimeMcpServers<Config extends object>(
    servers: Record<string, EffectiveMcpServerOf<Config>>,
    enabledMcpServers: string[] | null | undefined,
    enabledMcpTools: Record<string, string[]> | null | undefined,
): Record<string, Config> | undefined {
    return runProjectActivityOp({ op: 'runtimeMcpServers', servers, enabledMcpServers, enabledMcpTools });
}
