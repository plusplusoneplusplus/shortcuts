/**
 * The REST-era skill client, kept for tests only. The server serves skills over
 * ExtensionService now, but component tests still fake skill reads and writes
 * as fetches to the old `/api/skills` and `/api/workspaces/:id/skills*` routes;
 * the skills shim (test/shims/skills.ts) routes `skillsApi(client)` here when
 * the client a test hands in has no `skills` fake.
 */

import type { CocClient } from '@plusplusoneplusplus/coc-client';
import type { DiscoveredSkill, EffectiveSkillPathsResponse, GlobalSkillsConfig, InstallSkillsRequest, InstallSkillsResponse, ListBundledSkillsResponse, ListSkillsResponse, MergedSkillsResponse, ScanSkillsRequest, ScanSkillsResponse, SkillDetailResponse, SkillFileResponse, SkillInfo, UpdateGlobalSkillsConfigRequest, UpdateWorkspaceSkillsConfigRequest, WorkspaceSkillsConfig, WorkspaceSkillsPathResponse } from '@plusplusoneplusplus/coc-shared/coc';
import { encodePathSegment, HttpTransport, type CocRequestOptions, type RequestAdapter } from '@plusplusoneplusplus/coc-client';
import type { SkillsApi } from '../../src/react/api/skills';

function skillsPath(suffix = ''): string {
  return `/skills${suffix}`;
}

function workspaceSkillsPath(workspaceId: string, suffix = ''): string {
  return `/workspaces/${encodePathSegment(workspaceId)}/skills${suffix}`;
}

export class RestSkillsClient implements SkillsApi {
  constructor(private readonly transport: RequestAdapter) {}

  async listGlobal(): Promise<SkillInfo[]> {
    const response = await this.transport.request<ListSkillsResponse>(skillsPath());
    return response.skills ?? [];
  }

  async listBundledGlobal(): Promise<DiscoveredSkill[]> {
    const response = await this.transport.request<ListBundledSkillsResponse>(skillsPath('/bundled'));
    return response.skills ?? [];
  }

  detailGlobal(skillName: string): Promise<SkillDetailResponse> {
    return this.transport.request<SkillDetailResponse>(skillsPath(`/${encodePathSegment(skillName)}`));
  }

  scanGlobal(request: ScanSkillsRequest): Promise<ScanSkillsResponse> {
    return this.transport.request<ScanSkillsResponse>(skillsPath('/scan'), {
      method: 'POST',
      body: { ...request },
    });
  }

  installGlobal(request: InstallSkillsRequest): Promise<InstallSkillsResponse> {
    return this.transport.request<InstallSkillsResponse>(skillsPath('/install'), {
      method: 'POST',
      body: { ...request },
    });
  }

  getGlobalConfig(): Promise<GlobalSkillsConfig> {
    return this.transport.request<GlobalSkillsConfig>(skillsPath('/config'));
  }

  updateGlobalConfig(request: UpdateGlobalSkillsConfigRequest): Promise<GlobalSkillsConfig> {
    return this.transport.request<GlobalSkillsConfig>(skillsPath('/config'), {
      method: 'PUT',
      body: { ...request },
    });
  }

  /**
   * Fetch the agent's effective skill search order as read-only diagnostic data.
   * Pass a `workspaceId` to include workspace-scoped paths (repo-local + per-repo
   * extra folders); omit it for a global-only view.
   */
  getEffectivePaths(workspaceId?: string): Promise<EffectiveSkillPathsResponse> {
    return this.transport.request<EffectiveSkillPathsResponse>(skillsPath('/effective-paths'), {
      query: workspaceId ? { workspaceId } : undefined,
    });
  }

  deleteGlobal(skillName: string): Promise<void> {
    return this.transport.request<void>(skillsPath(`/${encodePathSegment(skillName)}`), {
      method: 'DELETE',
    });
  }

  async listWorkspace(workspaceId: string): Promise<SkillInfo[]> {
    const response = await this.transport.request<ListSkillsResponse>(workspaceSkillsPath(workspaceId));
    return response.skills ?? [];
  }

  async listBundledWorkspace(workspaceId: string): Promise<DiscoveredSkill[]> {
    const response = await this.transport.request<ListBundledSkillsResponse>(workspaceSkillsPath(workspaceId, '/bundled'));
    return response.skills ?? [];
  }

  listAllWorkspace(workspaceId: string): Promise<MergedSkillsResponse> {
    return this.transport.request<MergedSkillsResponse>(workspaceSkillsPath(workspaceId, '/all'));
  }

  scanWorkspace(workspaceId: string, request: ScanSkillsRequest): Promise<ScanSkillsResponse> {
    return this.transport.request<ScanSkillsResponse>(workspaceSkillsPath(workspaceId, '/scan'), {
      method: 'POST',
      body: { ...request },
    });
  }

  getWorkspacePath(workspaceId: string): Promise<WorkspaceSkillsPathResponse> {
    return this.transport.request<WorkspaceSkillsPathResponse>(`/workspaces/${encodePathSegment(workspaceId)}/skills-path`);
  }

  getWorkspaceConfig(workspaceId: string): Promise<WorkspaceSkillsConfig> {
    return this.transport.request<WorkspaceSkillsConfig>(`/workspaces/${encodePathSegment(workspaceId)}/skills-config`);
  }

  updateWorkspaceConfig(workspaceId: string, request: UpdateWorkspaceSkillsConfigRequest): Promise<{ workspace: unknown }> {
    return this.transport.request<{ workspace: unknown }>(`/workspaces/${encodePathSegment(workspaceId)}/skills-config`, {
      method: 'PUT',
      body: {
        disabledSkills: [...request.disabledSkills],
        ...(request.extraSkillFolders ? { extraSkillFolders: [...request.extraSkillFolders] } : {}),
      },
    });
  }

  installWorkspace(workspaceId: string, request: InstallSkillsRequest): Promise<InstallSkillsResponse> {
    return this.transport.request<InstallSkillsResponse>(workspaceSkillsPath(workspaceId, '/install'), {
      method: 'POST',
      body: { ...request },
    });
  }

  detailWorkspace(workspaceId: string, skillName: string): Promise<SkillDetailResponse> {
    return this.transport.request<SkillDetailResponse>(workspaceSkillsPath(workspaceId, `/${encodePathSegment(skillName)}`));
  }

  readWorkspaceSkillFile(
    workspaceId: string,
    skillName: string,
    filePath: string,
  ): Promise<SkillFileResponse> {
    return this.transport.request<SkillFileResponse>(
      workspaceSkillsPath(workspaceId, `/${encodePathSegment(skillName)}/file`),
      { query: { path: filePath } },
    );
  }

  deleteWorkspace(workspaceId: string, skillName: string): Promise<void> {
    return this.transport.request<void>(workspaceSkillsPath(workspaceId, `/${encodePathSegment(skillName)}`), {
      method: 'DELETE',
    });
  }
}

export function restSkillsFor(client: Pick<CocClient, 'options'>): SkillsApi {
  return new RestSkillsClient(new HttpTransport(client.options));
}
