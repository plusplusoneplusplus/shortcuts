/**
 * Central registry of all toggleable LLM tools available in chat executor
 * sessions. Each entry describes a tool name, human-readable label,
 * description, and whether it is enabled by default.
 *
 * Context-specific tools (resolve_comment, add_diff_comment) that are only
 * injected for specialized executor flows are NOT listed here — they cannot
 * be toggled by the user.
 */

/**
 * Compact, display-only description of a single LLM tool input parameter.
 *
 * Derived from a tool's JSON-schema `parameters` purely for the settings UI;
 * it never affects tool execution, validation, or persisted preferences.
 */
export interface LlmToolParam {
    /** Parameter name as declared in the tool input schema. */
    name: string;
    /**
     * Compact type label: a JSON-schema primitive (`string`, `number`,
     * `boolean`, `integer`), `{...}` for nested objects, `[...]` for arrays,
     * `enum` for typeless enums, or `any` when the type cannot be determined.
     */
    type: string;
    /** Whether the parameter is required by the tool's input schema. */
    required: boolean;
}

export interface LlmToolMeta {
    /** Tool name as registered with `defineTool()` (matches the AI-facing name). */
    name: string;
    /** Human-readable label for the settings UI. */
    label: string;
    /** Short description shown in the settings UI. */
    description: string;
    /** Whether this tool is enabled by default when no explicit preference exists. */
    enabledByDefault: boolean;
    /**
     * Optional, additive compact parameter summary derived from the tool's
     * input schema for display in the settings UI. Absent when no JSON-schema
     * is available (render as "parameters unavailable"); an empty array means
     * the tool takes no parameters. Existing clients can ignore this field.
     */
    params?: LlmToolParam[];
    /**
     * Whether the user may mark this tool as "require approval" in repo
     * settings. Set by the settings route; absent on the static registry.
     */
    approvalGateable?: boolean;
    /**
     * Whether `run_tool_script` scripts may call this tool. Defaults to true;
     * tools outside the registry are never scriptable.
     */
    scriptable?: boolean;
    /** The tool only reads data. Canvas `host.runScript` may call read-only tools only. */
    readOnly?: boolean;
}

/**
 * Canonical list of user-toggleable LLM tools.
 * Order determines display order in the settings UI.
 */
