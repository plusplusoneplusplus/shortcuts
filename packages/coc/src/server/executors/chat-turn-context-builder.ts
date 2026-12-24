/**
 * Chat Turn Context Builder
 *
 * Centralizes common addon assembly for all chat-mode executor paths:
 * ask and autopilot (both `ChatBaseExecutor.buildStandardModeOptions`), Ralph
 * (RalphExecutor.buildModeOptions), and follow-up
 * (FollowUpExecutor.executeFollowUp).
 *
 * Returns one cohesive context object so callers do not need to
 * independently coordinate Memory V2 tools, Memory V2 prompt context,
 * SDK built-in exclusions, ask-user handles, and resource disposal.
 */

import { isOrchestratorProcess, orchestratorExcludedBuiltInTools, orchestratorExcludedLlmTools, orchestratorGuidance } from './orchestrator-profile';
import {
    createProjectThreadsTool, formatProjectThreadsDigest, formatProjectThreadsDigestDelta, listProjectThreads,
    projectThreadsDigestEntries, type ProjectThreadRow, type ProjectThreadsDigestEntry,
} from '../llm-tools/project-threads-tool';
import { browserModePrompt, browserModeRequested, buildTurnContextText, projectThreadsDigestIsFull, TURN_CONTEXT_GUIDANCE } from '@plusplusoneplusplus/coc-native';
import { createResolveProjectThreadTool, createSetThreadReminderTool } from '../llm-tools/thread-reminder-tool';
import { createSetThreadResolvedTool, SET_THREAD_RESOLVED_TOOL_NAME } from '../processes/thread-auto-resolve';
import { isRepoGroupWorkspaceId, readRepoGroup } from '../workspaces/repo-group-workspace';
import { isSandboxWorkspaceId, readSandboxRecordByWorkspace } from '../sandboxes/sandbox-service';
import { createCloseDecisionTool, createRequestDecisionTool } from '../llm-tools/decision-tools';
import { createUpdateProjectInstructionsTool } from '../llm-tools/update-project-instructions-tool';
import { createAddProjectRepoTool } from '../llm-tools/add-project-repo-tool';
import { linkedPullRequestTools } from '../llm-tools/linked-pull-requests-tool';
import { moveThreadTools } from '../llm-tools/move-thread-tool';
import { createWorkspaceDirectory } from '../servers/workspace-directory';
import type { CanvasExtensionRuntime } from '../llm-tools/canvas-extension-tools';
import { discoverCanvasExtensions } from '../canvas-extensions/discovery';
import { CANVAS_EXTENSION_LLM_TOOL_NAMES } from '../llm-tools/llm-tool-registry';
import { createExtensionSessionTools } from '../llm-tools/extension-session-tools';
import { getLogger, LogCategory } from '@plusplusoneplusplus/coc-core';
import { getProcessInfo, type ProcessStore } from '@plusplusoneplusplus/forge';
import type { Tool, ToolEvent } from '../../agents';
import type { EnqueueChatFn, SendMessageFn, SendToConversationRuntimeOptions, SendToConversationToolOptions } from '../llm-tools/send-to-conversation-tool';
import type { LaunchRalphFn } from '../ralph/ralph-launch-service';
import type { AskUserToolDeps } from '../llm-tools/ask-user-tool';
import type { WakeupToolDeps, CronToolDeps } from '../llm-tools/cron-tools';
import type { CreatePullRequestToolDeps } from '../llm-tools/create-pull-request-tool';
import type { SystemOneAddonDeps } from './prompt-builder';
import { buildChatToolBundle } from './chat-tool-builder';
import { resolveChatMcpServersForWorkspace } from './mcp-tool-enforcement';
import type { LlmToolApprovalRecord } from './llm-tool-approval-gate';
import type { ChatToolBundle } from './chat-tool-builder';
import type { KustoToolsRuntime } from '../kusto/kusto-client-runtime';
import type { OwnerScriptRunner } from './owner-script-runner';
import type { BrowserControlRuntime } from '@plusplusoneplusplus/coc-shared/coc';
import type { BrowserToolStateStore } from '../llm-tools/browser-tools';
import { processOperationAdmission } from '../processes/process-operation-admission';
import { isProjectThreadWorkspace } from '../triggers/pr-auto-repair';
import { THREAD_MESSAGE, type ThreadMessagePayload } from '../peers/thread-messages';

