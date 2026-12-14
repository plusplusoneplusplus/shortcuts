import type {
  BrowseWorkspaceFoldersOptions,
  BrowseWorkspaceFoldersResponse,
  ActiveWorkspaceReportRequest,
  ActiveWorkspaceResponse,
  DeleteWorkspaceOptions,
  DiscoverWorkspacesResponse,
  GitInfoBatchResponse,
  GitInfoResponse,
  RegisterWorkspaceRequest,
  TerminalSessionsResponse,
  TerminalRestartResponse,
  UpdateWorkspaceInstructionRequest,
  WorkspaceInfo,
  WorkspaceInstructionMode,
  WorkspaceInstructionResponse,
  WorkspaceInstructionsResponse,
  WorkspaceSummaryOptions,
  WorkspaceSummaryResponse,
  WorkspacesResponse,
} from '../contracts';
import type { CocRequestOptions, RequestAdapter } from '../types';
import { encodePathSegment } from '../url';

function serializeDeleteOptions(options?: DeleteWorkspaceOptions): CocRequestOptions['query'] {
  if (!options) return undefined;
  return { archive: options.archive };
}

function serializeBrowseOptions(path: string, options?: BrowseWorkspaceFoldersOptions): CocRequestOptions['query'] {
  return {
    path,
    showHidden: options?.showHidden,
  };
}

function serializeSummaryOptions(options?: WorkspaceSummaryOptions): CocRequestOptions['query'] {
  if (!options) return undefined;
  return {
    showArchived: options.showArchived,
  };
}

export class WorkspacesClient {
  constructor(private readonly transport: RequestAdapter) {}

  list(): Promise<WorkspacesResponse> {
    return this.transport.request<WorkspacesResponse>('/workspaces');
  }

  register(request: RegisterWorkspaceRequest): Promise<WorkspaceInfo> {
    return this.transport.request<WorkspaceInfo>('/workspaces', { method: 'POST', body: { ...request } });
  }

  getActiveWorkspaces(): Promise<ActiveWorkspaceResponse> {
    return this.transport.request<ActiveWorkspaceResponse>('/workspaces/active');
  }

  reportActiveWorkspace(request: ActiveWorkspaceReportRequest): Promise<ActiveWorkspaceResponse> {
    return this.transport.request<ActiveWorkspaceResponse>('/workspaces/active', {
      method: 'POST',
      body: { ...request },
    });
  }

  discover(path: string): Promise<DiscoverWorkspacesResponse> {
    return this.transport.request<DiscoverWorkspacesResponse>('/workspaces/discover', { query: { path } });
  }

  browseFolders(path: string, options?: BrowseWorkspaceFoldersOptions): Promise<BrowseWorkspaceFoldersResponse> {
    return this.transport.request<BrowseWorkspaceFoldersResponse>('/fs/browse', {
      query: serializeBrowseOptions(path, options),
    });
  }

  update(workspaceId: string, updates: Partial<Omit<WorkspaceInfo, 'id'>>): Promise<{ workspace: WorkspaceInfo }> {
    return this.transport.request<{ workspace: WorkspaceInfo }>(`/workspaces/${encodePathSegment(workspaceId)}`, {
      method: 'PATCH',
      body: { ...updates },
    });
  }

  delete(workspaceId: string, options?: DeleteWorkspaceOptions): Promise<void> {
    return this.transport.request<void>(`/workspaces/${encodePathSegment(workspaceId)}`, {
      method: 'DELETE',
      query: serializeDeleteOptions(options),
    });
  }

  gitInfo(workspaceId: string, options?: { refresh?: boolean }): Promise<GitInfoResponse> {
    return this.transport.request<GitInfoResponse>(`/workspaces/${encodePathSegment(workspaceId)}/git-info`, {
      query: options?.refresh ? { refresh: true } : undefined,
    });
  }

  gitInfoBatch(
    workspaceIds: string[],
    options?: Pick<CocRequestOptions, 'signal'> & { trigger?: string; refresh?: boolean },
  ): Promise<GitInfoBatchResponse> {
    return this.transport.request<GitInfoBatchResponse>('/git-info/batch', {
      method: 'POST',
      body: { workspaceIds: [...workspaceIds], ...(options?.trigger ? { trigger: options.trigger } : {}), ...(options?.refresh ? { refresh: true } : {}) },
      signal: options?.signal,
    });
  }

  getInstructions(workspaceId: string): Promise<WorkspaceInstructionsResponse> {
    return this.transport.request<WorkspaceInstructionsResponse>(`/workspaces/${encodePathSegment(workspaceId)}/instructions`);
  }

  updateInstruction(workspaceId: string, mode: WorkspaceInstructionMode, request: UpdateWorkspaceInstructionRequest): Promise<WorkspaceInstructionResponse> {
    return this.transport.request<WorkspaceInstructionResponse>(
      `/workspaces/${encodePathSegment(workspaceId)}/instructions/${encodePathSegment(mode)}`,
      { method: 'PUT', body: { ...request } },
    );
  }

  deleteInstruction(workspaceId: string, mode: WorkspaceInstructionMode): Promise<{ success: boolean }> {
    return this.transport.request<{ success: boolean }>(
      `/workspaces/${encodePathSegment(workspaceId)}/instructions/${encodePathSegment(mode)}`,
      { method: 'DELETE' },
    );
  }

  summary(workspaceId: string, options?: WorkspaceSummaryOptions): Promise<WorkspaceSummaryResponse> {
    return this.transport.request<WorkspaceSummaryResponse>(`/workspaces/${encodePathSegment(workspaceId)}/summary`, {
      query: serializeSummaryOptions(options),
    });
  }

  listTerminals(workspaceId: string): Promise<TerminalSessionsResponse> {
    return this.transport.request<TerminalSessionsResponse>(`/workspaces/${encodePathSegment(workspaceId)}/terminals`);
  }

  /**
   * End a terminal session. This is the explicit kill path — closing a socket
   * or unmounting the panel only detaches, so the tab's close control calls this.
   */
  deleteTerminal(workspaceId: string, sessionId: string): Promise<void> {
    return this.transport.request<void>(
      `/workspaces/${encodePathSegment(workspaceId)}/terminals/${encodePathSegment(sessionId)}`,
      { method: 'DELETE' },
    );
  }

  /**
   * Respawn an exited terminal in its recorded working directory. The
   * replacement gets a new session id and inherits the old scrollback.
   */
  restartTerminal(workspaceId: string, sessionId: string): Promise<TerminalRestartResponse> {
    return this.transport.request<TerminalRestartResponse>(
      `/workspaces/${encodePathSegment(workspaceId)}/terminals/${encodePathSegment(sessionId)}/restart`,
      { method: 'POST' },
    );
  }
}
