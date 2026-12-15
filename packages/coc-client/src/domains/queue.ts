import type {
  EnqueueTaskRequest,
  EnqueueTaskResponse,
  QueuePauseScope,
  QueueStatus,
} from '../contracts';
import type { ChatProvider } from '../contracts/common';
import type { RequestAdapter } from '../types';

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

/**
 * The REST half of the queue that has not moved to ChatService yet. Task
 * reads, images, resolved prompts, retry, summarize and cancel are ChatService
 * RPCs now (coc-api `createQueueFacade`).
 */
export class QueueClient {
  constructor(private readonly transport: RequestAdapter) {}

  enqueue(request: EnqueueTaskRequest): Promise<EnqueueTaskResponse> {
    return this.transport.request<EnqueueTaskResponse>('/queue', { method: 'POST', body: { ...request } });
  }
}