// ============================================================================
// Types
// ============================================================================

export interface ChatTurnContextInput {
    /** Background scripts omit questions and automatically deny approval-gated tools. */
    unattendedScript?: boolean;
    dataDir?: string;
    store: ProcessStore;
    workspaceId?: string;
    processId?: string;
    /** The current prompt text; a `/browser` command in it activates browser mode. */
    query?: string;
    followUpSuggestions?: { enabled: boolean; count: number };
    /**
     * Bound in-process enqueue capability. When present (and the opt-in
     * `send_message` tool is enabled by preferences), an agent can spawn a
     * brand-new chat. Absent → the addon no-ops and the tool is not offered.
     */
    enqueueChat?: EnqueueChatFn;
    /**
     * Bound in-process follow-up delivery capability. Enables the post mode of
     * `send_message` (posting `content` into an existing conversation).
     * Absent → post mode reports the capability is unavailable.
     */
    sendMessage?: SendMessageFn;
    /** Bound in-process Ralph launch for `send_message` mode "ralph". */
    launchRalph?: LaunchRalphFn;
    /** Runtime provider/tier helpers used by send_message. */
    sendToConversationRuntime?: SendToConversationRuntimeOptions;
    scheduleWakeup?: WakeupToolDeps;
    cronTools?: CronToolDeps;
    askUser?: {
        enabled: boolean;
        deps: AskUserToolDeps;
    };
    /** Decision service + ledger wiring for `system_one`; absent → the tool is not offered. */
    systemOne?: SystemOneAddonDeps;
    kustoRuntime?: KustoToolsRuntime;
    canvasExtensionRuntime?: CanvasExtensionRuntime;
    /** Owner-bound script runner behind canvas `host.runScript`. */
    ownerScriptRunner?: OwnerScriptRunner;
    browserRuntime?: BrowserControlRuntime;
    browserInputAllowed?: boolean;
    browserState?: BrowserToolStateStore;
    browserSignal?: AbortSignal;
    browserActivation?: boolean;
    browserOnly?: boolean;
    /**
     * True when this turn resumes a live provider session that still holds the
     * earlier turns (a native resume). An orchestrator then gets only the
     * threads that changed since the list it already has; otherwise (a first
     * turn, a history rebuild) it gets the full list.
     */
    sessionCarriesHistory?: boolean;
    /**
     * `create_pull_request` wiring. Autopilot-only: pass it for write-capable
     * turns and omit it in ask mode so read-only chats never see the tool.
     */
    createPullRequest?: CreatePullRequestToolDeps;
    /** Offers `app_preview`; write-capable turns only. */
    appPreview?: boolean;
    /** Additional tool names to exclude beyond workspace preferences. */
    excludeTools?: string[];
    /** Told how each approval-gated LLM tool call was settled (timeline badge). */
    onLlmToolApprovalDecision?: (record: LlmToolApprovalRecord) => void;
    /** False leaves out `run_tool_script` (Codex code-mode models already have `functions.exec`). */
    includeToolScripting?: boolean;
    /** Receives `run_tool_script` inner-call events so the timeline nests them under the script. */
    onNestedToolEvent?: (event: ToolEvent) => void;
    /**
     * Turn working directory, the fallback root when resolving the workspace's
     * MCP servers for `run_tool_script`.
     */
    workingDirectory?: string;
    /** Internal SDK extension dispatch; never supplied by tool arguments. */
    completeMcpResults?: boolean;
}

export interface ChatTurnContext {
    /** Per-turn prompt prefix: browser-mode note and, for orchestrators, the project's threads. */
    browserPrompt: string;
    /** AI-callable tool definitions. */
    tools: Tool<any>[];
    /** Aggregated tool-guidance prose — route into system message via `appendToolGuidance`. */
    toolGuidance: string;
    /**
     * Built-in Copilot tool names to suppress for this session.
     * Pass as `excludedTools` to `aiService.sendMessage(...)` when non-empty.
     */
    excludedTools: string[];
    /**
     * Whether this turn runs a project orchestrator chat. Orchestrators pin
     * their warm provider client (no idle TTL) so they never go cold.
     */
    orchestrator: boolean;
    /** Ask-user addon handles (defined when askUser.enabled is true). */
    askUser?: ChatToolBundle['askUser'];
    /** Gated `mcp_list_tools` / `mcp_call` for top-level owner scripts; closed by `dispose`. */
    scriptMcpTools?: ChatToolBundle['scriptMcpTools'];
    /** What `browserPrompt` and `toolGuidance` are worded from, for a turn whose prompt `coc-server` writes. */
    parts: {
        toolGuidance: string;
        canvasExtensions?: { extensionKey: string; description?: string }[];
        browserGuidance?: string;
        projectThreadsDigest: string;
    };
    /** Dispose all open resources (script MCP clients). Safe to call multiple times. */
    dispose: () => void;
}

