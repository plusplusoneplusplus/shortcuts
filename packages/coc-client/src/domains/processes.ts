import type {
  AIProcess,
  ChatProviderId,
  ChatFolderListResponse,
  ChatFolderResponse,
  CreateChatFolderRequest,
  DeleteChatFolderResponse,
  ProcessFolderBatchResponse,
  ProcessFolderResponse,
  UpdateChatFolderRequest,
  AskUserResponseRequest,
  AskUserResponseResponse,
  AutoCompactSettingsRequest,
  AutoCompactSettingsResponse,
  AdditionalInstructionsResponse,
  CompactResult,
  CreateProcessRequest,
  ProcessDetailResponse,
  ProcessGetOptions,
  ProcessTurnsQuery,
  ConversationTurnsPage,
  ConversationToolInventoryResponse,
  CreatePendingProcessMessageResponse,
  ProcessListQuery,
  ProcessListResponse,
  ProcessMetadataPatchRequest,
  PendingProcessMessage,
  PinnedTurnsResponse,
  ProcessForkResponse,
  ProcessMessageRequest,
  ProcessMessageResponse,
  ProcessOutputQuery,
  ProcessOutputResponse,
  ProcessPrewarmResponse,
  ProcessGroupFolderResponse,
  ProcessGroupFolderType,
  ProcessGroupFoldersResponse,
  ProcessGroupPinResponse,
  PinOrderEntry,
  PinOrderResponse,
  ProcessGroupPinsResponse,
  ProcessGroupPinType,
  ProcessResumeCliResponse,
  ProcessSearchQuery,
  ProcessSearchResponse,
  ProcessSummariesResponse,
  PromoteToRalphResult,
  TurnArchiveResponse,
  TurnPinResponse,
  TurnRewindResponse,
  ChatPad,
  ChatPadUpdateRequest,
} from '../contracts';
import { ProcessSseClient } from '../realtime/sse';
import type { CocRequestOptions, NormalizedCocClientOptions, ProcessStreamOptions, QueryPrimitive, RequestAdapter } from '../types';
import { buildApiUrl, encodePathSegment } from '../url';

function serializeListQuery(query?: ProcessListQuery): CocRequestOptions['query'] {
  if (!query) return undefined;
  return {
    ...query,
    status: Array.isArray(query.status) ? serializeArrayQuery(query.status) : query.status,
    exclude: Array.isArray(query.exclude) ? serializeArrayQuery(query.exclude) : query.exclude,
    include: Array.isArray(query.include) ? serializeArrayQuery(query.include) : query.include,
  } as Record<string, QueryPrimitive>;
}

function serializeArrayQuery<T>(value: T[]): string | undefined {
  return value.length > 0 ? value.join(',') : undefined;
}

function serializeOutputQuery(query?: ProcessOutputQuery): CocRequestOptions['query'] {
  if (!query) return undefined;
  return {
    workspace: query.workspace,
    range: query.range,
    offset: query.offset,
  };
}

export class ProcessesClient {
  constructor(
    private readonly transport: RequestAdapter,
    private readonly options: NormalizedCocClientOptions,
  ) {}

  list(query?: ProcessListQuery): Promise<ProcessListResponse> {
    return this.transport.request<ProcessListResponse>('/processes', { query: serializeListQuery(query) });
  }

  summaries(query?: ProcessListQuery, options?: Pick<CocRequestOptions, 'signal'>): Promise<ProcessSummariesResponse> {
    return this.transport.request<ProcessSummariesResponse>('/processes/summaries', {
      query: serializeListQuery(query),
      ...(options?.signal ? { signal: options.signal } : {}),
    });
  }

  search(query: ProcessSearchQuery, options?: Pick<CocRequestOptions, 'signal'>): Promise<ProcessSearchResponse> {
    return this.transport.request<ProcessSearchResponse>('/processes/search', {
      query: serializeListQuery(query),
      signal: options?.signal,
    });
  }

