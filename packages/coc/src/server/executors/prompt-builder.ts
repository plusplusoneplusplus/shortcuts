/**
 * Prompt Builder
 *
 * The chat tool addons (each tool with its guidance suffix), the per-turn
 * tool preference filter and the ask-user conflict check.
 */

import type { Tool } from '../../agents';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import type { SendMessageOptions } from '../../agents';
import { tagGuidanceSuffix } from '@plusplusoneplusplus/coc-native';
import * as path from 'path';
import { CONFIG_FILE_NAME, resolveConfig } from '../../config';
import type { AskUserAnswerInput, AskUserAnswerValue, AskUserApprovalDecision, AskUserApprovalRequest, AskUserToolDeps } from '../llm-tools/ask-user-tool';
import { createAskUserTool } from '../llm-tools/ask-user-tool';
import { createCanvasTools } from '../llm-tools/canvas-tools';
import { createKustoTools } from '../llm-tools/kusto-tools';
import type { KustoToolsRuntime } from '../kusto/kusto-client-runtime';
import { createSystemOneTool, type SystemOneToolDeps } from '../llm-tools/system-one-tool';
import { createSendMessageTools } from '../llm-tools/send-message-tool';
import { type EnqueueChatFn, type SendMessageFn, type SendToConversationRuntimeOptions, type SendToConversationToolOptions } from '../llm-tools/send-to-conversation-tool';
import { createListWorkspacesTool } from '../llm-tools/list-workspaces-tool';
import { createAddSandboxRepoTool, type SandboxReposCapability } from '../llm-tools/add-sandbox-repo-tool';
import { isSandboxWorkspaceId, readSandboxRecordByWorkspace } from '../sandboxes/sandbox-service';
import { createListRemoteServersTool } from '../llm-tools/list-remote-servers-tool';
import { createUpdateRemoteServerTool } from '../llm-tools/update-remote-server-tool';
import { createManageSandboxTool } from '../llm-tools/manage-sandbox-tool';
import { createListProjectsTool } from '../llm-tools/project-messages';
import { createWorkspaceDirectory, type WorkspaceDirectory } from '../servers/workspace-directory';
import type { LaunchRalphFn } from '../ralph/ralph-launch-service';
import { isRepoGroupWorkspaceId } from '../workspaces/repo-group-workspace';
import { createGetConversationTool } from '../llm-tools/get-conversation-tool';
import { filterDisabledLlmTools } from '../llm-tools/llm-tool-registry';
import type { CronToolDeps } from '../llm-tools/cron-tools';
import { createCronTool, createScheduleWakeupTool } from '../llm-tools/cron-tools';
import { createSearchConversationsTool } from '../llm-tools/search-conversations-tool';
import { createSuggestFollowUpsTool } from '../llm-tools/suggest-follow-ups-tool';
import { createTavilyWebSearchTool } from '../llm-tools/tavily-web-search-tool';
import { createCreatePullRequestTool, type CreatePullRequestToolDeps } from '../llm-tools/create-pull-request-tool';
import { createQueryPullRequestTool, type QueryPullRequestToolDeps } from '../llm-tools/query-pull-request-tool';
import { ChatPadStore } from '../pad/pad-store';
import { createPadSetTool } from '../llm-tools/pad-tools';

// The prompt text helpers that were here (selected-skill directive, queued
// task prompt, source-location rule, system message builder) run natively in
// `@plusplusoneplusplus/coc-native` (`executor-prompts.ts`). The processes
// routes still import this one from here.
export { prependSelectedSkillsDirective } from '@plusplusoneplusplus/coc-native';

// ============================================================================
// Follow-Up Suggestions
// ============================================================================

/**
 * Builds the follow-up suggestion tool. The tool description carries its
 * guidance, so there is no prompt suffix; disabled tools add nothing.
 *
 * @param _count   Unused; retained to keep the positional signature stable.
 */
export function buildFollowUpSuggestionsAddon(
    enabled: boolean,
    _count: number,
): { tools: Tool<any>[]; suffix: string } {
    if (!enabled) {
        return { tools: [], suffix: '' };
    }
    return {
        tools: [createSuggestFollowUpsTool()],
        suffix: '',
    };
}

// ============================================================================
// Search Conversations
// ============================================================================

