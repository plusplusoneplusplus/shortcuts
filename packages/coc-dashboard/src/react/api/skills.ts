/**
 * Skills and skill folders over ExtensionService, aimed at the same server
 * (and through the same fetch) as the clone-aware `CocClient` the caller holds.
 *
 * `skillsApi(client)` answers in the REST-era skill shapes (coc-client
 * contracts/skills.ts), so components keep their shapes.
 */

import { ExtensionService, createSkillsFacade } from '@plusplusoneplusplus/coc-api';
import type { CocClient } from '@plusplusoneplusplus/coc-client';
import type { DiscoveredSkill, EffectiveSkillPathsResponse, GlobalSkillsConfig, InstallSkillsRequest, InstallSkillsResponse, MergedSkillsResponse, ScanSkillsRequest, ScanSkillsResponse, SkillDetailResponse, SkillFileResponse, SkillInfo, UpdateGlobalSkillsConfigRequest, UpdateWorkspaceSkillsConfigRequest, WorkspaceSkillsConfig, WorkspaceSkillsPathResponse } from '@plusplusoneplusplus/coc-shared/coc';
import { createRpcClient } from './rpc';

export interface SkillsApi {
    listGlobal(): Promise<SkillInfo[]>;
    listBundledGlobal(): Promise<DiscoveredSkill[]>;
    detailGlobal(skillName: string): Promise<SkillDetailResponse>;
    scanGlobal(request: ScanSkillsRequest): Promise<ScanSkillsResponse>;
    installGlobal(request: InstallSkillsRequest): Promise<InstallSkillsResponse>;
    getGlobalConfig(): Promise<GlobalSkillsConfig>;
    updateGlobalConfig(request: UpdateGlobalSkillsConfigRequest): Promise<GlobalSkillsConfig>;
    getEffectivePaths(workspaceId?: string): Promise<EffectiveSkillPathsResponse>;
    deleteGlobal(skillName: string): Promise<void>;
    listWorkspace(workspaceId: string): Promise<SkillInfo[]>;
    listBundledWorkspace(workspaceId: string): Promise<DiscoveredSkill[]>;
    listAllWorkspace(workspaceId: string): Promise<MergedSkillsResponse>;
    scanWorkspace(workspaceId: string, request: ScanSkillsRequest): Promise<ScanSkillsResponse>;
    getWorkspacePath(workspaceId: string): Promise<WorkspaceSkillsPathResponse>;
    getWorkspaceConfig(workspaceId: string): Promise<WorkspaceSkillsConfig>;
    updateWorkspaceConfig(workspaceId: string, request: UpdateWorkspaceSkillsConfigRequest): Promise<{ workspace: unknown }>;
    installWorkspace(workspaceId: string, request: InstallSkillsRequest): Promise<InstallSkillsResponse>;
    detailWorkspace(workspaceId: string, skillName: string): Promise<SkillDetailResponse>;
    readWorkspaceSkillFile(workspaceId: string, skillName: string, filePath: string): Promise<SkillFileResponse>;
    deleteWorkspace(workspaceId: string, skillName: string): Promise<void>;
}

export function skillsApi(client: Pick<CocClient, 'options'>): SkillsApi {
    const { baseUrl, apiBasePath, fetch } = client.options;
    return createSkillsFacade(createRpcClient(ExtensionService, { apiBase: `${baseUrl ?? ''}${apiBasePath ?? '/api'}`, fetch })) as unknown as SkillsApi;
}
