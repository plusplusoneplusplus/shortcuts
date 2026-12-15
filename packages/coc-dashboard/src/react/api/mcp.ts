/**
 * A repo's MCP servers over ExtensionService, aimed at the same server (and
 * through the same fetch) as the clone-aware `CocClient` the caller holds.
 *
 * `mcpApi(client)` answers in the REST-era MCP shapes (coc-client
 * contracts/workspaces.ts), so components keep their shapes.
 */

import { ExtensionService, createMcpFacade } from '@plusplusoneplusplus/coc-api';
import type { CocClient } from '@plusplusoneplusplus/coc-client';
import type { McpConfigScope, McpServerCreateRequest, McpServerDetail, McpServerUpdateRequest, UpdateWorkspaceMcpConfigRequest, WorkspaceMcpConfigResponse, WorkspaceMcpToolsResponse } from '@plusplusoneplusplus/coc-shared/coc';
import { createRpcClient } from './rpc';

export interface McpApi {
    getConfig(workspaceId: string, options?: { forceReload?: boolean }): Promise<WorkspaceMcpConfigResponse>;
    /** Patch the policy: an omitted field is left alone, null clears it. */
    updateConfig(workspaceId: string, request: UpdateWorkspaceMcpConfigRequest): Promise<{ enabledMcpServers: string[] | null; enabledMcpTools: Record<string, string[]> | null }>;
    discoverTools(workspaceId: string, options?: { forceReload?: boolean }): Promise<WorkspaceMcpToolsResponse>;
    detail(workspaceId: string, serverName: string): Promise<McpServerDetail>;
    add(workspaceId: string, request: McpServerCreateRequest): Promise<{ name: string; scope: string }>;
    update(workspaceId: string, serverName: string, request: McpServerUpdateRequest): Promise<{ name: string; updated: boolean }>;
    migrate(workspaceId: string, serverName: string, targetScope: McpConfigScope): Promise<{ name: string; scope: string }>;
    delete(workspaceId: string, serverName: string): Promise<{ name: string; deleted: boolean }>;
}

export function mcpApi(client: Pick<CocClient, 'options'>): McpApi {
    const { baseUrl, apiBasePath, fetch } = client.options;
    return createMcpFacade(createRpcClient(ExtensionService, { apiBase: `${baseUrl ?? ''}${apiBasePath ?? '/api'}`, fetch })) as unknown as McpApi;
}