/**
 * Builds the tools array and prompt suffix for the conversation-history tools:
 * `search_conversations` (FTS5 keyword search) and `get_conversation` (fetch a
 * full transcript by processId, compacted to fit a token budget).
 *
 * Tools are only injected when the store supports `searchConversations` (SQLite only).
 *
 * @param store        The ProcessStore instance.
 * @param workspaceId  Optional default workspace to scope searches.
 * @param currentProcessId Optional process ID to exclude from results (current session).
 */
export function buildSearchConversationsAddon(
    store: ProcessStore,
    workspaceId?: string,
    currentProcessId?: string,
    directory?: WorkspaceDirectory,
    getDashboardDiscovery?: SendToConversationRuntimeOptions['getDashboardDiscovery'],
    projectThreads?: SendToConversationRuntimeOptions['projectThreads'],
): { tools: Tool<any>[]; suffix: string } {
    if (!store.searchConversations) {
        return { tools: [], suffix: '' };
    }

    const { tool: searchTool } = createSearchConversationsTool({
        store,
        workspaceId,
        currentProcessId,
        directory,
        getDashboardDiscovery,
    });
    const { tool: getTool } = createGetConversationTool({
        store, workspaceId, directory,
        remoteThread: projectThreads?.remoteThread && workspaceId && isRepoGroupWorkspaceId(workspaceId)
            ? processId => projectThreads.remoteThread!(workspaceId, { processId })
            : undefined,
    });

    return { tools: [searchTool, getTool], suffix: '' };
}

// ============================================================================
// Send To Conversation
// ============================================================================

/**
 * Builds the tools array for the dual-mode `send_message` tool and its
 * read-only companion `list_workspaces` (repo discovery). `send_message`
 * lets an agent either spawn a brand-new chat (fire-and-forget, through the same
 * in-process queue path ChatService.CreateChat (`task`) uses) or post a message into an
 * existing conversation (through the same delivery path
 * `POST /api/processes/:id/message` uses).
 *
 * No-ops (returns no tools) when the in-process enqueue capability is absent —
 * the same defensive pattern {@link buildSearchConversationsAddon} uses when the
 * store cannot search. The tool is opt-in: even when wired here it is filtered
 * out unless the user enables it (see `DEFAULT_DISABLED_LLM_TOOLS` /
 * {@link applyLlmToolPreferences}).
 *
 * @param store        ProcessStore — used to validate the target workspace exists.
 * @param workspaceId  The caller's current workspace; the default create-mode target.
 * @param enqueueChat  Bound in-process enqueue capability; when omitted, no tool.
 * @param parentProcessId The current chat's processId; the spawned conversation
 *                        inherits its resolved provider/model/reasoningEffort.
 * @param sendMessage  Bound in-process follow-up delivery capability (post mode).
 * @param launchRalph  Bound in-process Ralph launch (create mode, `mode: "ralph"`).
 */
export function buildSendToConversationAddon(
    store: ProcessStore | undefined,
    workspaceId: string | undefined,
    enqueueChat: EnqueueChatFn | undefined,
    parentProcessId?: string,
    sendMessage?: SendMessageFn,
    runtime?: SendToConversationRuntimeOptions,
    launchRalph?: LaunchRalphFn,
    projectThread?: SendToConversationToolOptions['projectThread'],
): { tools: Tool<any>[]; suffix: string } {
    if (!store || !enqueueChat) {
        return { tools: [], suffix: '' };
    }

    // One directory backs both tools so `list_workspaces` ids always resolve in
    // `send_message`. Without the route-layer directory, local only.
    const directory = runtime?.workspaceDirectory ?? createWorkspaceDirectory({ store });
    const toolRuntime = { ...runtime, workspaceDirectory: directory };
    const { sendMessage: sendMessageTool, cancelThread } = createSendMessageTools({
        store, workspaceId, enqueueChat, sendMessage, launchRalph, parentProcessId, runtime: toolRuntime, projectThread,
    });
    const { tool: listTool } = createListWorkspacesTool({
        directory, workspaceId, getDashboardDiscovery: runtime?.getDashboardDiscovery,
    });

    const projectRunOn = runtime?.projectRunOn;
    const serverTools: Tool<any>[] = runtime?.listServers
        ? [createListRemoteServersTool(runtime.listServers, projectRunOn && workspaceId ? () => projectRunOn(workspaceId) : undefined).tool] : [];
    if (runtime?.updateServer) {serverTools.push(createUpdateRemoteServerTool(runtime.updateServer).tool);}
    // Not for chats inside a sandbox: they would be closing or deleting their own checkout.
    if (runtime?.manageSandbox && !(workspaceId && isSandboxWorkspaceId(workspaceId))) {serverTools.push(createManageSandboxTool(runtime.manageSandbox).tool);}
    const sandboxTools = buildAddSandboxRepoTools(store, workspaceId, runtime?.sandboxRepos);
    const listProjects = createListProjectsTool({ directory, projects: runtime?.projectMessages, workspaceId });

    // No prose suffix — the tool descriptions carry their own guidance.
    return { tools: [sendMessageTool, ...(projectThread ? [] : [cancelThread]), listTool, listProjects, ...serverTools, ...sandboxTools], suffix: '' };
}

