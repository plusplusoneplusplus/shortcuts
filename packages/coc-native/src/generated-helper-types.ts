/** Generated from Rust shared helper bindings. Do not edit. */
export const BROWSER_ACTIONS = [
    "tabs",
    "open",
    "select",
    "snapshot",
    "read",
    "click",
    "type",
    "select_option",
    "press",
    "scroll",
    "navigate",
    "wait",
    "screenshot",
    "eval",
    "frames",
    "paste_html",
    "request_human"
] as const;

export const BROWSER_SCHEMA_CHAR_BUDGET = 1800 as const;

export const BROWSER_TOOL_DESCRIPTION = "Only in /browser mode; otherwise never call. tabs; open(url,newTab?); select(tab); snapshot(ref?,all?); read(ref?|frame?,offset?); click(ref); type(ref,text,submit?); select_option(ref,value); press(key,frame?); scroll(ref?|direction,frame?); navigate(direction:back|forward|reload); wait(text,frame?)|wait(ms); eval(js,frame?); frames(offset?); paste_html(ref,html,text,replaceClipboard?). Rich paste requires enabled support and focused selection; replaces clipboard only with permission. request_human(text) pauses browser activity privately until the person explicitly returns control. Ref/frame are exclusive. Use returned refs; frames require enabled support. screenshot(ref?,format?,view?) only on request; JPEG default. Saves file; reply with returned markdown. view=true attaches pixels." as const;

export const BROWSER_TOOL_PARAMETERS = {
    "additionalProperties": false,
    "properties": {
        "action": {
            "enum": [
                "tabs",
                "open",
                "select",
                "snapshot",
                "read",
                "click",
                "type",
                "select_option",
                "press",
                "scroll",
                "navigate",
                "wait",
                "screenshot",
                "eval",
                "frames",
                "paste_html",
                "request_human"
            ],
            "type": "string"
        },
        "all": {
            "type": "boolean"
        },
        "direction": {
            "type": "string"
        },
        "format": {
            "enum": [
                "jpeg",
                "png"
            ],
            "type": "string"
        },
        "frame": {
            "type": "string"
        },
        "html": {
            "type": "string"
        },
        "js": {
            "type": "string"
        },
        "key": {
            "type": "string"
        },
        "ms": {
            "type": "integer"
        },
        "newTab": {
            "type": "boolean"
        },
        "offset": {
            "type": "integer"
        },
        "ref": {
            "type": "string"
        },
        "replaceClipboard": {
            "type": "boolean"
        },
        "submit": {
            "type": "boolean"
        },
        "tab": {
            "type": "string"
        },
        "text": {
            "type": "string"
        },
        "url": {
            "type": "string"
        },
        "value": {
            "type": "string"
        },
        "view": {
            "type": "boolean"
        }
    },
    "required": [
        "action"
    ],
    "type": "object"
} as const;

export const FEATURE_CARD_GROUPS = [
    {
        "heading": "Dashboard Modules",
        "id": "dashboard",
        "testId": "feature-group-dashboard"
    },
    {
        "heading": "Layout & Navigation",
        "id": "uiGeneral",
        "testId": "feature-group-ui-general"
    },
    {
        "heading": "Chat Interface",
        "id": "uiChat",
        "testId": "feature-group-ui-chat"
    },
    {
        "heading": "Editors & Files",
        "id": "editorFiles",
        "testId": "feature-group-editor-files"
    },
    {
        "heading": "Development Tools",
        "id": "devTools",
        "testId": "feature-group-dev-tools"
    },
    {
        "heading": "Work Items",
        "id": "workItems",
        "testId": "feature-group-work-items"
    },
    {
        "heading": "AI Execution Modes",
        "id": "aiModes",
        "testId": "feature-group-ai-modes"
    },
    {
        "heading": "Code Review & Collaboration",
        "id": "review",
        "testId": "feature-group-review"
    },
    {
        "heading": "Infrastructure",
        "id": "infrastructure",
        "testId": "feature-group-infrastructure"
    },
    {
        "heading": "AI Browser Control",
        "id": "browserAutomation",
        "testId": "feature-group-browser-automation"
    },
    {
        "heading": "Pages & Previews",
        "id": "browserPages",
        "testId": "feature-group-browser-pages"
    },
    {
        "heading": "Messages",
        "id": "teamsMessages",
        "testId": "feature-group-teams-messages"
    },
    {
        "heading": "Teams channel bridge",
        "id": "teamsBridge",
        "testId": "feature-group-teams-bridge"
    },
    {
        "heading": "IC3 @coc own commands",
        "id": "teamsOwnCommands",
        "testId": "feature-group-teams-own-commands"
    },
    {
        "heading": "Reaction delegation",
        "id": "teamsReactionDelegation",
        "testId": "feature-group-teams-reaction-delegation"
    },
    {
        "heading": "Outbound compliance",
        "id": "teamsOutboundCompliance",
        "testId": "feature-group-teams-outbound-compliance"
    },
    {
        "heading": "Sandboxes",
        "id": "sandboxes",
        "testId": "feature-group-sandboxes"
    },
    {
        "heading": "Voice dictation",
        "id": "voice",
        "testId": "feature-group-voice"
    }
] as const;

