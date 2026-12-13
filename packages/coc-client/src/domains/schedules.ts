import type {
  CreateScheduleApiTokenResponse,
  MoveScheduleRequest,
  RefineScheduleInstructionsRequest,
  RefineScheduleInstructionsResponse,
  ScheduleEventsResponse,
  ScheduleMutationResponse,
} from '../contracts';
import type { CocRequestOptions, RequestAdapter } from '../types';
import { encodePathSegment } from '../url';

function schedulesPath(workspaceId: string, suffix = ''): string {
  return `/workspaces/${encodePathSegment(workspaceId)}/schedules${suffix}`;
}

function schedulePath(workspaceId: string, scheduleId: string, suffix = ''): string {
  return schedulesPath(workspaceId, `/${encodePathSegment(scheduleId)}${suffix}`);
}

/**
 * The schedule routes AutomationService did not replace: move, refine, the API
 * trigger token and fire path, and repo-event status. List, create, update,
 * delete, run and history are AutomationService RPCs (`@plusplusoneplusplus/coc-api`).
 */
export class SchedulesClient {
  constructor(private readonly transport: RequestAdapter) {}

  move(workspaceId: string, scheduleId: string, destination: MoveScheduleRequest['destination']): Promise<ScheduleMutationResponse> {
    return this.transport.request<ScheduleMutationResponse>(schedulePath(workspaceId, scheduleId, '/move'), {
      method: 'POST',
      body: { destination },
    });
  }

  /**
   * Ask AI to refine a prompt routine's free-text instructions into a clearer,
   * well-structured prompt. Scoped per workspace; abortable via `options.signal`.
   */
  refine(
    workspaceId: string,
    request: RefineScheduleInstructionsRequest,
    options: Pick<CocRequestOptions, 'signal' | 'timeoutMs'> = {},
  ): Promise<RefineScheduleInstructionsResponse> {
    return this.transport.request<RefineScheduleInstructionsResponse>(schedulesPath(workspaceId, '/refine'), {
      method: 'POST',
      body: {
        instructions: request.instructions,
        hint: request.hint,
        model: request.model,
      },
      signal: options.signal,
      timeoutMs: options.timeoutMs,
    });
  }

  /** Turn on the API trigger, or rotate its token. The token is returned only here. */
  createApiToken(workspaceId: string, scheduleId: string): Promise<CreateScheduleApiTokenResponse> {
    return this.transport.request<CreateScheduleApiTokenResponse>(schedulePath(workspaceId, scheduleId, '/api-token'), {
      method: 'POST',
    });
  }

  /** Turn off the API trigger. */
  deleteApiToken(workspaceId: string, scheduleId: string): Promise<ScheduleMutationResponse> {
    return this.transport.request<ScheduleMutationResponse>(schedulePath(workspaceId, scheduleId, '/api-token'), {
      method: 'DELETE',
    });
  }

  /** Path of the fire endpoint, relative to the server's `/api` root. */
  firePath(workspaceId: string, scheduleId: string): string {
    return schedulePath(workspaceId, scheduleId, '/fire');
  }

  /** Repo-event source status and recently skipped events. */
  events(workspaceId: string, scheduleId: string): Promise<ScheduleEventsResponse> {
    return this.transport.request<ScheduleEventsResponse>(schedulePath(workspaceId, scheduleId, '/events'));
  }
}