/** `add_sandbox_repo`, for a chat in a sandbox that still has repos to add. */
function buildAddSandboxRepoTools(store: ProcessStore, workspaceId: string | undefined, sandboxRepos: SandboxReposCapability | undefined): Tool<any>[] {
    if (!sandboxRepos || !workspaceId) {return [];}
    const record = readSandboxRecordByWorkspace(store, workspaceId);
    const available = record?.status === 'ready' ? record.available ?? [] : [];
    return available.length > 0 ? [createAddSandboxRepoTool({ workspaceId, available, sandboxRepos })] : [];
}

// ============================================================================
// Ask User
// ============================================================================

/**
 * Builds the tools array, prompt suffix, and resolution handles for the
 * `ask_user` interactive tool. Returns empty tools/suffix when disabled.
 *
 * The returned `answerQuestion`, `skipQuestion`, and `cancelAll` are stored
 * on the session state so the API endpoint and session cleanup can reach them.
 *
 * `enabled` gates the *tool*, not the machinery: the factory is built either
 * way so the dangerous-command guard's `askApproval` prompt still reaches the
 * user in a workspace that turned `ask_user` off. The guard's prompt is not a
 * tool the model can call, so offering it costs nothing in the tool block —
 * `tools` stays empty when disabled, which is what keeps the prefix cache.
 *
 * @param enabled  Whether to attach the ask_user tool.
 * @param deps     Callbacks for emitting the SSE event and computing the current turn index.
 */
export function buildAskUserAddon(
    enabled: boolean,
    deps: AskUserToolDeps,
): {
    tools: Tool<any>[];
    suffix: string;
    askApproval: (request: AskUserApprovalRequest) => Promise<AskUserApprovalDecision>;
    answerQuestion: (questionId: string, answer: AskUserAnswerValue) => boolean;
    skipQuestion: (questionId: string) => boolean;
    answerQuestions: (responses: AskUserAnswerInput[]) => boolean;
    cancelAll: () => void;
    hasPending: () => boolean;
} {
    const { tool, askApproval, answerQuestion, skipQuestion, answerQuestions, cancelAll, hasPending } = createAskUserTool(deps);
    // No prose suffix — the ask_user tool description carries its own guidance.
    const suffix = '';

    return {
        tools: enabled ? [tool] : [],
        suffix,
        askApproval,
        answerQuestion,
        skipQuestion,
        answerQuestions,
        cancelAll,
        hasPending,
    };
}

/**
 * Validates that a session does not enable both the custom CoC `ask_user` tool
 * and the SDK's native `onUserInputRequest` callback simultaneously.
 *
 * CoC uses its own custom `ask_user` tool (with structured question types,
 * SSE-driven SPA widget, and pending-question lifecycle). The SDK also has a
 * simpler built-in `ask_user` capability gated by `onUserInputRequest`.
 * Enabling both creates ambiguous ownership of user prompts.
 *
 * Call this before sending options to the SDK to catch configuration mistakes.
 *
 * @throws Error if both paths are active.
 */
export function assertNoAskUserConflict(options: Pick<SendMessageOptions, 'tools' | 'onUserInputRequest'>): void {
    if (!options.onUserInputRequest) return;
    const hasCustomAskUser = options.tools?.some(t => t.name === 'ask_user') ?? false;
    if (hasCustomAskUser) {
        throw new Error(
            'Configuration conflict: both a custom ask_user tool and native ' +
            'onUserInputRequest are enabled. Only one ask-user authority should ' +
            'be active per session.',
        );
    }
}

