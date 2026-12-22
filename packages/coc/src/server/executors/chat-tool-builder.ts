import { createCanvasExtensionTools, type CanvasExtensionRuntime } from '../llm-tools/canvas-extension-tools';
import type { OwnerScriptRunner } from './owner-script-runner';
import * as path from 'path';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import type { MCPServerConfig, Tool, ToolEvent } from '../../agents';
import { CONFIG_FILE_NAME, DEFAULT_CONFIG, resolveConfig } from '../../config';
import type { EnqueueChatFn, SendMessageFn, SendToConversationRuntimeOptions, SendToConversationToolOptions } from '../llm-tools/send-to-conversation-tool';
import type { LaunchRalphFn } from '../ralph/ralph-launch-service';
import type { AskUserToolDeps } from '../llm-tools/ask-user-tool';
import type { WakeupToolDeps, CronToolDeps } from '../llm-tools/cron-tools';
import type { CreatePullRequestToolDeps } from '../llm-tools/create-pull-request-tool';
import type { KustoToolsRuntime } from '../kusto/kusto-client-runtime';
import type { BrowserControlRuntime } from '@plusplusoneplusplus/coc-shared/coc';
import { createBrowserTool, type BrowserToolStateStore } from '../llm-tools/browser-tools';
import { DEFAULT_DISABLED_LLM_TOOLS, filterDisabledLlmTools, isScriptableLlmTool } from '../llm-tools/llm-tool-registry';
import { createRunToolScriptTool } from '../llm-tools/run-tool-script-tool';
import { createReactTool } from '../llm-tools/react-tool';
import { createChecklistTool } from '../llm-tools/checklist-tool';
import { McpScriptScope, createExcludedMcpToolFilter } from '../llm-tools/mcp-script-tools';
import { readApprovalRequiredLlmTools, readEffectiveDisabledLlmTools } from '../preferences-handler';
import { applyLlmToolApprovalGate, type LlmToolApprovalRecord } from './llm-tool-approval-gate';
import { createReplyPageCommentTool } from '../llm-tools/page-comment-tools';
import {
    applyLlmToolPreferences,
    buildAskUserAddon,
    buildCanvasToolsAddon,
    buildKustoToolsAddon,
    buildSystemOneToolsAddon,
    type SystemOneAddonDeps,
    buildQueryPullRequestToolsAddon,
    buildPadToolsAddon,
    buildSendToConversationAddon,
    buildFollowUpSuggestionsAddon,
    buildCronToolsAddon,
    buildCreatePullRequestAddon,
    buildScheduleWakeupAddon,
    buildSearchConversationsAddon,
    buildTavilyWebSearchAddon,
} from './prompt-builder';

type ToolAddon = { tools: Tool<any>[]; suffix: string };
type AskUserAddon = ReturnType<typeof buildAskUserAddon>;