export const FEATURE_SETTING_TABS = [
    "ai",
    "chat",
    "appearance",
    "features",
    "integrations",
    "teamsMessages",
    "teams",
    "browser",
    "server",
    "sandboxes",
    "voice"
] as const;

export const MAX_REPO_EVENT_FILTERS = 10 as const;

export const MAX_REPO_EVENT_TRIGGERS = 10 as const;

export const REPO_EVENT_ACTIONS = {
    "pull_request": [
        "opened",
        "closed",
        "merged",
        "reopened",
        "synchronize",
        "labeled",
        "unlabeled",
        "ready_for_review",
        "converted_to_draft",
        "edited"
    ],
    "issues": [
        "opened",
        "closed",
        "reopened",
        "labeled",
        "unlabeled",
        "assigned",
        "edited"
    ],
    "release": [
        "published",
        "created",
        "edited",
        "deleted"
    ],
    "workflow_run": [
        "completed"
    ]
} as const;

export const REPO_EVENT_FILTER_FIELDS = {
    "pull_request": [
        "author",
        "title",
        "body",
        "base",
        "head",
        "labels",
        "draft",
        "merged"
    ],
    "issues": [
        "author",
        "title",
        "body",
        "labels"
    ],
    "release": [
        "author",
        "title",
        "body",
        "tag",
        "draft"
    ],
    "workflow_run": [
        "author",
        "workflow",
        "conclusion",
        "branch"
    ]
} as const;

export const REPO_EVENT_FILTER_OPS = [
    "equals",
    "contains",
    "starts_with",
    "one_of",
    "not_one_of",
    "matches"
] as const;

export const SCRUB_CRON_PRESETS = [
    {
        "cron": "0 */6 * * *",
        "label": "Every 6h"
    },
    {
        "cron": "0 */12 * * *",
        "label": "Every 12h"
    },
    {
        "cron": "0 9 * * *",
        "label": "Every 24h"
    }
] as const;

export const SCRUB_DEFAULT_CRON = "0 9 * * *" as const;

export const SCRUB_MIN_INTERVAL_MS = 3600000 as const;

export const USAGE_LIMIT_RETRY_METADATA_KEY = "usageLimitRetry" as const;

export const USAGE_LIMIT_RETRY_WAKEUP_PREFIX = "usage-retry_" as const;

export const WORKSPACE_PREVIEW_BINARY_EXTENSIONS = [
    "mp3",
    "mp4",
    "avi",
    "mov",
    "mkv",
    "wav",
    "flac",
    "zip",
    "tar",
    "gz",
    "bz2",
    "7z",
    "rar",
    "pdf",
    "doc",
    "docx",
    "xls",
    "xlsx",
    "ppt",
    "pptx",
    "exe",
    "dll",
    "so",
    "dylib",
    "bin",
    "o",
    "a",
    "woff",
    "woff2",
    "ttf",
    "eot",
    "otf"
] as const;

export interface BrowserCommand {
  action: 'tabs' | 'open' | 'select' | 'snapshot' | 'read' | 'click' | 'type' | 'select_option' | 'press' | 'scroll' | 'navigate' | 'wait' | 'screenshot' | 'eval' | 'frames' | 'paste_html' | 'request_human'
  tab?: string
  ref?: string
  frame?: string
  url?: string
  text?: string
  value?: string
  key?: string
  direction?: string
  ms?: number
  js?: string
  all?: boolean
  offset?: number
  newTab?: boolean
  submit?: boolean
  format?: 'jpeg' | 'png'
  view?: boolean
  html?: string
  replaceClipboard?: boolean
}

export interface BrowserControlElement {
  ref: string
  role: string
  name: string
  depth: number
  checked?: boolean
  frame?: string
}

export interface BrowserControlFrame {
  id: string
  parent?: string
  origin: string
  name: string
  document: string
  status: 'ready' | 'loading' | 'unavailable'
  depth: number
}

export interface BrowserControlTab {
  id: string
  title: string
  url: string
  engine: 'electron' | 'webview2' | 'wkwebview'
}

export interface BrowserCommandResult {
  tab?: string
  title?: string
  url?: string
  tabs?: BrowserControlTab[]
  elements?: BrowserControlElement[]
  interactiveElements?: BrowserControlElement[]
  frames?: BrowserControlFrame[]
  frame?: string
  document?: string
  truncated?: string
  text?: string
  textTotal?: number
  value?: unknown
  valueJson?: string
  valueTruncated?: boolean
  handoffNote?: string
image?: { data: string; mimeType: 'image/jpeg' | 'image/png' }
}

export interface BrowserCommandRequest {
  id: string
  turnId?: string
  workspaceId: string
  processId: string
  command: BrowserCommand
  selectedTab?: string
  framesEnabled?: boolean
  richPasteEnabled?: boolean
  humanTakeoverEnabled?: boolean
  cursorOverlayEnabled?: boolean
  validateAfterTakeover?: boolean
}

