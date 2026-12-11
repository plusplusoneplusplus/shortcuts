import type {
  BrowseWorkspaceFoldersOptions,
  BrowseWorkspaceFoldersResponse,
  ActiveWorkspaceReportRequest,
  ActiveWorkspaceResponse,
  DeleteWorkspaceHistoryFilters,
  DeleteWorkspaceOptions,
  DiscoverWorkspacesResponse,
  GitInfoBatchResponse,
  GitInfoResponse,
  McpConfigScope,
  McpServerCreateRequest,
  McpServerDetail,
  McpServerUpdateRequest,
  MyLifeSummaryResponse,
  MyLifeSyncRequest,
  MyLifeSyncResponse,
  MyWorkSummaryResponse,
  MyWorkSyncRequest,
  MyWorkSyncResponse,
  RalphContinueRequest,
  RalphContinueResponse,
  RalphNewLoopResponse,
  RalphInputSubmitRequest,
  RalphResumeRequest,
  RalphResumeResponse,
  RalphSessionResponse,
  RalphStopResponse,
  RalphSubmitPrResponse,
  RegisterWorkspaceRequest,
  TerminalSessionsResponse,
  TerminalRestartResponse,
  UpdateWorkspaceInstructionRequest,
  UpdateWorkspaceMcpConfigRequest,
  UpdateWorkspaceMcpConfigResponse,
  ProcessHistoryResponse,
  WorkspacePinnedResponse,
  WorkspaceHistoryQuery,
  WorkspaceInfo,
  WorkspaceInstructionMode,
  WorkspaceInstructionResponse,
  WorkspaceInstructionsResponse,
  WorkspaceMcpConfigResponse,
  WorkspaceMcpToolsResponse,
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

function serializeHistoryFilters(filters?: DeleteWorkspaceHistoryFilters): CocRequestOptions['query'] {
  if (!filters) return undefined;
  return {
    since: filters.since,
    until: filters.until,
  };
}

function serializeHistoryQuery(query?: WorkspaceHistoryQuery): CocRequestOptions['query'] {
  if (!query) return undefined;
  return {
    limit: query.limit,
    offset: query.offset,
    unseen: query.unseen,
  };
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
    folder: options.folder,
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

  getMcpConfig(workspaceId: string, options?: { forceReload?: boolean }): Promise<WorkspaceMcpConfigResponse> {
    return this.transport.request<WorkspaceMcpConfigResponse>(`/workspaces/${encodePathSegment(workspaceId)}/mcp-config`, {
      query: options?.forceReload ? { forceReload: true } : undefined,
    });
  }

  /**
   * Patch the workspace MCP policy. Only the fields PRESENT on `request` are
   * sent, so a tool-only mutation never carries a (possibly stale) server-list
   * snapshot. An explicit `null` is forwarded as `null` (clear the field).
   */
  updateMcpConfig(
    workspaceId: string,
    request: UpdateWorkspaceMcpConfigRequest,
  ): Promise<UpdateWorkspaceMcpConfigResponse> {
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
    return this.transport.request<UpdateWorkspaceMcpConfigResponse>(`/workspaces/${encodePathSegment(workspaceId)}/mcp-config`, {
      method: 'PUT',
      body,
    });
  }

  discoverMcpTools(workspaceId: string, options?: { forceReload?: boolean }): Promise<WorkspaceMcpToolsResponse> {
    return this.transport.request<WorkspaceMcpToolsResponse>(
      `/workspaces/${encodePathSegment(workspaceId)}/mcp-config/tools`,
      { query: options?.forceReload ? { forceReload: true } : undefined },
    );
  }

  getMcpServerDetail(workspaceId: string, serverName: string): Promise<McpServerDetail> {
    return this.transport.request<McpServerDetail>(
      `/workspaces/${encodePathSegment(workspaceId)}/mcp-config/${encodePathSegment(serverName)}/detail`,
    );
  }

  addMcpServer(workspaceId: string, request: McpServerCreateRequest): Promise<{ name: string; scope: string }> {
    return this.transport.request<{ name: string; scope: string }>(
      `/workspaces/${encodePathSegment(workspaceId)}/mcp-config`,
      { method: 'POST', body: { ...request } },
    );
  }

  updateMcpServer(workspaceId: string, serverName: string, request: McpServerUpdateRequest): Promise<{ name: string; updated: boolean }> {
    return this.transport.request<{ name: string; updated: boolean }>(
      `/workspaces/${encodePathSegment(workspaceId)}/mcp-config/${encodePathSegment(serverName)}`,
      { method: 'PUT', body: { ...request } },
    );
  }

  deleteMcpServer(workspaceId: string, serverName: string): Promise<{ name: string; deleted: boolean }> {
    return this.transport.request<{ name: string; deleted: boolean }>(
      `/workspaces/${encodePathSegment(workspaceId)}/mcp-config/${encodePathSegment(serverName)}`,
      { method: 'DELETE' },
    );
  }

  migrateMcpServer(workspaceId: string, serverName: string, targetScope: McpConfigScope): Promise<{ name: string; scope: string }> {
    return this.transport.request<{ name: string; scope: string }>(
      `/workspaces/${encodePathSegment(workspaceId)}/mcp-config/${encodePathSegment(serverName)}/migrate`,
      { method: 'POST', body: { targetScope } },
    );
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

  deleteHistory(workspaceId: string, processId: string): Promise<void>;
  deleteHistory(workspaceId: string, filters?: DeleteWorkspaceHistoryFilters): Promise<void>;
  deleteHistory(workspaceId: string, processIdOrFilters?: string | DeleteWorkspaceHistoryFilters): Promise<void> {
    if (typeof processIdOrFilters === 'string') {
      return this.transport.request<void>(`/workspaces/${encodePathSegment(workspaceId)}/history/${encodePathSegment(processIdOrFilters)}`, { method: 'DELETE' });
    }
    return this.transport.request<void>(`/workspaces/${encodePathSegment(workspaceId)}/history`, {
      method: 'DELETE',
      query: serializeHistoryFilters(processIdOrFilters),
    });
  }

  deleteHistoryBulk(workspaceId: string, processIds: string[]): Promise<{ results: Array<{ processId: string; status: string }> }> {
    return this.transport.request(`/workspaces/${encodePathSegment(workspaceId)}/history`, {
      method: 'DELETE',
      body: { processIds: [...processIds] },
    });
  }

  history(workspaceId: string, query?: WorkspaceHistoryQuery, options?: Pick<CocRequestOptions, 'signal' | 'priority'>): Promise<ProcessHistoryResponse> {
    return this.transport.request<ProcessHistoryResponse>(`/workspaces/${encodePathSegment(workspaceId)}/history`, {
      query: serializeHistoryQuery(query),
      signal: options?.signal,
      ...(options?.priority ? { priority: options.priority } : {}),
    });
  }

  /** All pinned processes in the workspace, independent of history pagination. */
  pinned(workspaceId: string): Promise<WorkspacePinnedResponse> {
    return this.transport.request<WorkspacePinnedResponse>(`/workspaces/${encodePathSegment(workspaceId)}/pinned`);
  }

  /** Count Ralph sessions waiting for human input in this workspace. */
  ralphAttention(workspaceId: string): Promise<{ count: number }> {
    return this.transport.request<{ count: number }>(
      `/workspaces/${encodePathSegment(workspaceId)}/ralph-sessions/attention`,
    );
  }

  /** Read a Ralph session journal: `session.json` record + parsed `progress.md` sections. */
  ralphSession(
    workspaceId: string,
    sessionId: string,
    options?: Pick<CocRequestOptions, 'signal'>,
  ): Promise<RalphSessionResponse> {
    return this.transport.request<RalphSessionResponse>(
      `/workspaces/${encodePathSegment(workspaceId)}/ralph-sessions/${encodePathSegment(sessionId)}`,
      { signal: options?.signal },
    );
  }

  /**
   * Continue a Ralph session that hit its iteration cap. Extends the session
   * by `additionalIterations` (or the per-repo default when omitted) and
   * enqueues the next iteration on the same `sessionId`.
   */
  continueRalphSession(
    workspaceId: string,
    sessionId: string,
    request: RalphContinueRequest = {},
  ): Promise<RalphContinueResponse> {
    const body: Record<string, unknown> = {};
    if (typeof request.additionalIterations === 'number') {
      body.additionalIterations = request.additionalIterations;
    }
    if (request.provider) {
      body.provider = request.provider;
    }
    const config: Record<string, unknown> = {};
    if (request.config?.model) {
      config.model = request.config.model;
    }
    if (request.config?.reasoningEffort) {
      config.reasoningEffort = request.config.reasoningEffort;
    }
    if (request.config?.effortTier) {
      config.effortTier = request.config.effortTier;
    }
    if (Object.keys(config).length > 0) {
      body.config = config;
    }
    if (request.autoProviderRouting === true) {
      body.autoProviderRouting = true;
    }
    return this.transport.request<RalphContinueResponse>(
      `/workspaces/${encodePathSegment(workspaceId)}/ralph-sessions/${encodePathSegment(sessionId)}/continue`,
      { method: 'POST', body },
    );
  }

  /**
   * Start a new goal-loop inside a Ralph session that reached RALPH_COMPLETE.
   * The session's `progress.md` is preserved, giving the agent full prior context.
   */
  startNewRalphLoop(
    workspaceId: string,
    sessionId: string,
    request: { newGoal: string; additionalIterations?: number },
  ): Promise<RalphNewLoopResponse> {
    const body: Record<string, unknown> = { newGoal: request.newGoal };
    if (typeof request.additionalIterations === 'number') {
      body.additionalIterations = request.additionalIterations;
    }
    return this.transport.request<RalphNewLoopResponse>(
      `/workspaces/${encodePathSegment(workspaceId)}/ralph-sessions/${encodePathSegment(sessionId)}/new-loop`,
      { method: 'POST', body },
    );
  }

  /**
   * Resume a Ralph session stuck in `executing` phase with no in-flight task
   * (e.g. after a task failure or server crash). Enqueues the next iteration
   * without changing the iteration cap.
   */
  resumeRalphSession(
    workspaceId: string,
    sessionId: string,
    request: RalphResumeRequest = {},
  ): Promise<RalphResumeResponse> {
    const body = buildRalphAiSelectionBody(request);
    const options: CocRequestOptions = { method: 'POST' };
    if (Object.keys(body).length > 0) {
      options.body = body;
    }
    return this.transport.request<RalphResumeResponse>(
      `/workspaces/${encodePathSegment(workspaceId)}/ralph-sessions/${encodePathSegment(sessionId)}/resume`,
      options,
    );
  }

  /**
   * Answer the question batch of a Ralph session in `awaiting-input` phase.
   * The server saves the answers, appends a `## Human input` section to
   * `progress.md`, and enqueues the next iteration. Rejects with 409 unless
   * the session is waiting for input.
   */
  submitRalphInput(
    workspaceId: string,
    sessionId: string,
    request: RalphInputSubmitRequest,
  ): Promise<RalphResumeResponse> {
    const body: Record<string, unknown> = { answers: request.answers };
    if (request.note) {
      body.note = request.note;
    }
    Object.assign(body, buildRalphAiSelectionBody(request));
    return this.transport.request<RalphResumeResponse>(
      `/workspaces/${encodePathSegment(workspaceId)}/ralph-sessions/${encodePathSegment(sessionId)}/input`,
      { method: 'POST', body },
    );
  }

  /**
   * Stop a Ralph session waiting for input. The session completes with
   * terminal reason `USER_STOPPED`; Submit PR stays available.
   */
  stopRalphSession(workspaceId: string, sessionId: string): Promise<RalphStopResponse> {
    return this.transport.request<RalphStopResponse>(
      `/workspaces/${encodePathSegment(workspaceId)}/ralph-sessions/${encodePathSegment(sessionId)}/stop`,
      { method: 'POST' },
    );
  }

  /**
   * Submit all commits made by a completed Ralph session as a GitHub pull
   * request. Enqueues an autopilot submit job attached to the session and
   * appends a `submits[]` record to its journal. Only valid when the session
   * `phase` is `complete`; the server rejects concurrent submits with 409.
   */
  submitRalphPr(workspaceId: string, sessionId: string): Promise<RalphSubmitPrResponse> {
    return this.transport.request<RalphSubmitPrResponse>(
      `/workspaces/${encodePathSegment(workspaceId)}/ralph-sessions/${encodePathSegment(sessionId)}/submit-pr`,
      { method: 'POST' },
    );
  }

  syncMyWork(request: MyWorkSyncRequest = {}): Promise<MyWorkSyncResponse> {
    return this.transport.request<MyWorkSyncResponse>('/my-work/sync', { method: 'POST', body: { ...request } });
  }

  generateMyWorkSummary(): Promise<MyWorkSummaryResponse> {
    return this.transport.request<MyWorkSummaryResponse>('/my-work/generate-summary', { method: 'POST' });
  }

  syncMyLife(request: MyLifeSyncRequest = {}): Promise<MyLifeSyncResponse> {
    return this.transport.request<MyLifeSyncResponse>('/my-life/sync', { method: 'POST', body: { ...request } });
  }

  generateMyLifeSummary(): Promise<MyLifeSummaryResponse> {
    return this.transport.request<MyLifeSummaryResponse>('/my-life/generate-summary', { method: 'POST' });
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

function buildRalphAiSelectionBody(request: RalphResumeRequest): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  if (request.provider) {
    body.provider = request.provider;
  }
  const config: Record<string, unknown> = {};
  if (request.config?.model) {
    config.model = request.config.model;
  }
  if (request.config?.reasoningEffort) {
    config.reasoningEffort = request.config.reasoningEffort;
  }
  if (request.config?.effortTier) {
    config.effortTier = request.config.effortTier;
  }
  if (Object.keys(config).length > 0) {
    body.config = config;
  }
  if (request.autoProviderRouting === true) {
    body.autoProviderRouting = true;
  }
  return body;
}