  create(request: CreateProcessRequest): Promise<AIProcess> {
    return this.transport.request<AIProcess>('/processes', { method: 'POST', body: request });
  }

  get(processId: string, query?: ProcessGetOptions & { preview?: boolean }, options?: Pick<CocRequestOptions, 'signal' | 'priority'>): Promise<ProcessDetailResponse> {
    return this.transport.request<ProcessDetailResponse>(`/processes/${encodePathSegment(processId)}`, {
      query: serializeListQuery(query),
      ...(options?.signal ? { signal: options.signal } : {}),
      ...(options?.priority ? { priority: options.priority } : {}),
    });
  }

  listTurns(processId: string, query?: ProcessTurnsQuery, options?: Pick<CocRequestOptions, 'signal' | 'priority'>): Promise<ConversationTurnsPage> {
    return this.transport.request<ConversationTurnsPage>(`/processes/${encodePathSegment(processId)}/turns`, {
      query: query ? { ...query } : undefined,
      ...(options?.signal ? { signal: options.signal } : {}),
      ...(options?.priority ? { priority: options.priority } : {}),
    });
  }

  getToolInventory(processId: string, query: { workspace: string }, options?: Pick<CocRequestOptions, 'signal'>): Promise<ConversationToolInventoryResponse> {
    return this.transport.request<ConversationToolInventoryResponse>(`/processes/${encodePathSegment(processId)}/tool-inventory`, {
      query,
      ...(options?.signal ? { signal: options.signal } : {}),
    });
  }

  update(processId: string, updates: Partial<AIProcess>, query?: Pick<ProcessListQuery, 'workspace'>): Promise<{ process: AIProcess }> {
    return this.transport.request<{ process: AIProcess }>(`/processes/${encodePathSegment(processId)}`, {
      method: 'PATCH',
      query,
      body: updates,
    });
  }

  patchMetadata(processId: string, patch: ProcessMetadataPatchRequest, query?: Pick<ProcessListQuery, 'workspace'>): Promise<{ process: AIProcess }> {
    return this.transport.request<{ process: AIProcess }>(`/processes/${encodePathSegment(processId)}`, {
      method: 'PATCH',
      query,
      body: { metadataPatch: patch },
    });
  }

  delete(processId: string, query?: Pick<ProcessListQuery, 'workspace'>): Promise<void> {
    return this.transport.request<void>(`/processes/${encodePathSegment(processId)}`, { method: 'DELETE', query });
  }

  cancel(processId: string, query?: Pick<ProcessListQuery, 'workspace'>): Promise<{ process: AIProcess }> {
    return this.transport.request<{ process: AIProcess }>(`/processes/${encodePathSegment(processId)}/cancel`, {
      method: 'POST',
      query,
    });
  }

  sendMessage(processId: string, request: ProcessMessageRequest, query?: Pick<ProcessListQuery, 'workspace'>): Promise<ProcessMessageResponse> {
    return this.transport.request<ProcessMessageResponse>(`/processes/${encodePathSegment(processId)}/message`, {
      method: 'POST',
      query,
      body: { ...request },
    });
  }

  createPendingMessage(processId: string, request: Pick<PendingProcessMessage, 'content' | 'mode'>, query?: Pick<ProcessListQuery, 'workspace'>): Promise<CreatePendingProcessMessageResponse> {
    return this.transport.request<CreatePendingProcessMessageResponse>(`/processes/${encodePathSegment(processId)}/pending-messages`, {
      method: 'POST',
      query,
      body: { ...request },
    });
  }

  deletePendingMessage(processId: string, messageId: string, query?: Pick<ProcessListQuery, 'workspace'>): Promise<void> {
    return this.transport.request<void>(
      `/processes/${encodePathSegment(processId)}/pending-messages/${encodePathSegment(messageId)}`,
      { method: 'DELETE', query },
    );
  }

  pinTurn(processId: string, turnIndex: number, pinned: boolean): Promise<TurnPinResponse> {
    return this.transport.request<TurnPinResponse>(`/processes/${encodePathSegment(processId)}/turns/${turnIndex}/pin`, {
      method: 'PATCH',
      body: { pinned },
    });
  }

