import type {
  AIProcess,
  ChatProviderId,
  ChatFolderListResponse,
  ChatFolderResponse,
  CreateChatFolderRequest,
  DeleteChatFolderResponse,
  UpdateChatFolderRequest,
  AskUserResponseRequest,
  AskUserResponseResponse,
  CreateProcessRequest,
  ProcessDetailResponse,
  ProcessGetOptions,
  ProcessTurnsQuery,
  ConversationTurnsPage,
  CreatePendingProcessMessageResponse,
  ProcessListQuery,
  ProcessListResponse,
  PendingProcessMessage,
  PinnedTurnsResponse,
  ProcessMessageRequest,
  ProcessMessageResponse,
  ProcessOutputQuery,
  ProcessOutputResponse,
  ProcessGroupFolderResponse,
  ProcessGroupFolderType,
  ProcessGroupFoldersResponse,
  ProcessGroupPinResponse,
  PinOrderEntry,
  PinOrderResponse,
  ProcessGroupPinsResponse,
  ProcessGroupPinType,
  ProcessSearchQuery,
  ProcessSearchResponse,
  ProcessSummariesResponse,
  PromoteToRalphResult,
  TurnArchiveResponse,
  TurnPinResponse,
  TurnRewindResponse,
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