// ============================================================================
// Tavily Web Search
// ============================================================================

/**
 * Builds the tools array and prompt suffix for the `tavily_web_search` tool.
 * The tool is always created; filtering by disabled state is done later via
 * {@link applyLlmToolPreferences}.
 *
 * @param dataDir - Base data directory for resolving providers.json / API key.
 */
export function buildTavilyWebSearchAddon(
    dataDir: string | undefined,
): { tools: Tool<any>[]; suffix: string } {
    if (!dataDir) {
        return { tools: [], suffix: '' };
    }

    const { tool } = createTavilyWebSearchTool({ dataDir });
    const suffix = tagGuidanceSuffix(
        'web_search_tool',
        'You have access to the `tavily_web_search` tool. ' +
        'Use it proactively when the user asks about recent events, version-specific behavior, ' +
        'newly released libraries/APIs, ongoing incidents, or anything likely past your knowledge cutoff.',
    );

    return { tools: [tool], suffix };
}

// ============================================================================
// Schedule Wakeup Tool
// ============================================================================

export function buildScheduleWakeupAddon(
    deps: import('../llm-tools/cron-tools').WakeupToolDeps | undefined,
): { tools: Tool<any>[]; suffix: string } {
    if (!deps) {
        return { tools: [], suffix: '' };
    }

    const { tool } = createScheduleWakeupTool(deps);
    return { tools: [tool], suffix: '' };
}

// ============================================================================
// Cron Tool (skill-gated — injected only when /cron skill is active)
// ============================================================================

export function buildCronToolsAddon(
    deps: CronToolDeps | undefined,
): { tools: Tool<any>[]; suffix: string } {
    if (!deps) {
        return { tools: [], suffix: '' };
    }

    const { tool } = createCronTool(deps);
    return { tools: [tool], suffix: '' };
}

// ============================================================================
// Canvas Tools
// ============================================================================

export function buildCanvasToolsAddon(
    dataDir: string | undefined,
    store: ProcessStore | undefined,
    workspaceId: string | undefined,
    processId: string | undefined,
): { tools: Tool<any>[]; suffix: string } {
    if (!dataDir || !workspaceId) {
        return { tools: [], suffix: '' };
    }

    const { write, read, readCanvas, saveFile, replyComment } = createCanvasTools({ dataDir, workspaceId, processId, processStore: store });

    // No prose suffix — the tool descriptions carry their own guidance.
    const suffix = '';

    return { tools: [write, saveFile, read, readCanvas, replyComment], suffix };
}

// ============================================================================
// Kusto Tools (gated by the `kusto.enabled` config flag)
// ============================================================================

export function buildKustoToolsAddon(
    dataDir: string | undefined,
    store: ProcessStore | undefined,
    workspaceId: string | undefined,
    processId: string | undefined,
    opts?: { enabled?: boolean; runtime?: KustoToolsRuntime },
): { tools: Tool<any>[]; suffix: string } {
    if (!dataDir || !workspaceId) {
        return { tools: [], suffix: '' };
    }

    const enabled = opts?.enabled
        ?? resolveConfig(path.join(dataDir, CONFIG_FILE_NAME)).kusto.enabled;
    if (!enabled) {
        return { tools: [], suffix: '' };
    }

    const { kustoQuery, executeKustoQuery, executeKustoCommand } = createKustoTools({
        dataDir,
        workspaceId,
        processId,
        processStore: store,
        clientFactory: opts?.runtime?.clientFactory,
        commandClientFactory: opts?.runtime?.commandClientFactory,
        getEnabled: opts?.runtime?.getEnabled,
    });

    // No prose suffix — the tool description carries its own guidance.
    return { tools: [kustoQuery, executeKustoQuery, executeKustoCommand], suffix: '' };
}

// ============================================================================
// System One Tool (gated by the `LLMToolSystemOne.enabled` config flag)
// ============================================================================

/** Per-turn wiring for `system_one`; the workspace id comes from the chat, never from tool args. */
export type SystemOneAddonDeps = Omit<SystemOneToolDeps, 'workspaceId'>;