export interface ChatToolBundleOptions {
    /** Trusted native outcome turns retain evidence reads and verdict bookkeeping only. */
    dataDir?: string;
    store: ProcessStore;
    workspaceId?: string;
    /**
     * Bound in-process enqueue capability. When present (and the tool is enabled
     * by preferences), the `send_message` tool is included so an
     * agent can spawn a brand-new chat. Absent → the addon no-ops.
     */
    enqueueChat?: EnqueueChatFn;
    /**
     * Bound in-process follow-up delivery capability. Enables the post mode of
     * `send_message` (posting into an existing conversation). Optional.
     */
    sendMessage?: SendMessageFn;
    /** Bound in-process Ralph launch for `send_message` mode "ralph". */
    launchRalph?: LaunchRalphFn;
    /** Runtime provider/tier helpers used by send_message. */
    sendToConversationRuntime?: SendToConversationRuntimeOptions;
    /** A project thread: no new threads, no `cancel_thread`; `send_message` `thread: "project"` reaches the project chat. */
    projectThread?: SendToConversationToolOptions['projectThread'];
    processId?: string;
    followUpSuggestions?: { enabled: boolean; count: number };
    askUser?: {
        enabled: boolean;
        deps: AskUserToolDeps;
    };
    scheduleWakeup?: WakeupToolDeps;
    cronTools?: CronToolDeps;
    includeFollowUpSuggestions?: boolean;
    includeSearchConversations?: boolean;
    includeTavilyWebSearch?: boolean;
    includeScheduleWakeup?: boolean;
    includeCanvasTools?: boolean;
    /** Overrides the `canvas.enabled` config flag (used by tests). */
    canvasToolsEnabled?: boolean;
    /** Owner-bound script runner behind canvas `host.runScript`. */
    ownerScriptRunner?: OwnerScriptRunner;
    includeKustoTools?: boolean;
    /** Overrides the `kusto.enabled` config flag (used by tests). */
    kustoToolsEnabled?: boolean;
    kustoRuntime?: KustoToolsRuntime;
    canvasExtensionRuntime?: CanvasExtensionRuntime;
    browserRuntime?: BrowserControlRuntime;
    browserInputAllowed?: boolean;
    browserState?: BrowserToolStateStore;
    /** Turn abort signal, shared by `browser` and `run_tool_script`. */
    browserSignal?: AbortSignal;
    /** Decision service + ledger wiring for `system_one`; absent → the tool is not offered. */
    systemOne?: SystemOneAddonDeps;
    includeSystemOneTool?: boolean;
    /** Overrides the `LLMToolSystemOne.enabled` config flag (used by tests). */
    systemOneToolEnabled?: boolean;
    includeQueryPullRequestTool?: boolean;
    /** Overrides the `features.queryPullRequestTool` config flag (used by tests). */
    queryPullRequestToolEnabled?: boolean;
    includePadTool?: boolean;
    /** Overrides the `features.chatPad` config flag (used by tests). */
    padToolEnabled?: boolean;
    /**
     * `create_pull_request` wiring. Pass it only for write-capable (autopilot /
     * Ralph) turns — absent → the tool is not offered (ask mode).
     */
    createPullRequest?: CreatePullRequestToolDeps;
    excludeTools?: string[];
    /** Background scripts omit ask_user and deny gated tools, including saved approvals. */
    unattendedScript?: boolean;
    /** Told how each approval-gated LLM tool call was settled (timeline badge). */
    onLlmToolApprovalDecision?: (record: LlmToolApprovalRecord) => void;
    /** False leaves out `run_tool_script` (browser-only bundles, Codex code mode). */
    includeToolScripting?: boolean;
    /** Overrides the `features.toolScripting` config flag (used by tests). */
    toolScriptingEnabled?: boolean;
    /** Receives `run_tool_script` inner-call events so the timeline nests them under the script. */
    onNestedToolEvent?: (event: ToolEvent) => void;
    /** The turn's resolved MCP servers, offered to `run_tool_script` when `features.toolScriptingMcp` is on. */
    mcpServers?: Record<string, MCPServerConfig>;
    completeMcpResults?: boolean;
    workingDirectory?: string;
    /** Overrides the `features.toolScriptingMcp` config flag (used by tests). */
    toolScriptingMcpEnabled?: boolean;
    /** The turn's provider `excludedTools`; matching MCP tools are hidden from scripts too. */
    mcpExcludedTools?: string[];
}

export interface ChatToolBundle {
    tools: Tool<any>[];
    /**
     * Aggregated LLM-tool-guidance prose. Callers route this into the
     * system message via `systemMessageBuilder().appendToolGuidance(...)`
     * rather than appending it to the user prompt.
     */
    toolGuidance: string;
    askUser?: AskUserAddon;
    /** MCP clients behind `run_tool_script`; the owner closes it when the turn ends. */
    mcpScope?: McpScriptScope;
    /**
     * The gated `mcp_list_tools` / `mcp_call` pair over `mcpScope`, for owner
     * scripts that run at the top level instead of inside `run_tool_script`.
     */
    scriptMcpTools?: Tool<any>[];
}

/** Lets the user watch and comment on a page while the agent builds it. Browser mode (`/browser`) has its own prompt. */
export const OPEN_PAGE_GUIDANCE = 'Web pages: when you build or change a page that a local dev server shows, open it with `browser` (action open) as soon as it runs, '
    + 'so the user can watch it beside the chat and comment on it. If it is already open in a tab, use that tab. '
    + 'The user may be typing: click or type in the page only when the task needs it. If the browser is not available, go on without it.';

function opensBuiltPages(options: ChatToolBundleOptions): boolean {
    return !!options.dataDir && options.includeCanvasTools !== false && options.browserInputAllowed !== false
        && !options.unattendedScript && resolveConfig(path.join(options.dataDir, CONFIG_FILE_NAME)).browserControl.openPagesEnabled !== false;
}

/**
 * Low-level tool assembly for a single chat turn.
 *
 * **Prefer `buildChatTurnContext()` for executor code.** That wrapper calls
 * this function internally and additionally wires Memory V2 tools, Memory V2
 * prompt context, SDK built-in exclusions, and resource disposal into one
 * cohesive object so callers do not have to coordinate those artifacts manually.
 *
 * Use `buildChatToolBundle` directly only in `buildChatTurnContext` itself and
 * in its unit tests.
 */