// ============================================================================
// Builder
// ============================================================================

/**
 * Assemble the common chat-turn capability context for any executor path.
 *
 * This is the single source-of-truth for wiring SDK built-in exclusions, ask-user handles, and cron/work-item
 * tools into one cohesive object. Callers pass the returned `ChatTurnContext`
 * into their system message builder and `sendMessage` options rather than
 * assembling these artifacts individually.
 *
 * @example
 * ```typescript
 * const ctx = await buildChatTurnContext({
 *     dataDir: this.dataDir,
 *     store: this.store,
 *     workspaceId: payload.workspaceId,
 *     processId,
 *     query: prompt,
 *     followUpSuggestions: this.followUpSuggestions,
 *     scheduleWakeup: cronDeps.scheduleWakeup,
 *     cronTools: cronDeps.cronTools,
 * });
 *
 * try {
 *     const systemMessage = await systemMessageBuilder()
 *         .append(modePrompt)
 *         .appendToolGuidance(ctx.toolGuidance)
 *         .build();
 *
 *     await aiService.sendMessage({
 *         tools: ctx.tools,
 *         excludedTools: ctx.excludedTools,
 *         systemMessage,
 *         ...
 *     });
 * } finally {
 *     ctx.dispose();
 * }
 * ```
 */
/**
 * A project thread's way back to its project chat, the one chat that starts
 * threads. A thread in the project folder belongs to that project; a sandbox
 * this server made for one of its own projects names it in its origin. A
 * sandbox hosted for another server's project has no project chat here.
 */
function projectThreadOf(input: Pick<ChatTurnContextInput, 'workspaceId' | 'store' | 'dataDir' | 'processId' | 'sendToConversationRuntime'>): NonNullable<SendToConversationToolOptions['projectThread']> {
    const workspaceId = input.workspaceId!;
    const record = isRepoGroupWorkspaceId(workspaceId) ? undefined : readSandboxRecordByWorkspace(input.store, workspaceId);
    const projectId = isRepoGroupWorkspaceId(workspaceId) ? workspaceId : record?.local ? record.origin?.project : undefined;
    // A sandbox hosted here for another server's project: messages go to that server.
    const origin = record && !record.local ? record.origin : undefined;
    const peers = input.sendToConversationRuntime?.peers;
    const toOrigin = origin?.server && peers && input.processId ? async (target: string, content: string) => {
        const title = await threadTitle(input.store, input.processId!);
        const payload: ThreadMessagePayload = {
            ...(origin.project ? { project: origin.project } : {}),
            sandboxId: record!.id,
            target,
            content,
            from: { chatId: input.processId!, ...(title ? { title } : {}) },
        };
        await peers.send(origin.server, THREAD_MESSAGE, payload);
    } : undefined;
    return {
        projectChat: () => projectId && input.dataDir ? readRepoGroup(input.dataDir, projectId)?.orchestratorProcessId : undefined,
        // Its sibling threads are found, on any server, through this project's thread links.
        ...(projectId ? { projectId } : {}),
        ...(toOrigin ? { toOrigin } : {}),
    };
}

async function threadTitle(store: ProcessStore, processId: string): Promise<string | undefined> {
    try {
        const proc = await store.getProcess(processId);
        return proc?.title || undefined;
    } catch {
        return undefined;
    }
}

/**
 * What an orchestrator's thread list looked like when it was last sent
 * (`metadata.projectThreadsDigest`): the listed threads, and where the last
 * full list sits in the transcript. Its shape is checked natively
 * (`projectThreadsDigestIsFull`).
 */
interface ProjectThreadsDigestState {
    entries: ProjectThreadsDigestEntry[];
    /** When the last full list was sent. */
    fullAt: string;
    /** How many turns the transcript had when the last full list was sent. */
    fullTurnCount: number;
}

