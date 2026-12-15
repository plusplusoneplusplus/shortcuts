import type { RequestAdapter } from '../types';
import { encodePathSegment } from '../url';

function schedulesPath(workspaceId: string, suffix = ''): string {
  return `/workspaces/${encodePathSegment(workspaceId)}/schedules${suffix}`;
}

function schedulePath(workspaceId: string, scheduleId: string, suffix = ''): string {
  return schedulesPath(workspaceId, `/${encodePathSegment(scheduleId)}${suffix}`);
}

/**
 * The schedule route AutomationService does not replace: the API trigger's
 * fire path, which outside callers hit with a bearer token. Everything else
 * is AutomationService (`@plusplusoneplusplus/coc-api`).
 */
export class SchedulesClient {
  constructor(private readonly transport: RequestAdapter) {}

  /** Path of the fire endpoint, relative to the server's `/api` root. */
  firePath(workspaceId: string, scheduleId: string): string {
    return schedulePath(workspaceId, scheduleId, '/fire');
  }
}