export function buildChatToolBundle(options: ChatToolBundleOptions): ChatToolBundle {
    const addons: ToolAddon[] = [];
    if (options.browserRuntime?.getEnabled() && options.browserState && options.workspaceId && options.processId) {
        const deps = { workspaceId: options.workspaceId, processId: options.processId,
            runtime: options.browserRuntime, stateStore: options.browserState,
            inputAllowed: options.browserInputAllowed };
        const tool = createBrowserTool({ ...deps, signal: options.browserSignal });
        addons.push({
            tools: [tool],
            suffix: opensBuiltPages(options) ? `\n\n${OPEN_PAGE_GUIDANCE}` : '',
        });
    }

    if (options.includeFollowUpSuggestions !== false && options.followUpSuggestions) {
        addons.push(buildFollowUpSuggestionsAddon(
            options.followUpSuggestions.enabled,
            options.followUpSuggestions.count,
        ));
    }

    if (options.includeSearchConversations !== false) {
        addons.push(buildSearchConversationsAddon(
            options.store,
            options.workspaceId,
            options.processId,
            options.sendToConversationRuntime?.workspaceDirectory,
            options.sendToConversationRuntime?.getDashboardDiscovery,
            options.sendToConversationRuntime?.projectThreads,
        ));
    }

    if (options.enqueueChat) {
        addons.push(buildSendToConversationAddon(
            options.store,
            options.workspaceId,
            options.enqueueChat,
            options.processId,
            options.sendMessage,
            options.sendToConversationRuntime,
            options.launchRalph,
            options.projectThread,
        ));
    }

    const askUser = options.askUser && !options.unattendedScript
        ? buildAskUserAddon(options.askUser.enabled, options.askUser.deps)
        : undefined;
    if (askUser) {
        addons.push(askUser);
        // Reactions and the progress checklist only mean something when a person is reading the chat.
        addons.push({ tools: [createReactTool(), createChecklistTool()], suffix: '' });
    }

    if (options.includeTavilyWebSearch !== false) {
        addons.push(buildTavilyWebSearchAddon(options.dataDir));
    }

    if (options.includeScheduleWakeup !== false) {
        addons.push(buildScheduleWakeupAddon(options.scheduleWakeup));
    }

    if (options.cronTools) {
        addons.push(buildCronToolsAddon(options.cronTools));
    }

    if (options.includeCanvasTools !== false) {
        addons.push(buildCanvasToolsAddon(
            options.dataDir,
            options.store,
            options.workspaceId,
            options.processId,
            {
                ...(options.canvasToolsEnabled !== undefined ? { enabled: options.canvasToolsEnabled } : {}),
            },
        ));
    }

    // Always offered, so a comment sent into a running turn can be answered in it.
    if (options.includeCanvasTools !== false && options.dataDir && options.workspaceId && options.processId
        && resolveConfig(path.join(options.dataDir, CONFIG_FILE_NAME)).browserControl.annotationEnabled !== false) {
        addons.push({ tools: [createReplyPageCommentTool({
            dataDir: options.dataDir, workspaceId: options.workspaceId, processId: options.processId,
        })], suffix: '' });
    }

    if (options.canvasExtensionRuntime && options.dataDir && options.workspaceId && options.processId) {
        addons.push({ tools: createCanvasExtensionTools({
            ...options.canvasExtensionRuntime, dataDir: options.dataDir, processStore: options.store,
            workspaceId: options.workspaceId, processId: options.processId,
        }), suffix: '' });
    }

    if (options.includeKustoTools !== false) {
        addons.push(buildKustoToolsAddon(
            options.dataDir,
            options.store,
            options.workspaceId,
            options.processId,
            {
                enabled: options.kustoToolsEnabled ?? options.kustoRuntime?.getEnabled(),
                runtime: options.kustoRuntime,
            },
        ));
    }

    if (options.includeSystemOneTool !== false) {
        addons.push(buildSystemOneToolsAddon(
            options.dataDir,
            options.workspaceId,
            options.processId,
            options.systemOne,
            options.systemOneToolEnabled !== undefined ? { enabled: options.systemOneToolEnabled } : undefined,
        ));
    }

    if (options.includeQueryPullRequestTool !== false) {
        addons.push(buildQueryPullRequestToolsAddon(
            options.dataDir,
            options.workspaceId,
            options.processId,
            options.queryPullRequestToolEnabled !== undefined ? { enabled: options.queryPullRequestToolEnabled } : undefined,
        ));
    }

    if (options.includePadTool !== false) {
        addons.push(buildPadToolsAddon(
            options.dataDir,
            options.store,
            options.workspaceId,
            options.processId,
            options.padToolEnabled !== undefined ? { enabled: options.padToolEnabled } : undefined,
        ));
    }

    if (options.createPullRequest) {
        addons.push(buildCreatePullRequestAddon(options.createPullRequest));
    }



    const disabledLlmTools = options.dataDir && options.workspaceId
        ? readEffectiveDisabledLlmTools(options.dataDir, options.workspaceId)
        : undefined;
    const disabledWithContextExclusions = mergeDisabledTools(disabledLlmTools, options.excludeTools);
    const { tools: enabledTools, toolGuidance } = applyLlmToolPreferences(addons, disabledWithContextExclusions);

    const approvalRequired = options.dataDir && options.workspaceId
        ? readApprovalRequiredLlmTools(options.dataDir, options.workspaceId)
        : [];
    const askUserDeps = options.askUser?.deps;
    const approvalGate = {
        processId: options.processId,
        approvalRequired,
        denyApprovals: options.unattendedScript,
        // Same signal ask_user uses: unset means a person is watching.
        isInteractive: () => askUserDeps?.isInteractive?.() !== false,
        // No ask-user wiring (workflows, unattended paths) → nobody to ask.
        getAskApproval: () => (askUserDeps ? askUser?.askApproval : undefined),
        onDecision: options.onLlmToolApprovalDecision,
    };
    const tools = applyLlmToolApprovalGate(enabledTools, approvalGate);

    // Built last, over the filtered and gated list: a script reaches only the
    // tools this turn already offers, with the same approval policy.
    // Owner scripts (unattended) run the engine directly, so they keep the MCP
    // pair even when this owner's turns leave the run_tool_script tool out.
    let mcpScope: McpScriptScope | undefined;
    let scriptMcpTools: Tool<any>[] | undefined;
    if ((options.includeToolScripting !== false || options.unattendedScript)
        && isToolScriptingEnabled(options)
        && filterDisabledLlmTools([{ name: 'run_tool_script' }], disabledWithContextExclusions).length > 0) {
        if (options.mcpServers && (options.toolScriptingMcpEnabled ?? isToolScriptingMcpEnabled(options.dataDir))) {
            const scope = new McpScriptScope({
                servers: options.mcpServers,
                completeResults: options.completeMcpResults,
                workingDirectory: options.workingDirectory,
                dataDir: options.dataDir,
                isToolAllowed: createExcludedMcpToolFilter([
                    ...(disabledWithContextExclusions ?? []), ...(options.mcpExcludedTools ?? []),
                ]),
            });
            if (scope.serverNames().length > 0) {
                mcpScope = scope;
                options.browserSignal?.addEventListener('abort', () => void scope.close(), { once: true });
            }
        }
        const { tool, mcpTools } = createRunToolScriptTool({
            tools: tools.filter(t => isScriptableLlmTool(t.name)),
            workspaceId: options.workspaceId,
            processId: options.processId,
            signal: options.browserSignal,
            onNestedToolEvent: options.onNestedToolEvent,
            mcp: mcpScope,
            gateMcpTools: mcpTools => applyLlmToolApprovalGate(
                filterDisabledLlmTools(mcpTools, disabledWithContextExclusions), approvalGate),
        });
        if (options.includeToolScripting !== false) tools.push(...applyLlmToolApprovalGate([tool], approvalGate));
        if (mcpTools.length > 0) scriptMcpTools = mcpTools;
    }

    return { tools, toolGuidance, askUser, mcpScope, scriptMcpTools };
}

function readFeatures(dataDir: string | undefined) {
    return dataDir ? resolveConfig(path.join(dataDir, CONFIG_FILE_NAME)).features : DEFAULT_CONFIG.features;
}

function isToolScriptingEnabled(options: ChatToolBundleOptions): boolean {
    if (options.toolScriptingEnabled !== undefined) return options.toolScriptingEnabled;
    return readFeatures(options.dataDir).toolScripting !== false;
}

/** Both script flags default on; an explicit false on either disables MCP access. */
export function isToolScriptingMcpEnabled(dataDir: string | undefined): boolean {
    const features = readFeatures(dataDir);
    return features.toolScripting !== false && features.toolScriptingMcp !== false;
}

function mergeDisabledTools(
    disabledLlmTools: string[] | undefined,
    excludeTools: string[] | undefined,
): string[] | undefined {
    if (!excludeTools || excludeTools.length === 0) {
        return disabledLlmTools;
    }

    return Array.from(new Set([
        ...(disabledLlmTools ?? DEFAULT_DISABLED_LLM_TOOLS),
        ...excludeTools,
    ]));
}