/**
 * The thread list for the start of an orchestrator turn. Every turn stays in
 * the provider session, so the whole list goes out only when the session may
 * not have it: no list sent yet, a session that does not carry history, or a
 * compaction since the last full list. Otherwise only the changed threads go
 * out, and nothing when none changed. The state is saved before the turn is
 * sent; saving is best-effort (a failure only means the next turn diffs
 * against an older list).
 */
export async function projectThreadsTurnDigest(
    store: ProcessStore, processId: string, rows: readonly ProjectThreadRow[], sessionCarriesHistory: boolean, now: number = Date.now(),
): Promise<string> {
    const entries = projectThreadsDigestEntries(rows, now);
    try {
        return await processOperationAdmission.runExclusive(processId, async () => {
            const process = await store.getProcess(processId);
            const turns = process?.conversationTurns ?? [];
            const saved = process?.metadata?.projectThreadsDigest;
            const full = projectThreadsDigestIsFull({ state: saved, sessionCarriesHistory, turns, compaction: process?.metadata?.compaction });
            // Not full means the saved state has its shape.
            const previous = full ? undefined : saved as ProjectThreadsDigestState;
            const text = full ? formatProjectThreadsDigest(rows, now) : formatProjectThreadsDigestDelta(rows, previous!.entries, now);
            if (process && (full || text)) {
                const next: ProjectThreadsDigestState = full
                    ? { entries, fullAt: new Date(now).toISOString(), fullTurnCount: turns.length }
                    : { ...previous!, entries };
                await store.updateProcess(processId, {
                    metadata: { type: process.metadata?.type ?? 'chat', ...process.metadata, projectThreadsDigest: next },
                }, process.metadata);
            }
            return text;
        });
    } catch (error) {
        getLogger().warn(LogCategory.AI, `Could not use the saved thread list for ${processId}; sending the full list: ${error instanceof Error ? error.message : error}`);
        return formatProjectThreadsDigest(rows, now);
    }
}

