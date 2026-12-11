import type { RepoEventKind, RepoEventTrigger } from '../repo-events';

export type ScheduleStatus = 'active' | 'paused' | 'stopped' | string;
export type ScheduleOnFailure = 'notify' | 'stop' | string;
export type ScheduleTargetType = 'prompt' | 'script';
export type ScheduleMode = 'ask' | 'autopilot';
export type ScheduleProvider = 'copilot' | 'codex' | 'claude' | 'opencode' | 'freehand';
export type ScheduleSource = 'user' | 'repo';
export type ScheduleRunTrigger = 'cron' | 'api' | 'event' | 'manual';
/**
 * Which chat a run uses. `new-per-run` (the default) starts a fresh chat each
 * time; `one-per-item` sends repo-event runs for the same PR or issue into the
 * chat the first such run started.
 */
export type ScheduleChatPolicy = 'new-per-run' | 'one-per-item';
export const SCHEDULE_CHAT_POLICIES: readonly ScheduleChatPolicy[] = ['new-per-run', 'one-per-item'];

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
  /** API trigger; null when off. */
  api: ScheduleApiTrigger | null;
  /** Repo-event triggers; empty when none. */
  events: RepoEventTrigger[];
  params: Record<string, string>;
  onFailure: ScheduleOnFailure;
  status: ScheduleStatus;
  isRunning: boolean;
  nextRun: string | null;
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

export interface ListSchedulesResponse {
  schedules: Schedule[];
}

export interface ScheduleMutationResponse {
  schedule: Schedule;
}

export interface DeleteScheduleResponse {
  deleted: boolean;
}

export interface RunScheduleResponse {
  run: ScheduleRunRecord;
}

export interface ScheduleHistoryResponse {
  history: ScheduleRunRecord[];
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

export interface RunScheduleRequest {
  /** Optional run-specific context, passed to the agent as untrusted data. */
  text?: string;
}

/** POST /schedules/:id/fire body. Sent with `Authorization: Bearer <token>`. */
export interface FireScheduleRequest {
  text?: string;
}

export type FireScheduleResponse =
  | { status: 'started'; runId: string; processId: string | null }
  | { status: 'queued'; position: number };

export interface CreateScheduleApiTokenResponse {
  /** Shown once; only its hash is stored. */
  token: string;
  schedule: Schedule;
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

export interface MoveScheduleRequest {
  destination: ScheduleSource;
}

export interface RefineScheduleInstructionsRequest {
  /** The current free-text instructions to refine. */
  instructions: string;
  /** Optional guidance describing how the AI should improve the instructions. */
  hint?: string;
  /** Optional model override; defaults to the active provider's model. */
  model?: string;
}

export interface RefineScheduleInstructionsResponse {
  /** The refined instructions. */
  refined: string;
  /** The raw AI response before fence stripping. */
  raw?: string;
}
