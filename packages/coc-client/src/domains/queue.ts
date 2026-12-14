import type {
  EnqueueTaskRequest,
  EnqueueTaskResponse,
  QueueImagesResponse,
  QueueModelsResponse,
  QueuePauseScope,
  QueueResolvedPromptResponse,
  QueueSummarizeRequest,
  QueueSummarizeResponse,
  QueueStatus,
  QueueTaskResponse,
} from '../contracts';
import type { ChatProvider } from '../contracts/common';
import type { RequestAdapter } from '../types';
import { encodePathSegment } from '../url';

export interface QueueRetryOptions {
  provider?: ChatProvider;
}

export interface QueueQuery {
  workspace?: string;
  repoId?: string;
  type?: string;
}

export interface QueueHistoryQuery extends QueueQuery {
  limit?: number;
  status?: QueueStatus | QueueStatus[];
}

export interface QueueCancelOptions {
  reason?: string;
}

/** Preset hold durations offered for a timed freeze. */
export type QueueFreezeDurationHours = 1 | 2 | 4 | 8 | 24;

export interface QueueFreezeOptions {
  /** Omit for an indefinite freeze. */
  durationHours?: QueueFreezeDurationHours;
}

export interface QueuePauseMarkerRequest {
  afterIndex?: number;
  repoId?: string;
  durationHours?: 1 | 2 | 3 | 4 | 8;
  scope?: QueuePauseScope;
}

export type QueueScope = string | Pick<QueueQuery, 'workspace' | 'repoId'>;

export interface QueuePauseOptions {
  durationHours?: 1 | 2 | 3 | 4 | 8;
  until?: number | string;
}

export class QueueClient {
  constructor(private readonly transport: RequestAdapter) {}

  models(): Promise<QueueModelsResponse> {
    return this.transport.request<QueueModelsResponse>('/queue/models');
  }

  getTask(taskId: string): Promise<QueueTaskResponse> {
    return this.transport.request<QueueTaskResponse>(`/queue/${encodePathSegment(taskId)}`);
  }

  images(taskId: string): Promise<QueueImagesResponse> {
    return this.transport.request<QueueImagesResponse>(`/queue/${encodePathSegment(taskId)}/images`);
  }

  resolvedPrompt(taskId: string): Promise<QueueResolvedPromptResponse> {
    return this.transport.request<QueueResolvedPromptResponse>(`/queue/${encodePathSegment(taskId)}/resolved-prompt`);
  }

  enqueue(request: EnqueueTaskRequest): Promise<EnqueueTaskResponse> {
    return this.transport.request<EnqueueTaskResponse>('/queue', { method: 'POST', body: { ...request } });
  }

  /**
   * Re-run a failed or cancelled task by enqueueing a fresh copy from its
   * preserved payload/config in a new chat. Pass `provider` to restart a chat
   * on a different provider (model/effort then fall back to its defaults).
   */
  retry(taskId: string, options?: QueueRetryOptions): Promise<EnqueueTaskResponse> {
    return this.transport.request<EnqueueTaskResponse>(`/queue/${encodePathSegment(taskId)}/retry`, {
      method: 'POST',
      ...(options?.provider ? { body: { provider: options.provider } } : {}),
    });
  }

  summarize(request: QueueSummarizeRequest): Promise<QueueSummarizeResponse> {
    return this.transport.request<QueueSummarizeResponse>('/queue/summarize', {
      method: 'POST',
      body: {
        processIds: [...request.processIds],
        workspaceId: request.workspaceId,
        userPrompt: request.userPrompt,
        ...(request.lensChat ? { lensChat: request.lensChat } : {}),
      },
    });
  }

  cancel(taskId: string, options?: QueueCancelOptions): Promise<unknown> {
    return this.transport.request(`/queue/${encodePathSegment(taskId)}`, {
      method: 'DELETE',
      body: options?.reason === undefined ? undefined : { reason: options.reason },
    });
  }
}