  archiveTurn(processId: string, turnIndex: number, archived: boolean): Promise<TurnArchiveResponse> {
    return this.transport.request<TurnArchiveResponse>(`/processes/${encodePathSegment(processId)}/turns/${turnIndex}/archive`, {
      method: 'PATCH',
      body: { archived },
    });
  }

  /**
   * Rewind a copilot conversation to an earlier user turn: destructively
   * truncate the SDK session history and hard-delete the CoC turns at and after
   * `turnIndex`. Returns the removed user message's text + images so the caller
   * can repopulate the composer. Rejects (typed error) for non-copilot
   * conversations, non-idle conversations, or turns with no captured anchor.
   */
  rewindTurn(processId: string, turnIndex: number, query?: Pick<ProcessListQuery, 'workspace'>): Promise<TurnRewindResponse> {
    return this.transport.request<TurnRewindResponse>(`/processes/${encodePathSegment(processId)}/turns/${turnIndex}/rewind`, {
      method: 'POST',
      query,
      body: {},
    });
  }

  pin(processId: string, pinned: boolean, query?: Pick<ProcessListQuery, 'workspace'>): Promise<{ process: AIProcess }> {
    return this.transport.request<{ process: AIProcess }>(`/processes/${encodePathSegment(processId)}/pin`, {
      method: 'PATCH',
      body: { pinned },
      query,
    });
  }

  archive(processId: string, archived: boolean, query?: Pick<ProcessListQuery, 'workspace'>): Promise<{ process: AIProcess }> {
    return this.transport.request<{ process: AIProcess }>(`/processes/${encodePathSegment(processId)}/archive`, {
      method: 'PATCH',
      body: { archived },
      query,
    });
  }

  /** Projects look: mark a finished chat resolved, or reopen it. */
  resolve(processId: string, resolved: boolean): Promise<{ id: string; resolution: { resolved: boolean; at: string } }> {
    return this.transport.request<{ id: string; resolution: { resolved: boolean; at: string } }>(`/processes/${encodePathSegment(processId)}/resolve`, {
      method: 'PATCH',
      body: { resolved },
    });
  }

  archiveBatch(ids: string[]): Promise<void> {
    return this.transport.request<void>('/processes/archive', {
      method: 'POST',
      body: { ids: [...ids] },
    });
  }

  unarchiveBatch(ids: string[]): Promise<void> {
    return this.transport.request<void>('/processes/unarchive', {
      method: 'POST',
      body: { ids: [...ids] },
    });
  }

  pinnedTurns(processId: string, query?: Pick<ProcessListQuery, 'workspace'>, options?: Pick<CocRequestOptions, 'signal'>): Promise<PinnedTurnsResponse> {
    return this.transport.request<PinnedTurnsResponse>(`/processes/${encodePathSegment(processId)}/turns/pinned`, {
      query,
      ...(options?.signal ? { signal: options.signal } : {}),
    });
  }

  listChatFolders(workspaceId: string): Promise<ChatFolderListResponse> {
    return this.transport.request<ChatFolderListResponse>(`/workspaces/${encodePathSegment(workspaceId)}/chat-folders`);
  }

  createChatFolder(workspaceId: string, body: CreateChatFolderRequest): Promise<ChatFolderResponse> {
    return this.transport.request<ChatFolderResponse>(`/workspaces/${encodePathSegment(workspaceId)}/chat-folders`, {
      method: 'POST',
      body,
    });
  }

  updateChatFolder(workspaceId: string, folderId: string, body: UpdateChatFolderRequest): Promise<ChatFolderResponse> {
    return this.transport.request<ChatFolderResponse>(
      `/workspaces/${encodePathSegment(workspaceId)}/chat-folders/${encodePathSegment(folderId)}`,
      {
        method: 'PATCH',
        body,
      },
    );
  }

