/**
 * The REST-era MCP config client, kept for tests only. The server serves MCP
 * servers over ExtensionService now, but component tests still fake MCP reads
 * and writes as fetches to the old `/api/workspaces/:id/mcp-config*` routes;
 * the MCP shim (test/shims/mcp.ts) routes `mcpApi(client)` here when the
 * client a test hands in has no `workspaces.getMcpConfig` fake.
 */

import type { CocClient } from '@plusplusoneplusplus/coc-client';
import type { McpConfigScope, McpServerCreateRequest, McpServerDetail, McpServerUpdateRequest, UpdateWorkspaceMcpConfigRequest, WorkspaceMcpConfigResponse, WorkspaceMcpToolsResponse } from '@plusplusoneplusplus/coc-shared/coc';
import { encodePathSegment, HttpTransport, type RequestAdapter } from '@plusplusoneplusplus/coc-client';
import type { McpApi } from '../../src/react/api/mcp';

export class RestMcpClient implements McpApi {
  constructor(private readonly transport: RequestAdapter) {}

  getConfig(workspaceId: string, options?: { forceReload?: boolean }): Promise<WorkspaceMcpConfigResponse> {
    return this.transport.request<WorkspaceMcpConfigResponse>(`/workspaces/${encodePathSegment(workspaceId)}/mcp-config`, {
      query: options?.forceReload ? { forceReload: true } : undefined,
    });
  }

  /**
   * Patch the workspace MCP policy. Only the fields PRESENT on `request` are
   * sent, so a tool-only mutation never carries a (possibly stale) server-list
   * snapshot. An explicit `null` is forwarded as `null` (clear the field).
   */
  updateConfig(
    workspaceId: string,
    request: UpdateWorkspaceMcpConfigRequest,
  ): Promise<{ enabledMcpServers: string[] | null; enabledMcpTools: Record<string, string[]> | null }> {
    const body: Record<string, unknown> = {};
    if (Object.prototype.hasOwnProperty.call(request, 'enabledMcpServers')) {
      body.enabledMcpServers = request.enabledMcpServers == null ? null : [...request.enabledMcpServers];
    }
    if (Object.prototype.hasOwnProperty.call(request, 'enabledMcpTools')) {
      body.enabledMcpTools = request.enabledMcpTools ?? null;
    }
    if (Object.keys(body).length === 0) {
      throw new Error('updateMcpConfig requires at least one of `enabledMcpServers` or `enabledMcpTools`');
    }
    return this.transport.request<{ enabledMcpServers: string[] | null; enabledMcpTools: Record<string, string[]> | null }>(`/workspaces/${encodePathSegment(workspaceId)}/mcp-config`, {
      method: 'PUT',
      body,
    });
  }

  discoverTools(workspaceId: string, options?: { forceReload?: boolean }): Promise<WorkspaceMcpToolsResponse> {
    return this.transport.request<WorkspaceMcpToolsResponse>(
      `/workspaces/${encodePathSegment(workspaceId)}/mcp-config/tools`,
      { query: options?.forceReload ? { forceReload: true } : undefined },
    );
  }

  detail(workspaceId: string, serverName: string): Promise<McpServerDetail> {
    return this.transport.request<McpServerDetail>(
      `/workspaces/${encodePathSegment(workspaceId)}/mcp-config/${encodePathSegment(serverName)}/detail`,
    );
  }

  add(workspaceId: string, request: McpServerCreateRequest): Promise<{ name: string; scope: string }> {
    return this.transport.request<{ name: string; scope: string }>(
      `/workspaces/${encodePathSegment(workspaceId)}/mcp-config`,
      { method: 'POST', body: { ...request } },
    );
  }

  update(workspaceId: string, serverName: string, request: McpServerUpdateRequest): Promise<{ name: string; updated: boolean }> {
    return this.transport.request<{ name: string; updated: boolean }>(
      `/workspaces/${encodePathSegment(workspaceId)}/mcp-config/${encodePathSegment(serverName)}`,
      { method: 'PUT', body: { ...request } },
    );
  }

  delete(workspaceId: string, serverName: string): Promise<{ name: string; deleted: boolean }> {
    return this.transport.request<{ name: string; deleted: boolean }>(
      `/workspaces/${encodePathSegment(workspaceId)}/mcp-config/${encodePathSegment(serverName)}`,
      { method: 'DELETE' },
    );
  }

  migrate(workspaceId: string, serverName: string, targetScope: McpConfigScope): Promise<{ name: string; scope: string }> {
    return this.transport.request<{ name: string; scope: string }>(
      `/workspaces/${encodePathSegment(workspaceId)}/mcp-config/${encodePathSegment(serverName)}/migrate`,
      { method: 'POST', body: { targetScope } },
    );
  }
}

export function restMcpFor(client: Pick<CocClient, 'options'>): McpApi {
  return new RestMcpClient(new HttpTransport(client.options));
}