export async function buildChatTurnContext(input: ChatTurnContextInput): Promise<ChatTurnContext> {
    // Scripts reach the same MCP servers the turn resolves for its workspace;
    // nothing is started until a script uses one.
    const orchestrator = await isOrchestratorProcess(input.store, input.processId, input.workspaceId);
    const scriptsMayUseMcp = !orchestrator && (input.includeToolScripting !== false || input.unattendedScript === true) && !input.browserOnly;
    const mcpServers = scriptsMayUseMcp
        ? await resolveChatMcpServersForWorkspace({
            store: input.store, dataDir: input.dataDir, workspaceId: input.workspaceId, workingDirectory: input.workingDirectory,
        })
        : undefined;

    const excludedTools: string[] = orchestrator ? [...orchestratorExcludedBuiltInTools()] : [];

    // Project threads and orchestrators publish their documents as artifacts, as Claude app threads do,
    // since their rows in the Threads list show them.
    const projectChat = isProjectThreadWorkspace(input.workspaceId);
    const projectThread = projectChat && !orchestrator ? projectThreadOf(input) : undefined;
    const toolBundle = buildChatToolBundle({
        unattendedScript: input.unattendedScript,
        dataDir: input.dataDir,
        store: input.store,
        workspaceId: input.workspaceId,
        processId: input.processId,
        followUpSuggestions: input.followUpSuggestions,
        enqueueChat: input.enqueueChat,
        sendMessage: input.sendMessage,
        launchRalph: input.launchRalph,
        sendToConversationRuntime: input.sendToConversationRuntime,
        ...(projectThread ? { projectThread } : {}),
        scheduleWakeup: input.scheduleWakeup,
        cronTools: input.cronTools,
        askUser: input.askUser,
        systemOne: input.systemOne,
        kustoRuntime: input.kustoRuntime,
        canvasExtensionRuntime: input.browserOnly ? undefined : input.canvasExtensionRuntime,
        ownerScriptRunner: input.ownerScriptRunner,
        browserRuntime: input.browserRuntime,
        browserInputAllowed: input.browserInputAllowed,
        browserState: input.browserState,
        browserSignal: input.browserSignal,
        createPullRequest: input.createPullRequest,
        appPreview: input.appPreview,
        excludeTools: orchestrator ? [...(input.excludeTools ?? []), ...orchestratorExcludedLlmTools()] : input.excludeTools,
        onLlmToolApprovalDecision: input.onLlmToolApprovalDecision,
        includeToolScripting: orchestrator ? false : input.includeToolScripting,
        onNestedToolEvent: input.onNestedToolEvent,
        mcpServers,
        completeMcpResults: input.completeMcpResults,
        workingDirectory: input.workingDirectory,
        mcpExcludedTools: excludedTools,
        ...(input.browserOnly ? {
            includeFollowUpSuggestions: false, includeSearchConversations: false,
            includeTavilyWebSearch: false, includeScheduleWakeup: false,
            includeCanvasTools: false, includeKustoTools: false, includeSystemOneTool: false,
            includeToolScripting: false,
        } : {}),
    });

    // The orchestrator sees its project's threads at the top of every turn, so
    // it continues a related thread instead of starting a duplicate.
    let projectThreadsDigest = '';
    if (orchestrator && input.processId && input.workspaceId && input.sendToConversationRuntime?.projectThreads) {
        const threadsDeps = {
            projectId: input.workspaceId,
            orchestratorProcessId: input.processId,
            store: input.store,
            threads: input.sendToConversationRuntime.projectThreads,
            ...(input.dataDir ? { readMarks: () => readRepoGroup(input.dataDir!, input.workspaceId!) } : {}),
        };
        if (!input.browserOnly) {
            try {
                projectThreadsDigest = await projectThreadsTurnDigest(
                    input.store, input.processId, await listProjectThreads(threadsDeps), input.sessionCarriesHistory === true);
            } catch (error) {
                getLogger().warn(LogCategory.AI, `Project threads digest unavailable for this turn: ${error instanceof Error ? error.message : error}`);
            }
        }
        toolBundle.tools.push(createProjectThreadsTool({
            ...threadsDeps,
            ...(input.dataDir ? { otherProject: async (projectId: string) => {
                if (!isRepoGroupWorkspaceId(projectId) || !readRepoGroup(input.dataDir!, projectId)) return undefined;
                const orchestratorProcessId = await input.sendToConversationRuntime?.projectMessages?.orchestrator(projectId);
                return { ...(orchestratorProcessId ? { orchestratorProcessId } : {}), readMarks: () => readRepoGroup(input.dataDir!, projectId) };
            } } : {}),
        }));
    }

    // Decision cards: the project chat and every chat in a project (its folder or a sandbox).
    if (input.processId && input.workspaceId && (orchestrator || isRepoGroupWorkspaceId(input.workspaceId) || isSandboxWorkspaceId(input.workspaceId))) {
        const decisionDeps = { processId: input.processId, store: input.store };
        toolBundle.tools.push(createRequestDecisionTool(decisionDeps), createCloseDecisionTool(decisionDeps));
    }

    if (orchestrator && input.workspaceId && input.dataDir) {
        const projectId = input.workspaceId;
        const projectThreads = input.sendToConversationRuntime?.projectThreads;
        toolBundle.tools.push(
            createSetThreadReminderTool({ dataDir: input.dataDir, projectId }),
            createResolveProjectThreadTool({
                dataDir: input.dataDir, projectId,
                ...(projectThreads ? { sandboxThreads: () => projectThreads.list(projectId) } : {}),
            }),
        );
    }

    // Project threads resolve themselves once their work is done and their PRs merge.
    if (projectThread && input.processId) {
        toolBundle.tools.push(createSetThreadResolvedTool({ processId: input.processId, store: input.store }));
    }

    if (orchestrator && input.workspaceId && input.sendToConversationRuntime?.projectInstructions) {
        toolBundle.tools.push(createUpdateProjectInstructionsTool({
            projectId: input.workspaceId,
            instructions: input.sendToConversationRuntime.projectInstructions,
        }));
    }

    if (orchestrator && input.workspaceId && input.dataDir && input.sendToConversationRuntime?.projectMembership) {
        toolBundle.tools.push(createAddProjectRepoTool({
            projectId: input.workspaceId,
            store: input.store,
            directory: input.sendToConversationRuntime.workspaceDirectory ?? createWorkspaceDirectory({ store: input.store }),
            dataDir: input.dataDir,
            membership: input.sendToConversationRuntime.projectMembership,
            ...(input.processId ? { processId: input.processId } : {}),
            ...(input.askUser ? { askUser: input.askUser.deps } : {}),
        }));
        if (input.processId) {
            toolBundle.tools.push(...linkedPullRequestTools({ dataDir: input.dataDir, projectId: input.workspaceId, processId: input.processId }));
            toolBundle.tools.push(...moveThreadTools({ dataDir: input.dataDir, projectId: input.workspaceId, processId: input.processId }));
        }
    }

    let canvasExtensions: { extensionKey: string; description?: string }[] | undefined;
    if (input.canvasExtensionRuntime && input.dataDir && input.workspaceId
        && toolBundle.tools.some(tool => (CANVAS_EXTENSION_LLM_TOOL_NAMES as readonly string[]).includes(tool.name))) {
        try {
            const extensions = await discoverCanvasExtensions({
                config: input.canvasExtensionRuntime.config(), dataDir: input.dataDir,
                store: input.store, workspaceId: input.workspaceId,
            });
            canvasExtensions = extensions.map(({ extensionKey, description }) => ({ extensionKey, description }));
        } catch (error) {
            await toolBundle.mcpScope?.close();
            throw error;
        }
    }

    // Copilot extensions run for the conversation as they do for a CLI session; their
    // joinSession tools join this turn's tool list.
    // Turns that leave out the fixed canvas extension tools (restricted, browser-only) get none either.
    if (input.canvasExtensionRuntime && !orchestrator && !input.unattendedScript && input.dataDir && input.workspaceId && input.processId
        && input.canvasExtensionRuntime.config().canvasExtensions?.enabled
        && toolBundle.tools.some(tool => (CANVAS_EXTENSION_LLM_TOOL_NAMES as readonly string[]).includes(tool.name))) {
        try {
            toolBundle.tools.push(...await createExtensionSessionTools({
                config: input.canvasExtensionRuntime.config, hosts: input.canvasExtensionRuntime.hosts,
                dataDir: input.dataDir, processStore: input.store, workspaceId: input.workspaceId, processId: input.processId,
            }, new Set([...toolBundle.tools.map(tool => tool.name), ...excludedTools]),
            message => getLogger().warn(LogCategory.AI, message)));
        } catch (error) {
            getLogger().warn(LogCategory.AI, `Copilot extension tools are unavailable for this turn: ${error instanceof Error ? error.message : error}`);
        }
    }

    let browserPrompt = '';
    if (toolBundle.tools.some(tool => tool.name === 'browser') && input.processId) {
        const processId = input.processId;
        browserPrompt = await processOperationAdmission.runExclusive(processId, async () => {
            const process = await getProcessInfo(input.store, processId, input.workspaceId);
            const activated = input.browserActivation ?? browserModeRequested(input.query);
            if (activated && process && process.metadata?.browserMode !== true) {
                await input.store.updateProcess(processId, {
                    metadata: { type: process.metadata?.type ?? 'chat', ...process.metadata, browserMode: true },
                }, process.metadata);
            }
            return activated || process?.metadata?.browserMode === true
                ? browserModePrompt(input.browserRuntime?.getGuidance?.())
                : '';
        });
    }
    const text = buildTurnContextText({
        baseGuidance: toolBundle.toolGuidance,
        canvasExtensions,
        orchestrator,
        projectChat,
        projectThread: projectThread !== undefined,
        toolNames: toolBundle.tools.map(tool => tool.name),
        orchestratorGuidance: orchestratorGuidance(),
        threadResolveToolName: SET_THREAD_RESOLVED_TOOL_NAME,
        threadResolveGuidance: TURN_CONTEXT_GUIDANCE.THREAD_RESOLVE_GUIDANCE,
        projectThreadsDigest,
        browserPrompt,
    });
    return {
        browserPrompt: text.browserPrompt,
        tools: toolBundle.tools,
        toolGuidance: text.toolGuidance,
        excludedTools,
        orchestrator,
        parts: {
            toolGuidance: toolBundle.toolGuidance, canvasExtensions,
            browserGuidance: input.browserRuntime?.getGuidance?.(), projectThreadsDigest,
        },
        askUser: toolBundle.askUser,
        scriptMcpTools: toolBundle.scriptMcpTools,
        dispose: () => {
            void toolBundle.mcpScope?.close();
        },
    };
}