  deleteChatFolder(workspaceId: string, folderId: string): Promise<DeleteChatFolderResponse> {
    return this.transport.request<DeleteChatFolderResponse>(
      `/workspaces/${encodePathSegment(workspaceId)}/chat-folders/${encodePathSegment(folderId)}`,
      { method: 'DELETE' },
    );
  }

  /** File one process into a folder, or unfile it with `null`. */
  setProcessFolder(processId: string, folderId: string | null): Promise<ProcessFolderResponse> {
    return this.transport.request<ProcessFolderResponse>(`/processes/${encodePathSegment(processId)}/folder`, {
      method: 'PATCH',
      body: { folderId },
    });
  }

  /** File a selection of processes into a folder, or unfile them with `null`. */
  setProcessFolderBatch(ids: string[], folderId: string | null): Promise<ProcessFolderBatchResponse> {
    return this.transport.request<ProcessFolderBatchResponse>('/processes/folder', {
      method: 'POST',
      body: { ids, folderId },
    });
  }

  /** Every chat group filed into a folder in this workspace. */
  listGroupFolders(workspaceId: string): Promise<ProcessGroupFoldersResponse> {
    return this.transport.request<ProcessGroupFoldersResponse>(
      `/workspaces/${encodePathSegment(workspaceId)}/group-folders`,
    );
  }

  /**
   * File a whole chat group into a folder, or unfile it with `null`.
   * Membership is keyed on the group, so children added later inherit it.
   */
  setGroupFolder(
    workspaceId: string,
    type: ProcessGroupFolderType,
    groupId: string,
    folderId: string | null,
  ): Promise<ProcessGroupFolderResponse> {
    return this.transport.request<ProcessGroupFolderResponse>(
      `/workspaces/${encodePathSegment(workspaceId)}/group-folders/${encodePathSegment(type)}/${encodePathSegment(groupId)}`,
      {
        method: 'PATCH',
        body: { folderId },
      },
    );
  }

  listGroupPins(workspaceId: string): Promise<ProcessGroupPinsResponse> {
    return this.transport.request<ProcessGroupPinsResponse>(`/workspaces/${encodePathSegment(workspaceId)}/group-pins`);
  }

  pinGroup(workspaceId: string, type: ProcessGroupPinType, groupId: string, pinned: boolean): Promise<ProcessGroupPinResponse> {
    return this.transport.request<ProcessGroupPinResponse>(
      `/workspaces/${encodePathSegment(workspaceId)}/group-pins/${encodePathSegment(type)}/${encodePathSegment(groupId)}`,
      {
        method: 'PATCH',
        body: { pinned },
      },
    );
  }

  /** Reorder the Pinned section: rewrites pin time so entries sort in the given order. */
  setPinOrder(workspaceId: string, entries: PinOrderEntry[]): Promise<PinOrderResponse> {
    return this.transport.request<PinOrderResponse>(`/workspaces/${encodePathSegment(workspaceId)}/pin-order`, {
      method: 'PUT',
      body: { entries: [...entries] },
    });
  }

  /**
   * Resume a process in the CLI. By default (`launch: true`) the server spawns a
   * terminal and returns the full launched command. With `launch: false` the
   * server resolves the provider + working directory but does NOT spawn — it
   * returns the bare, paste-ready resume invocation (no `cd`) for clipboard use.
   */
  resumeCli(processId: string, opts?: { launch?: boolean }): Promise<ProcessResumeCliResponse> {
    const body = typeof opts?.launch === 'boolean' ? { launch: opts.launch } : undefined;
    return this.transport.request<ProcessResumeCliResponse>(`/processes/${encodePathSegment(processId)}/resume-cli`, {
      method: 'POST',
      ...(body ? { body } : {}),
    });
  }

  fork(processId: string, query?: Pick<ProcessListQuery, 'workspace'>): Promise<ProcessForkResponse> {
    return this.transport.request<ProcessForkResponse>(`/processes/${encodePathSegment(processId)}/fork`, {
      method: 'POST',
      query,
      body: {},
    });
  }