export const LLM_TOOL_REGISTRY: readonly LlmToolMeta[] = [
    {
        name: 'browser', label: 'Browser', description: 'Control the CoC desktop browser.',
        // Stateful UI control with binary screenshots.
        enabledByDefault: true, scriptable: false,
    },
    {
        name: 'suggest_follow_ups',
        label: 'Follow-Up Suggestions',
        description: 'Suggests follow-up actions after the AI responds.',
        // UI side channel intercepted by the executor's tool-event handler.
        enabledByDefault: true, scriptable: false,
    },
    {
        name: 'react',
        label: 'Emoji Reactions',
        description: 'Lets the AI react to your message with an emoji.',
        // UI side channel rendered under the user's message.
        enabledByDefault: true, scriptable: false,
    },
    {
        name: 'update_checklist',
        label: 'Progress Checklist',
        description: 'Lets the AI show a checklist of its steps that it ticks off as it works.',
        // UI side channel rendered as a checklist card in the chat.
        enabledByDefault: true, scriptable: false,
    },
    {
        name: 'search_conversations',
        label: 'Search Conversations',
        description: 'Full-text search over past conversation history.',
        enabledByDefault: true,
    },
    {
        name: 'get_conversation',
        label: 'Get Conversation',
        description: 'Fetches the full transcript of a past session.',
        enabledByDefault: true,
        readOnly: true,
    },
    {
        name: 'send_message',
        label: 'Send Message',
        description: 'Starts a thread (in place, or in a fresh sandbox here or on a remote server) or posts a follow-up into an existing one.',
        // Starts jobs; fan-out from a loop is easy to misuse.
        enabledByDefault: true, scriptable: false,
    },
    {
        name: 'cancel_thread',
        label: 'Cancel Thread',
        description: 'Stops a thread\'s queued or running work, keeping its history; a project chat can stop its own threads on other servers.',
        enabledByDefault: true, scriptable: false,
    },
    {
        name: 'list_workspaces',
        label: 'List Workspaces',
        description: 'Lists local and remote repos (and projects) with their IDs, for targeting Send Message.',
        enabledByDefault: true,
    },
    {
        name: 'list_projects',
        label: 'List Projects',
        description: 'Lists local and remote projects with their project chats, for messaging another project with Send Message.',
        enabledByDefault: true,
        readOnly: true,
    },
    {
        name: 'list_remote_servers',
        label: 'List Remote Servers',
        description: 'Lists this computer and the registered remote CoC servers with their connection and sandbox capacity.',
        enabledByDefault: true,
        readOnly: true,
    },
    {
        name: 'update_remote_server',
        label: 'Update Remote Server',
        description: 'Runs an action on a remote CoC server\'s link from this computer; today Reconnect (SSH or Dev Tunnel) when it dropped.',
        enabledByDefault: true,
    },
    {
        name: 'manage_sandbox',
        label: 'Manage Sandbox',
        description: 'Lists, closes or deletes the sandboxes on this computer or a remote CoC server, e.g. to free a full server.',
        enabledByDefault: true,
    },
    {
        name: 'add_sandbox_repo',
        label: 'Add Sandbox Repo',
        description: 'In a project sandbox, checks out another of the project\'s repos on the same branch when the task needs it.',
        enabledByDefault: true,
    },
    {
        name: 'ask_user',
        label: 'Ask User',
        description: 'Poses interactive questions to the user during execution.',
        // Questions are asked in the open, not from a loop.
        enabledByDefault: true, scriptable: false,
    },
    {
        name: 'scheduleWakeup',
        label: 'Schedule Wakeup',
        description: 'Schedules a one-shot delayed follow-up message into the conversation.',
        enabledByDefault: true,
    },
    {
        name: 'write_artifact',
        label: 'Write Artifact',
        description: 'Creates or updates a static artifact (Markdown, code, SVG, Excalidraw, HTML) beside the chat.',
        enabledByDefault: true,
    },
    {
        name: 'save_artifact_file',
        label: 'Save Artifact File',
        description: 'Saves an image, HTML or SVG file the agent wrote as an artifact beside the chat.',
        enabledByDefault: true,
    },
    {
        name: 'read_artifact',
        label: 'Read Artifact',
        description: 'Reads an artifact\'s content and revision.',
        enabledByDefault: true,
    },
    {
        name: 'reply_artifact_comment',
        label: 'Reply to Artifact Comment',
        description: 'Answers (and optionally resolves) a comment the user left on an artifact.',
        enabledByDefault: true,
    },
    {
        name: 'reply_page_comment',
        label: 'Reply to Page Comment',
        description: 'Answers a comment the user pinned to a web page in the browser, and can mark it fixed.',
        enabledByDefault: true,
    },
    {
        name: 'read_canvas',
        label: 'Read Canvas',
        description: 'Reads a canvas: Kusto query state or owner-scoped generated extension paths.',
        enabledByDefault: true,
    },
    {
        name: 'extension_canvas',
        label: 'Extension Canvas',
        scriptable: false, readOnly: false,
        description: 'Publishes and runs a conversation-owned Node extension.mjs package.',
        enabledByDefault: true,
    },
    {
        name: 'list_canvas_capabilities',
        label: 'List Canvas Capabilities',
        description: 'Lists installed canvas extensions and their declared canvases and actions.',
        enabledByDefault: true,
    },
    {
        name: 'manage_canvas',
        label: 'Manage Canvas',
        description: 'Opens an installed canvas (or reopens a saved instance) and closes canvas instances while keeping their saved records.',
        enabledByDefault: true,
    },
    {
        name: 'invoke_canvas_action',
        label: 'Invoke Canvas Action',
        description: 'Invokes a declared action on an open canvas instance.',
        enabledByDefault: true,
    },
    {
        name: 'execute_kusto_query',
        label: 'Execute Kusto Query',
        description: 'Executes a read-only KQL query and returns bounded structured results without saving a canvas.',
        enabledByDefault: true,
        readOnly: true,
    },
    {
        name: 'execute_kusto_command',
        label: 'Execute Kusto Command',
        description: 'Executes a management command after fresh foreground approval, returning bounded results without saving a canvas.',
        enabledByDefault: true,
    },
    {
        name: 'kusto_query',
        label: 'Kusto Query',
        description: 'Runs a Kusto (KQL) query server-side and shows the result as an interactive Kusto query canvas.',
        enabledByDefault: true,
    },
    {
        name: 'pad_set',
        label: 'Chat Pad',
        description: 'Saves short key facts (IDs, accounts, time windows, links) as rows on the chat\'s sticky pad. Write-only; the AI never reads the pad.',
        enabledByDefault: true, scriptable: false,
    },
    {
        name: 'system_one',
        label: 'System One (Quick Decisions)',
        description: 'Fast yes/no, choice, or score judgments over earlier tool output, files, or short text. Always runs on Copilot, even in Claude/Codex chats.',
        enabledByDefault: true,
    },
    {
        name: 'create_pull_request',
        label: 'Create Pull Request',
        description: 'Opens a GitHub or Azure DevOps pull request for this chat\'s repo or an explicitly selected writable group member and links it to the chat. Autopilot only; used only when you ask for a PR.',
        // Outward-facing side effect; keep it a visible single call.
        enabledByDefault: true, scriptable: false,
    },
    {
        name: 'query_pull_request',
        label: 'Query Pull Request',
        description: 'Reads GitHub or Azure DevOps pull requests for a repository the AI names: list with status/author/CI filters, or get full details by ID. Read-only.',
        enabledByDefault: true,
        readOnly: true,
    },
    {
        name: 'tavily_web_search',
        label: 'Tavily Web Search',
        description: 'Searches the live web via Tavily API for current information.',
        enabledByDefault: false,
    },
    {
        name: 'mcp_call',
        label: 'MCP Call',
        description: 'Calls a workspace MCP server tool from run_tool_script.',
        enabledByDefault: true,
    },
    {
        name: 'run_tool_script',
        label: 'Tool Scripting',
        description: 'Runs a short JavaScript script that calls other CoC tools in loops or in parallel and returns only the script result.',
        enabledByDefault: true,
    },
] as const;