export function buildSystemOneToolsAddon(
    dataDir: string | undefined,
    workspaceId: string | undefined,
    processId: string | undefined,
    deps: SystemOneAddonDeps | undefined,
    opts?: { enabled?: boolean },
): { tools: Tool<any>[]; suffix: string } {
    if (!dataDir || !workspaceId || !processId || !deps) {
        return { tools: [], suffix: '' };
    }

    const enabled = opts?.enabled
        ?? resolveConfig(path.join(dataDir, CONFIG_FILE_NAME)).LLMToolSystemOne.enabled;
    if (!enabled) {
        return { tools: [], suffix: '' };
    }

    const { tool } = createSystemOneTool({ ...deps, workspaceId });
    // No prose suffix — the tool description carries its own guidance.
    return { tools: [tool], suffix: '' };
}

// ============================================================================
// Query Pull Request (read-only)
// ============================================================================

export function buildQueryPullRequestToolsAddon(
    dataDir: string | undefined,
    workspaceId: string | undefined,
    processId: string | undefined,
    opts?: { createClient?: QueryPullRequestToolDeps['createClient'] },
): { tools: Tool<any>[]; suffix: string } {
    if (!dataDir || !workspaceId || !processId) {
        return { tools: [], suffix: '' };
    }

    const { tool } = createQueryPullRequestTool({ dataDir, workspaceId, processId, createClient: opts?.createClient });
    // No prose suffix — the tool description carries its own guidance.
    return { tools: [tool], suffix: '' };
}

// ============================================================================
// Chat Pad (write-only; gated by features.chatPad)
// ============================================================================

export function buildPadToolsAddon(
    dataDir: string | undefined,
    store: ProcessStore | undefined,
    workspaceId: string | undefined,
    processId: string | undefined,
    opts?: { enabled?: boolean },
): { tools: Tool<any>[]; suffix: string } {
    if (!dataDir || !store || !workspaceId || !processId) {
        return { tools: [], suffix: '' };
    }

    const enabled = opts?.enabled
        ?? resolveConfig(path.join(dataDir, CONFIG_FILE_NAME)).features.chatPad;
    if (!enabled) {
        return { tools: [], suffix: '' };
    }

    const padStore = new ChatPadStore(store.getDatabase(), dataDir);
    const { tool } = createPadSetTool({ padStore, workspaceId, processId, processStore: store });
    // No prose suffix — the tool description carries its own guidance.
    return { tools: [tool], suffix: '' };
}

// ============================================================================
// Create Pull Request (autopilot-only — deps are passed only for write turns)
// ============================================================================

export function buildCreatePullRequestAddon(
    deps: CreatePullRequestToolDeps | undefined,
): { tools: Tool<any>[]; suffix: string } {
    if (!deps) {
        return { tools: [], suffix: '' };
    }
    const { tool } = createCreatePullRequestTool(deps);
    // No prose suffix — the tool description carries its own guidance.
    return { tools: [tool], suffix: '' };
}

// ============================================================================
// LLM Tool Preferences
// ============================================================================

/**
 * Filters the assembled tools + per-addon prose by the per-repo disabled
 * LLM tools list, and returns the surviving tools alongside the
 * aggregated `toolGuidance` block.
 *
 * Each entry in `toolsWithSuffix` is a named tool paired with the prose
 * that describes it. When a tool is disabled, both the tool and its prose
 * are removed from the output.
 *
 * The aggregated prose is exposed as `toolGuidance` (not `suffix`) because
 * callers route it into the system message via
 * `systemMessageBuilder().appendToolGuidance(...)` rather than appending
 * it to the user prompt.
 */
export function applyLlmToolPreferences(
    toolsWithSuffix: Array<{ tools: Tool<any>[]; suffix: string }>,
    disabledLlmTools: string[] | undefined,
): { tools: Tool<any>[]; toolGuidance: string } {
    const allTools: Tool<any>[] = [];
    let toolGuidance = '';

    for (const entry of toolsWithSuffix) {
        const filtered = filterDisabledLlmTools(entry.tools, disabledLlmTools);
        if (filtered.length > 0) {
            allTools.push(...filtered);
            toolGuidance += entry.suffix;
        }
    }

    return { tools: allTools, toolGuidance };
}

// Re-export for convenience
export { filterDisabledLlmTools } from '../llm-tools/llm-tool-registry';