  /**
   * Move a chat to another workspace (a project, or the Global workspace). The
   * server copies it there with its transcript and title, with no provider
   * session so the next turn rebuilds context in the new folder, and archives
   * the original.
   */
  move(processId: string, workspaceId: string): Promise<ProcessForkResponse> {
    return this.transport.request<ProcessForkResponse>(`/processes/${encodePathSegment(processId)}/move`, {
      method: 'POST',
      body: { workspaceId },
    });
  }

  /**
   * Compact (summarize) a conversation's live SDK session history to free model
   * context for the next turn. Optional `customInstructions` steer the summary;
   * an empty/omitted value sends a bare `{}` body. CoC's displayed transcript is
   * NOT rewritten. Busy conversations return a durable queued task; idle
   * conversations return the provider result. Unsupported providers reject
   * with 422 when executed.
   */
  compact(
    processId: string,
    customInstructions?: string,
    query?: Pick<ProcessListQuery, 'workspace'>,
  ): Promise<CompactResult> {
    const trimmed = customInstructions?.trim();
    return this.transport.request<CompactResult>(`/processes/${encodePathSegment(processId)}/compact`, {
      method: 'POST',
      query,
      body: trimmed ? { customInstructions: trimmed } : {},
    });
  }

  cancelCompaction(processId: string, query?: Pick<ProcessListQuery, 'workspace'>): Promise<{ cancelled: boolean }> {
    return this.transport.request(`/processes/${encodePathSegment(processId)}/compact`, { method: 'DELETE', query });
  }

  /** Fire a chat's pending usage-limit auto-retry now. Rejects with 404 when none is pending. */
  retryUsageLimitNow(processId: string): Promise<{ ok: true }> {
    return this.transport.request(`/processes/${encodePathSegment(processId)}/usage-limit-retry/now`, { method: 'POST', body: {} });
  }

  /** Cancel a chat's pending usage-limit auto-retry. Rejects with 404 when none is pending. */
  cancelUsageLimitRetry(processId: string): Promise<{ ok: true }> {
    return this.transport.request(`/processes/${encodePathSegment(processId)}/usage-limit-retry`, { method: 'DELETE' });
  }

  /**
   * Save a chat's auto-compact setting (any mode; Refrain job chats reject with
   * 422 AUTO_COMPACT_JOB_MANAGED and follow their job). Saving never compacts
   * immediately; the owning server checks absolute token usage after each
   * persisted response, independently of the model context limit. An explicit
   * PUT replaces unsupported persisted settings without migrating them.
   */
  updateAutoCompact(
    processId: string,
    settings: AutoCompactSettingsRequest,
    query?: Pick<ProcessListQuery, 'workspace'>,
  ): Promise<AutoCompactSettingsResponse> {
    return this.transport.request<AutoCompactSettingsResponse>(`/processes/${encodePathSegment(processId)}/auto-compact`, {
      method: 'PUT',
      query,
      body: settings,
    });
  }

  /** Read a Sentinel conversation's saved additional instructions (`text: ''` when unset). */
  getAdditionalInstructions(processId: string, query?: Pick<ProcessListQuery, 'workspace'>): Promise<AdditionalInstructionsResponse> {
    return this.transport.request<AdditionalInstructionsResponse>(`/processes/${encodePathSegment(processId)}/additional-instructions`, { query });
  }

  /**
   * Save a Sentinel conversation's additional instructions; blank text clears
   * them. Saving never interrupts work: the text applies when context is next
   * built (fresh session or after a successful compaction).
   */
  updateAdditionalInstructions(
    processId: string,
    text: string,
    query?: Pick<ProcessListQuery, 'workspace'>,
  ): Promise<AdditionalInstructionsResponse> {
    return this.transport.request<AdditionalInstructionsResponse>(`/processes/${encodePathSegment(processId)}/additional-instructions`, {
      method: 'PUT',
      query,
      body: { text },
    });
  }

