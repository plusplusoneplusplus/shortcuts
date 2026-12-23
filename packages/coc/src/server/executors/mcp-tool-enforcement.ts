/**
 * MCP per-tool runtime enforcement for the dashboard chat/session path.
 *
 * The repo settings MCP page lets users toggle individual MCP tools off. Those
 * toggles are persisted in the per-repo `enabledMcpTools` allow-list (server →
 * list of ENABLED tool names) with these semantics:
 *
 *   - A server with **no entry** has *all* its tools enabled.
 *   - Once an entry exists, only the listed tools are enabled — any tool not in
 *     the list (including a newly discovered tool) is disabled.
 *
 * This module turns that allow-list into a concrete `mcpServers` map for an SDK
 * `sendMessage` call. Because `MCPServerConfig.tools` is itself a per-server
 * whitelist ("list of tools to enable; `['*']` = all"), the allow-list maps
 * directly onto it — no runtime discovery of the full tool set is required.
 *
 * Enforcement is intentionally scoped to the chat/session executors. The
 * workflow path resolves its own `mcpServers` in `workflows-write-handler.ts`
 * and the CLI path (`ai-invoker.ts`) is out of scope.
 *
 * Side effect (accepted): resolving `mcpServers` here and sending it with
 * `loadDefaultMcpConfig: false` also makes chat honor the server-level
 * `enabledMcpServers` allow-list. In the common no-toggle case the resolved map
 * is identical to the SDK's default global+workspace load, so behavior is
 * preserved; it only narrows the set when a server or tool is actually disabled.
 */

import type { MCPServerConfig } from '../../agents';
import type { ProcessStore, WorkspaceInfo } from '@plusplusoneplusplus/forge';
import { readRepoPreferences } from '../preferences-handler';
import { isRepoGroupWorkspaceId } from '../workspaces/repo-group-workspace';
import { resolveWorkspaceMcp, toRuntimeMcpServers } from '../workspaces/workspace-mcp-resolver';
import { withProjectMcpServers } from '@plusplusoneplusplus/coc-native';
import { sandboxProjectExtensions } from '../workspaces/project-extensions';

/**
 * Look up a workspace's server-level + tool-level allow-lists and resolve the
 * `mcpServers` map for a chat/session turn.
 *
 * Returns `undefined` (caller falls back to the SDK default load) when there is
 * no workspace context or no MCP servers are configured. A repo group whose
 * record cannot be read resolves to `{}` (no MCP) so its policy is never
 * bypassed. Never throws — any
 * lookup failure degrades to `undefined` so a chat turn is never blocked by
 * allow-list resolution.
 */
export async function resolveChatMcpServersForWorkspace(opts: {
    store: ProcessStore;
    dataDir: string | undefined;
    workspaceId: string | undefined;
    workingDirectory: string | undefined;
    forceReload?: boolean;
}): Promise<Record<string, MCPServerConfig> | undefined> {
    if (!opts.workspaceId) return undefined;
    try {
        let workspace: WorkspaceInfo | undefined;
        try {
            const workspaces = await opts.store.getWorkspaces();
            workspace = workspaces.find(ws => ws.id === opts.workspaceId);
        } catch {
            workspace = undefined;
        }

        // A group's policy and members live in the registry; without them the
        // turn runs no MCP rather than an unfiltered default load.
        if (isRepoGroupWorkspaceId(opts.workspaceId) && !workspace) return {};
        const rootPath = workspace?.rootPath ?? opts.workingDirectory;
        if (!rootPath) return undefined;

        const enabledMcpTools = opts.dataDir
            ? readRepoPreferences(opts.dataDir, opts.workspaceId).enabledMcpTools ?? undefined
            : undefined;

        // Same resolver as Settings → MCP and tool discovery, so a repo group's
        // turns run exactly the deduplicated member union the page shows.
        const resolution = await resolveWorkspaceMcp({
            store: opts.store,
            dataDir: opts.dataDir,
            workspace: { id: opts.workspaceId, rootPath },
            forceReload: opts.forceReload,
        });
        const servers = toRuntimeMcpServers(resolution.servers, workspace?.enabledMcpServers, enabledMcpTools);
        // A sandbox thread also gets its project's own servers and off list.
        const project = await sandboxProjectExtensions(opts.store, opts.dataDir, opts.workspaceId);
        return project ? withProjectMcpServers(servers, project) : servers;
    } catch {
        // Resolution must never break a chat turn — fall back to default load
        // (a group fails closed instead, as above).
        return isRepoGroupWorkspaceId(opts.workspaceId) ? {} : undefined;
    }
}