/** Artifact and canvas-read tools (gated by `canvas.enabled`). */
export const CANVAS_LLM_TOOL_NAMES = ['write_artifact', 'save_artifact_file', 'read_artifact', 'reply_artifact_comment', 'read_canvas'] as const;

/** Installed-extension tools, independently gated by `canvasExtensions.enabled`. */
export const CANVAS_EXTENSION_LLM_TOOL_NAMES = [
    'extension_canvas', 'list_canvas_capabilities', 'manage_canvas', 'invoke_canvas_action',
] as const;

/** Tool names belonging to the Kusto feature (gated by `kusto.enabled`). */
export const KUSTO_LLM_TOOL_NAMES = ['kusto_query', 'execute_kusto_query', 'execute_kusto_command'] as const;

/** Tool names belonging to the System One feature (gated by `LLMToolSystemOne.enabled`). */
export const SYSTEM_ONE_LLM_TOOL_NAMES = ['system_one'] as const;

/** Tool names belonging to the tool-scripting feature (gated by `features.toolScripting`). */
export const TOOL_SCRIPTING_LLM_TOOL_NAMES = ['run_tool_script', 'mcp_call'] as const;

/** Tool names belonging to the query-pull-request feature (gated by `features.queryPullRequestTool`). */
export const QUERY_PULL_REQUEST_LLM_TOOL_NAMES = ['query_pull_request'] as const;

/** Tool names belonging to the Chat Pad feature (gated by `features.chatPad`). */
export const CHAT_PAD_LLM_TOOL_NAMES = ['pad_set'] as const;

const SCRIPTABLE_LLM_TOOL_NAMES = new Set(LLM_TOOL_REGISTRY.filter(t => t.scriptable !== false).map(t => t.name));

/** Whether `run_tool_script` scripts may call this tool. Unregistered tools are not scriptable. */
export function isScriptableLlmTool(toolName: string): boolean {
    return SCRIPTABLE_LLM_TOOL_NAMES.has(toolName);
}

/**
 * Returns the effective LLM tool registry given runtime feature flags.
 *
 * When `cron.enabled` is false, the `scheduleWakeup` tool is filtered out so
 * the dashboard tool list and per-workspace settings do not advertise a tool
 * the executor will not register.
 */
