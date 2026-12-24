/**
 * Shared schedule types extracted from schedule-manager so that the
 * decomposed collaborators (run history, executor, watcher) can import
 * them without depending on the manager itself.
 */

import type { RepoEvent, RepoEventTrigger, ScheduleChatPolicy } from '@plusplusoneplusplus/coc-shared/coc';
import type {
    NativeRepoScheduleOverrideStore, NativeRepoScheduleOverrides, NativeScheduleRunStore,
} from '@plusplusoneplusplus/coc-native';
import type { TargetType, ChatMode, ChatProvider } from '../tasks/task-types';

export type ScheduleStatus = 'active' | 'paused' | 'stopped';
export type ScheduleOnFailure = 'notify' | 'stop';

/** How a run was started. */
export type ScheduleRunTrigger = 'cron' | 'api' | 'event' | 'manual';

/**
 * The API trigger: a per-schedule bearer token that may POST to the fire
 * endpoint. Only the SHA-256 hash is stored; the token itself is shown once.
 */
export interface ScheduleApiTrigger {
    tokenHash: string;
    createdAt: string;
}

/**
 * A saved prompt (or script) and the triggers that start it. A schedule with
 * no `cron`, `api` or `events` runs only when started by hand.
 */
export interface ScheduleEntry {
    id: string;
    name: string;
    target: string;
    /** Recurring trigger. Absent when the schedule runs only on other triggers. */
    cron?: string;
    /** API trigger. Absent when the schedule cannot be fired over HTTP. */
    api?: ScheduleApiTrigger;
    /** Repo-event triggers (GitHub PRs, issues, releases, workflow runs). Absent when none. */
    events?: RepoEventTrigger[];
    params: Record<string, string>;
    onFailure: ScheduleOnFailure;
    status: ScheduleStatus;
    createdAt: string;
    targetType?: TargetType;   // defaults to 'prompt' when absent
    outputFolder?: string;     // output folder path prepended to prompt for prompt-type schedules
    model?: string;            // optional model override for prompt-type schedules
    mode?: ChatMode;           // chat mode for prompt-type schedules; defaults to 'autopilot'
    provider?: ChatProvider;   // optional AI provider override for prompt-type schedules; defaults to server default
    /** `one-per-item`: repo-event runs for the same PR or issue continue one chat. Absent = a new chat per run. */
    chatPolicy?: Exclude<ScheduleChatPolicy, 'new-per-run'>;
    /** 'user' = stored in schedules.json; 'repo' = loaded from .github/schedules/ */
    source?: 'user' | 'repo';
}

/** What started a run, and any text the caller sent with it. */
export interface ScheduleFire {
    trigger: ScheduleRunTrigger;
    /** Untrusted run-specific text (API body, Run now text, repo event JSON). */
    text?: string;
    /** One line for run history; defaults to the first line of `text`. */
    summary?: string;
    /** The repo event that fired the run; its identifying fields are named in the prompt. */
    event?: RepoEvent;
    /** Called once the run this fire started has finished, or the fire was dropped. */
    onSettled?: () => void;
}

export interface ScheduleRunRecord {
    id: string;
    scheduleId: string;
    repoId: string;
    startedAt: string;
    completedAt?: string;
    status: 'running' | 'completed' | 'failed' | 'cancelled' | 'missed';
    /** What started the run. */
    trigger: ScheduleRunTrigger;
    /** One line describing the firing event, e.g. the start of the API payload. */
    summary?: string;
    error?: string;
    durationMs?: number;
    processId?: string;
    taskId?: string;
    ralphSessionId?: string;
}

export interface ScheduleChangeEvent {
    type:
        | 'schedule-added'
        | 'schedule-updated'
        | 'schedule-removed'
        | 'schedule-triggered'
        | 'schedule-run-complete';
    repoId: string;
    scheduleId: string;
    schedule?: ScheduleEntry;
    run?: ScheduleRunRecord;
}

/** Run history in the shared `processes.db` (coc-native's store). */
export type ScheduleRunStore = NativeScheduleRunStore<ScheduleRunRecord>;

/**
 * Machine-local state of repo schedules (status and API trigger), in
 * `~/.coc/repos/<workspaceId>/repo-schedule-overrides.json`: repo schedules
 * are git-managed, so this state stays out of the checked-in YAML.
 */
export type RepoScheduleOverrideStore = NativeRepoScheduleOverrideStore<ScheduleStatus, ScheduleApiTrigger>;
export type RepoScheduleOverrides = NativeRepoScheduleOverrides<ScheduleStatus, ScheduleApiTrigger>;
