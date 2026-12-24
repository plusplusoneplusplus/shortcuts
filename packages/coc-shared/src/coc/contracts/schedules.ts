import type { RepoEventKind, RepoEventTrigger } from '../repo-events';
import { SCHEDULE_CHAT_POLICIES } from '../generated-reference-types';

export type ScheduleStatus = 'active' | 'paused' | 'stopped' | string;
export type ScheduleOnFailure = 'notify' | 'stop' | string;
export type ScheduleTargetType = 'prompt' | 'script';
export type ScheduleMode = 'ask' | 'autopilot';
export type ScheduleProvider = 'copilot' | 'codex' | 'claude' | 'freehand';
export type ScheduleSource = 'user' | 'repo';
export type ScheduleRunTrigger = 'cron' | 'api' | 'event' | 'manual';
/**
 * Which chat a run uses. `new-per-run` (the default) starts a fresh chat each
 * time; `one-per-item` sends repo-event runs for the same PR or issue into the
 * chat the first such run started.
 */
export type ScheduleChatPolicy = typeof SCHEDULE_CHAT_POLICIES[number];
export { SCHEDULE_CHAT_POLICIES } from '../generated-reference-types';

/** The API trigger, when on. The token itself is shown only when created. */
export interface ScheduleApiTrigger {
  createdAt: string;
}

export interface Schedule {
  id: string;
  name: string;
  target: string;
  targetType?: ScheduleTargetType;
  /** Recurring trigger; null when the schedule has none. */
  cron: string | null;
  cronDescription: string | null;
  /** IANA zone the server reads `cron` in; absent when the server did not say. */
  cronTimeZone?: string;
  /** Why a new or changed expression like this is refused. Set only for a schedule saved with a wrong one. */
  cronError?: string;
  /** With `cronError`: the saved expression still runs as the server reads it, so it is not "never runs". */
  cronStillRuns?: boolean;
  /** API trigger; null when off. */
  api: ScheduleApiTrigger | null;
  /** Repo-event triggers; empty when none. */
  events: RepoEventTrigger[];
  params: Record<string, string>;
  onFailure: ScheduleOnFailure;
  status: ScheduleStatus;
  isRunning: boolean;
  nextRun: string | null;
  /** Latest run returned with the schedule listing, when available. */
  lastRun?: ScheduleRunRecord;
  createdAt: string;
  outputFolder?: string;
  model?: string;
  mode?: ScheduleMode;
  provider?: ScheduleProvider;
  /** Absent means `new-per-run`. */
  chatPolicy?: ScheduleChatPolicy;
  source?: ScheduleSource;
}

export interface ScheduleRunRecord {
  id: string;
  scheduleId: string;
  repoId?: string;
  startedAt: string;
  completedAt?: string;
  status: 'running' | 'completed' | 'failed' | 'missed' | string;
  /** What started the run. */
  trigger: ScheduleRunTrigger;
  /** One line describing the firing, such as the start of the API payload. */
  summary?: string;
  error?: string;
  durationMs?: number;
  processId?: string;
  taskId?: string;
  exitCode?: number;
  stdout?: string;
  stderr?: string;
}

export interface CreateScheduleRequest {
  name: string;
  target: string;
  /** Omit for a schedule that runs only on other triggers or by hand. */
  cron?: string;
  events?: RepoEventTrigger[];
  params?: Record<string, string>;
  onFailure?: ScheduleOnFailure;
  status?: ScheduleStatus;
  targetType?: ScheduleTargetType;
  outputFolder?: string;
  model?: string;
  mode?: ScheduleMode;
  provider?: ScheduleProvider;
  chatPolicy?: ScheduleChatPolicy;
}

export interface UpdateScheduleRequest {
  name?: string;
  target?: string;
  /** `null` removes the recurring trigger. */
  cron?: string | null;
  /** `null` or `[]` removes every event trigger. */
  events?: RepoEventTrigger[] | null;
  params?: Record<string, string>;
  onFailure?: ScheduleOnFailure;
  status?: ScheduleStatus;
  targetType?: ScheduleTargetType;
  outputFolder?: string;
  model?: string;
  mode?: ScheduleMode;
  provider?: ScheduleProvider;
  chatPolicy?: ScheduleChatPolicy;
}

/** Why a repo event matched a schedule's event kind but started no run. */
export type RepoEventSkipReason = 'filtered' | 'duplicate' | 'loop-guard' | 'cap' | 'queue-full';

export interface RepoEventSkip {
  at: string;
  event: RepoEventKind;
  action: string;
  summary: string;
  url: string;
  reason: RepoEventSkipReason;
}

/** Where a workspace's repo events come from, and whether polling works. */
export interface RepoEventSourceStatus {
  /** `idle`: no active schedule here has event triggers, so nothing is polled. */
  state: 'idle' | 'ok' | 'unavailable' | 'error';
  /** `owner/repo` when resolved. */
  repo?: string;
  /** Why polling is unavailable or failing. */
  reason?: string;
  lastPolledAt?: string;
}

/** GET /schedules/:id/events */
export interface ScheduleEventsResponse {
  source: RepoEventSourceStatus;
  /** Newest first, kept 7 days. */
  skips: RepoEventSkip[];
}