export function getEffectiveLlmToolRegistry(opts: { cronEnabled?: boolean; canvasEnabled?: boolean; canvasExtensionsEnabled?: boolean; kustoEnabled?: boolean; browserControlEnabled?: boolean; llmToolSystemOneEnabled?: boolean; toolScriptingEnabled?: boolean; queryPullRequestToolEnabled?: boolean; chatPadEnabled?: boolean } = {}): readonly LlmToolMeta[] {
    let registry = [...LLM_TOOL_REGISTRY];
    if (!opts.cronEnabled) {
        registry = registry.filter(t => t.name !== 'scheduleWakeup');
    }
    if (!opts.canvasEnabled) {
        registry = registry.filter(t => !(CANVAS_LLM_TOOL_NAMES as readonly string[]).includes(t.name));
    }
    if (!opts.canvasExtensionsEnabled) {
        registry = registry.filter(t => !(CANVAS_EXTENSION_LLM_TOOL_NAMES as readonly string[]).includes(t.name));
    }
    if (!opts.kustoEnabled) {
        registry = registry.filter(t => !(KUSTO_LLM_TOOL_NAMES as readonly string[]).includes(t.name));
    }
    if (!opts.browserControlEnabled) {
        registry = registry.filter(t => t.name !== 'browser');
    }
    if (!opts.llmToolSystemOneEnabled) {
        registry = registry.filter(t => !(SYSTEM_ONE_LLM_TOOL_NAMES as readonly string[]).includes(t.name));
    }
    if (!opts.toolScriptingEnabled) {
        registry = registry.filter(t => !(TOOL_SCRIPTING_LLM_TOOL_NAMES as readonly string[]).includes(t.name));
    }
    if (!opts.queryPullRequestToolEnabled) {
        registry = registry.filter(t => !(QUERY_PULL_REQUEST_LLM_TOOL_NAMES as readonly string[]).includes(t.name));
    }
    if (!opts.chatPadEnabled) {
        registry = registry.filter(t => !(CHAT_PAD_LLM_TOOL_NAMES as readonly string[]).includes(t.name));
    }
    return registry;
}

/** Tool names disabled by the registry-level default, independent of UI layout mode. */
export const DEFAULT_DISABLED_LLM_TOOLS: string[] = LLM_TOOL_REGISTRY
    .filter(t => !t.enabledByDefault)
    .map(t => t.name);

const REMOVED_LLM_TOOL_NAMES = new Set([
    'create_bug',
    'get_work_item',
    'create_update_work_item',
]);

export function isRemovedLlmToolName(toolName: string): boolean {
    return REMOVED_LLM_TOOL_NAMES.has(toolName);
}

export function filterRemovedLlmToolNames(toolNames: readonly string[]): string[] {
    return toolNames.filter(name => !isRemovedLlmToolName(name));
}

/** Default disabled tool names, as a fresh copy callers may mutate. */
export function getEffectiveDefaultDisabledTools(): string[] {
    return [...DEFAULT_DISABLED_LLM_TOOLS];
}

/**
 * Tools that can never be gated behind user approval: `ask_user` is the
 * approval prompt itself, `suggest_follow_ups` and `react` only render chips, and
 * `update_checklist` only renders a card.
 */
export const NON_GATEABLE_LLM_TOOLS: readonly string[] = ['ask_user', 'suggest_follow_ups', 'react', 'update_checklist'];

export function isLlmToolApprovalGateable(toolName: string): boolean {
    return !NON_GATEABLE_LLM_TOOLS.includes(toolName) && !isRemovedLlmToolName(toolName);
}

/**
 * Tools that ask before running unless the repo opts out
 * (`approvalOptOutLlmTools`). Approval is opt-in for every tool, including
 * `mcp_call` inside scripts.
 */
export const DEFAULT_APPROVAL_REQUIRED_LLM_TOOLS: readonly string[] = [];

/** Drop non-gateable and removed names from an approval-required list. */
export function filterApprovalRequiredLlmToolNames(toolNames: readonly string[]): string[] {
    return Array.from(new Set(toolNames.filter(isLlmToolApprovalGateable)));
}

/**
 * Filters an array of tools, removing removed tool names and any names
 * present in the disabled tools list (or the default disabled list when undefined).
 */
export function filterDisabledLlmTools<T extends { name: string }>(
    tools: T[],
    disabledLlmTools: string[] | undefined,
): T[] {
    const disabled = filterRemovedLlmToolNames(disabledLlmTools ?? DEFAULT_DISABLED_LLM_TOOLS);
    if (disabled.length === 0) return tools.filter(t => !isRemovedLlmToolName(t.name));
    return tools.filter(t => !isRemovedLlmToolName(t.name) && !disabled.includes(t.name));
}
