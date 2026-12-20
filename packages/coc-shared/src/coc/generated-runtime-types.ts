/** Generated from Rust runtime helpers. Do not edit. */

export const ASK_USER_TEXTAREA_MAX_BYTES = 32768 as const;

export const CHAT_FOLDER_COLORS = [
    "purple",
    "green",
    "amber",
    "blue",
    "red",
    "pink"
] as const;

export const DEFAULT_CHAT_FOLDER_COLOR = "blue" as const;

export const MAX_CHAT_FOLDER_NAME_LENGTH = 60 as const;

export const PROMPT_NOT_DELIVERED_REASON = "Your message did not reach the agent: the turn ended before it took the message, also after one automatic retry." as const;

export const RESIDUAL_TASKS_STATUS_PREFIX = "Reply finished · still running: " as const;

export const RESTART_RESUME_METADATA_KEY = "restartResume" as const;

export const RESTART_RESUME_WAKEUP_PREFIX = "restart-resume_" as const;

export const SANDBOX_CLOSED_MESSAGE = "This thread's sandbox was closed. Start a new thread to continue." as const;

export const STOPPED_CHAT_STRICT_RESUME_FAILED_MESSAGE = "This stopped chat cannot be continued because the saved SDK session could not be resumed. Start a new chat manually." as const;

export const STOPPED_CHAT_STRICT_RESUME_FAILED_REASON = "strict-resume-failed" as const;

export const TaskDefs = {
    "chat": {
        "exclusive": false,
        "kind": "chat",
        "label": "Chat",
        "visible": true
    },
    "runWorkflow": {
        "exclusive": true,
        "kind": "run-workflow",
        "label": "Run Workflow",
        "visible": true
    },
    "runScript": {
        "exclusive": true,
        "kind": "run-script",
        "label": "Run Script",
        "visible": true
    },
    "prClassification": {
        "exclusive": false,
        "kind": "pr-classification",
        "label": "PR Classification",
        "visible": false
    },
    "dreamRun": {
        "exclusive": false,
        "kind": "dream-run",
        "label": "Dream Run",
        "visible": true
    }
} as const;

export const VALID_ENQUEUE_KIND_VALUES = [
    "chat",
    "run-workflow",
    "run-script",
    "dream-run"
] as const;

export const VISIBLE_TASK_TYPE_LABELS = {
    "chat": "Chat",
    "dream-run": "Dream Run",
    "run-script": "Run Script",
    "run-workflow": "Run Workflow"
} as const;

export interface TaskTypeDef {
  kind: string
  label: string
  exclusive: boolean
  visible: boolean
}

export interface CommitChatContext {
  commitHash: string
  commitMessage?: string
}

export interface PullRequestChatContext {
  prId: string
  repoId?: string
  prNumber?: number
  prTitle?: string
  originId?: string
}

export interface StoppedChatResumeState {
  resumable: boolean
  reason?: 'strict-resume-failed'
  message?: string
  failedAt?: string
  sdkSessionId?: string
}

export interface RestartResumeState {
  interruptedAt: string
  firesAt: string
  attempt: number
  wakeupId: string
  fired?: boolean
}

export interface ResidualTask {
  type?: string
  description?: string
}

export interface ChecklistStep {
  text: string
  status: 'done' | 'in_progress' | 'pending'
}

export interface Checklist {
  title?: string
  steps: Array<ChecklistStep>
}

export interface ChecklistToolCall {
  id?: string
  toolName?: string
  name?: string
  args?: unknown
  result?: unknown
  status?: string
}

export type ChecklistStepStatus = ChecklistStep['status'];
export type ChatFolderColor = typeof CHAT_FOLDER_COLORS[number];
export type ValidationResult<T> = { ok: true; value: T } | { ok: false; error: string };
export interface ChecklistTurn { role: string; timeline?: ReadonlyArray<{ toolCall?: ChecklistToolCall } | null | undefined>; toolCalls?: readonly ChecklistToolCall[]; }