export interface BrowserNavigationPrompt {
  checkId: string
  workspaceId: string
  processId: string
  turnId: string
  site: string
  url: string
}

export interface BrowserTakeoverState {
  workspaceId: string
  processId: string
  turnId: string
  routingRef: string
  viewIds?: string[]
  status: 'agent' | 'taking-over' | 'human' | 'checking' | 'terminated'
  reason?: string
  error?: string
}

export interface BrowserAnnotationPayloadSelection {
  type: 'selection'
  kind: 'element' | 'area'
rect: { x: number; y: number; width: number; height: number }
tag?: string
immediate: boolean
page: { url: string; title: string; viewport: { width: number; height: number; devicePixelRatio: number } }
element?: { selector: string | null; shadowHosts: (string | null)[]; tag: string; id: string;
classes: string[]; text: string; outerHTML: string }
}

export interface BrowserAnnotationComment {
  number: number
  comment: string
  selection: BrowserAnnotationPayloadSelection
}

export interface AutoProviderAvailability {
  enabled: boolean
  available: boolean
  error?: string
  reason?: string
}

export interface AutoProviderQuotaCheck {
  status: 'passed' | 'failed' | 'disabled' | 'missing' | 'not_checked' | 'unlimited'
  minimumRemainingPercent: number
  remainingPercent?: number
  quotaType?: string
  quotaTypes?: string[]
  reason: string
}

export interface AutoProviderRuleDecision {
  provider: 'copilot' | 'codex' | 'claude' | 'opencode' | 'freehand'
  ruleEnabled: boolean
  providerEnabled: boolean
  providerAvailable: boolean
  eligible: boolean
  selected: boolean
  reason: string
  availabilityReason?: string
  normalThreshold: AutoProviderQuotaCheck
weeklyGuard: AutoProviderQuotaCheck & { enabled: boolean }
warnings: string[]
}

export interface AutoProviderFallbackDecision {
  provider: 'copilot' | 'codex' | 'claude' | 'opencode' | 'freehand'
  used: boolean
  providerEnabled: boolean
  providerAvailable: boolean
  reason: string
  warnings: string[]
}

export interface AutoProviderResolutionResult {
  provider?: 'copilot' | 'codex' | 'claude' | 'opencode' | 'freehand'
  selectedByAuto: boolean
  fallbackUsed: boolean
  error?: string
  decisions: AutoProviderRuleDecision[]
  fallback?: AutoProviderFallbackDecision
  warnings: string[]
}

export interface ResolveAutoProviderOptions {
  providerAvailability: Partial<Record<'copilot' | 'codex' | 'claude' | 'opencode' | 'freehand', AutoProviderAvailability>>
  quotaData?: AgentProvidersQuotaResponse | null
  quotaStale?: boolean
}

export interface UsageLimitRetryState {
  provider: string
  failedAt: string
  firesAt: string
  resetsAt?: string
  resetSource: 'error' | 'quota' | 'backoff'
  attempt: number
  wakeupId: string
}

export interface AgentProvidersQuotaResponse {
  providers: ProviderQuotaResult[]
  lastUpdated: string | null
}

export interface ProviderQuotaResult {
  id: 'copilot' | 'codex' | 'claude' | 'opencode' | 'freehand'
  quotaTypes: ProviderQuotaType[]
  error?: string
}

export interface ProviderQuotaType {
  type: string
  isUnlimitedEntitlement: boolean
  usedRequests: number
  entitlementRequests: number
  remainingPercentage: number
  usageAllowedWithExhaustedQuota: boolean
  overage: number
  resetDate?: string
}

export interface RepoEvent {
  event: 'pull_request' | 'issues' | 'release' | 'workflow_run'
  action: string
  repo: string
  number: number
  url: string
  occurredAt: string
  dedupeKey: string
  author?: string
  title?: string
  body?: string
  base?: string
  head?: string
  headSha?: string
  labels?: string[]
  label?: string
  assignee?: string
  draft?: boolean
  merged?: boolean
  tag?: string
  workflow?: string
  conclusion?: string
  branch?: string
}

export interface RepoEventTrigger {
  event: 'pull_request' | 'issues' | 'release' | 'workflow_run'
  actions?: string[]
  filters?: RepoEventFilter[]
}

export interface RepoEventFilter {
  field: 'author' | 'title' | 'body' | 'base' | 'head' | 'labels' | 'draft' | 'merged' | 'tag' | 'workflow' | 'conclusion' | 'branch'
  op: 'equals' | 'contains' | 'starts_with' | 'one_of' | 'not_one_of' | 'matches'
  value: string | string[]
}

export interface CiFixCheck {
  name: string
  detailsUrl?: string
}

export interface CiFixOtherChecks {
  cancelledChecks?: readonly CiFixCheck[]
  pendingChecks?: readonly CiFixCheck[]
}

export type ConcreteAgentProvider = 'copilot' | 'codex' | 'claude' | 'opencode' | 'freehand';
export type AutoProviderAvailabilityMap = ResolveAutoProviderOptions['providerAvailability'];
export type ChatStylePromptOverrides = Partial<Record<'human' | 'direct' | 'terse' | 'structured', string>>;
