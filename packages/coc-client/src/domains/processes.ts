import type {
  AIProcess,
  CreateProcessRequest,
  CreatePendingProcessMessageResponse,
  ProcessListQuery,
  PendingProcessMessage,
  PinnedTurnsResponse,
  ProcessMessageRequest,
  ProcessMessageResponse,
} from '@plusplusoneplusplus/coc-shared/coc';
import type { CocRequestOptions, NormalizedCocClientOptions, RequestAdapter } from '../types';
import { encodePathSegment } from '../url';

/**
 * Chat writes over REST. Chat reads (get, history pages, lists, summaries,
 * search) and the live stream are ChatService / EventService RPCs
 * (`createChatReadsFacade` and `openChatStream`).
 */
export class ProcessesClient {
  constructor(
    private readonly transport: RequestAdapter,
    private readonly options: NormalizedCocClientOptions,
  ) {}

  create(request: CreateProcessRequest): Promise<AIProcess> {
    return this.transport.request<AIProcess>('/processes', { method: 'POST', body: request });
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

  pinnedTurns(processId: string, query?: Pick<ProcessListQuery, 'workspace'>, options?: Pick<CocRequestOptions, 'signal'>): Promise<PinnedTurnsResponse> {
    return this.transport.request<PinnedTurnsResponse>(`/processes/${encodePathSegment(processId)}/turns/pinned`, {
      query,
      ...(options?.signal ? { signal: options.signal } : {}),
    });
  }
}