  /** Read a chat's Chat Pad; a chat without a pad returns an empty pad. */
  getPad(processId: string, query?: Pick<ProcessListQuery, 'workspace'>): Promise<ChatPad> {
    return this.transport.request<ChatPad>(`/processes/${encodePathSegment(processId)}/pad`, { query });
  }

  /**
   * Replace a chat's Chat Pad. A stale `expectedRevision` rejects with a
   * `CocApiError` (status 409, code `revision-conflict`) whose `body` holds the
   * current pad.
   */
  updatePad(processId: string, pad: ChatPadUpdateRequest, query?: Pick<ProcessListQuery, 'workspace'>): Promise<ChatPad> {
    return this.transport.request<ChatPad>(`/processes/${encodePathSegment(processId)}/pad`, {
      method: 'PUT',
      query,
      body: pad,
    });
  }

  /** Clear a paused auto-compact state. Unsupported settings reject with 409; does not compact immediately. */
  resumeAutoCompact(processId: string, query?: Pick<ProcessListQuery, 'workspace'>): Promise<AutoCompactSettingsResponse> {
    return this.transport.request<AutoCompactSettingsResponse>(`/processes/${encodePathSegment(processId)}/auto-compact/resume`, {
      method: 'POST',
      query,
      body: {},
    });
  }

  /**
   * Pre-warm the provider client for a conversation's next turn — without
   * creating a session. Fire when the user starts typing a follow-up so the
   * next send reuses a live process. Best-effort: a `warming: false` result is
   * normal (e.g. the provider can't stay warm) and not an error.
   */
  prewarm(
    processId: string,
    options?: Pick<ProcessListQuery, 'workspace'> & { provider?: ChatProviderId },
  ): Promise<ProcessPrewarmResponse> {
    const query = options?.workspace ? { workspace: options.workspace } : undefined;
    return this.transport.request<ProcessPrewarmResponse>(`/processes/${encodePathSegment(processId)}/prewarm`, {
      method: 'POST',
      query,
      body: options?.provider ? { provider: options.provider } : {},
    });
  }

  /**
   * Promote a completed ask-mode chat into a Ralph session in place.
   * Attaches a grilling-phase ralph context to the existing process and
   * enqueues a synthesis follow-up turn against the same processId.
   */
  promoteToRalph(
    processId: string,
    options?: { workspaceId?: string; extraGuidance?: string },
  ): Promise<PromoteToRalphResult> {
    const query = options?.workspaceId ? { workspace: options.workspaceId } : undefined;
    const body: { workspaceId?: string; extraGuidance?: string } = {};
    if (options?.workspaceId) body.workspaceId = options.workspaceId;
    if (options?.extraGuidance && options.extraGuidance.trim().length > 0) {
      body.extraGuidance = options.extraGuidance;
    }
    return this.transport.request<PromoteToRalphResult>(
      `/processes/${encodePathSegment(processId)}/promote-to-ralph`,
      { method: 'POST', query, body },
    );
  }

  output(processId: string, query?: ProcessOutputQuery): Promise<ProcessOutputResponse | string> {
    return this.transport.request<ProcessOutputResponse | string>(`/processes/${encodePathSegment(processId)}/output`, {
      query: serializeOutputQuery(query),
    });
  }

  askUserResponse(processId: string, request: AskUserResponseRequest): Promise<AskUserResponseResponse> {
    return this.transport.request<AskUserResponseResponse>(`/processes/${encodePathSegment(processId)}/ask-user-response`, {
      method: 'POST',
      body: { ...request },
    });
  }

  streamUrl(processId: string, query?: Pick<ProcessListQuery, 'workspace'>): string {
    return buildApiUrl(this.options.baseUrl, this.options.apiBasePath, `/processes/${encodePathSegment(processId)}/stream`, query);
  }

  stream(processId: string, options: ProcessStreamOptions): { close: () => void } {
    return new ProcessSseClient(this.options).stream(processId, options);
  }
}
