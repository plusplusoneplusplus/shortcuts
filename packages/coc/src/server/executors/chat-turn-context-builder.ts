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

import { isOrchestratorProcess, ORCHESTRATOR_EXCLUDED_BUILT_IN_TOOLS, ORCHESTRATOR_EXCLUDED_LLM_TOOLS, ORCHESTRATOR_GUIDANCE } from './orchestrator-profile';
import {
    createProjectThreadsTool, formatProjectThreadsDigest, formatProjectThreadsDigestDelta, listProjectThreads,
    projectThreadsDigestEntries, type ProjectThreadRow, type ProjectThreadsDigestEntry,
} from '../llm-tools/project-threads-tool';
import { hasCompactionSince } from './conversation-context-invalidation';
import { createResolveProjectThreadTool, createSetThreadReminderTool } from '../llm-tools/thread-reminder-tool';
import { createSetThreadResolvedTool, SET_THREAD_RESOLVED_TOOL_NAME, THREAD_RESOLVE_GUIDANCE } from '../processes/thread-auto-resolve';
import { isRepoGroupWorkspaceId, readRepoGroup } from '../workspaces/repo-group-workspace';
import { isSandboxWorkspaceId, readSandboxRecordByWorkspace } from '../sandboxes/sandbox-service';
import { createCloseDecisionTool, createRequestDecisionTool } from '../llm-tools/decision-tools';
import { createUpdateProjectInstructionsTool } from '../llm-tools/update-project-instructions-tool';
import { createAddProjectRepoTool } from '../llm-tools/add-project-repo-tool';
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
/** How project threads and orchestrators publish documents (shown on their Threads rows). */
export const PROJECT_ARTIFACT_GUIDANCE = 'Artifacts: when you write a plan, design, report, spec, findings or other document the user will read or review, '
    + 'save it with `write_artifact` (kind markdown, or html for a page) rather than as a repo file or a long reply. '
    + 'Keep updating that same artifact (pass its artifactId) as it changes, and name it in one line in your reply: '
    + 'it shows on this thread\'s row in the project\'s Threads list. Code changes still go in the repo.';

/** Project threads show what a user-visible change looks like (desktop, web or iOS alike). */
export const UI_SCREENSHOT_GUIDANCE = 'Screenshots: when you change something a user sees (UI or feature behavior), show it. '
    + 'Screenshot the real app if you can and save the image with `save_artifact_file`; if you can\'t run it '
    + '(e.g. no simulator here), make a quick mock of the new look as an html artifact and call it a mock. Name it in your reply.';

/**
 * The thread list shows a thread as Needs you only while it has an open
 * question or decision card. A blocker written only in the final reply
 * leaves the thread Idle, so the user never sees it waits on them.
 */
export const THREAD_BLOCKED_GUIDANCE = 'Blocked on the user: when you stop because only the user can unblock you '
    + '(an approval, access, a credential, a machine or tool you cannot reach, or a choice that is theirs), '
    + 'post that need with `ask_user` (or `request_decision` for a choice between options) before you end the turn, so the thread shows as Needs you. '
    + 'A need written only in your reply leaves the thread Idle and the user will not see that it waits on them.';

/**
 * A project thread's final reply goes back to the project chat as its result,
 * and the orchestrator relays it to the user: short by default, like the
 * orchestrator's own replies.
 */
export const THREAD_REPLY_GUIDANCE = 'Final reply: your last reply goes back to the project chat as this thread\'s result, and the user reads it there. '
    + 'Keep it short by default: 2-4 plain sentences on what changed, the PR link and its state (for example auto-merge on), and anything the user must do. '
    + 'No headings or long bullet lists; detail belongs in the PR description or an artifact. '
    + 'If the user asked for short updates, keep it shorter still; write a longer report only when the user asks for one. '
    + 'Say each thing once: never repeat what is done or what is left in a second paragraph. '
    + THREAD_BLOCKED_GUIDANCE;

/**
 * A project thread given a task too big for one PR works through it in
 * slices until the user's own done criteria hold, instead of stopping after
 * the first slice and leaving the next step to the user.
 */
export const THREAD_SLICES_GUIDANCE = 'Large tasks: when the task is too big for one PR, do it in slices (one PR each) and keep going until the user\'s own done criteria are met '
    + '(for example "a library only counts once its old code is deleted"); one slice is not the result. '
    + 'One PR at a time: base every PR on the default branch, never on another open PR\'s branch (a stacked PR gets only light CI). '
    + 'Once a slice\'s PR is open, you may start the next slice locally, but open its PR only after the previous one merged, '
    + 'on a branch rebased onto the latest default branch. '
    + 'Every slice works in this same checkout: once the previous PR merged, start the next slice with `git fetch origin && git switch -c <new branch> origin/<default branch>`. '
    + 'That is the expected way, not a branch switch to avoid, so do not ask the user about it or for a new sandbox. '
    + 'Do not add a git worktree per slice: each one needs its own install and build and fills the disk. '
    + 'After creating or switching a branch in a repo with a .gitmodules, run `git submodule update --init --recursive`. '
    + 'Never push a new slice onto a PR that is already open: each push restarts its full CI, so it can never merge, and its title stops matching. '
    + 'Push to an open PR only to fix its CI or review comments; if its scope changes anyway, update its title and description. '
    + 'A small machine, slow builds or a long session are not reasons to stop; go slower instead. '
    + 'End your turn before the criteria are met only when you are truly blocked or the user must decide something, and then say exactly what you need. '
    + 'If a message tells you to continue, pick up the next slice. '
    + 'A message that reaches you mid-turn comes before the next slice: read it and do what it asks first, even if it changes or stops the plan.';

/**
 * iOS threads once left their own simulators booted after their work was done
 * (five at once on one Mac).
 */
export const THREAD_CLEANUP_GUIDANCE = 'Cleanup: once your work or PR is done, shut down and delete the heavyweight things you created '
    + '(iOS simulators, emulators, Docker containers, background dev servers). Never touch ones you did not create.';

/**
 * A new thread's first message is the task the project chat delegated to it.
 * Wording such as "start ..." or "run it on the MacBook" once read as a
 * request to start a thread, and the thread sent its task back.
 */
export const THREAD_OWN_TASK_GUIDANCE = 'Your task: you are the thread the project chat started for this work. '
    + 'Your first message is your own task, even when it says to start, port or run something on a machine: do it yourself here. '
    + 'Never send your own task back to the project chat.';

/**
 * Hosts can be headless or have a locked screen (for example a Mac overnight);
 * a thread once blocked on the user to unlock it for unrelated GUI tests.
 * Another stopped before opening its PR to ask about failures that were
 * already on the default branch, on a card that named none of them.
 */
export const THREAD_TESTS_GUIDANCE = 'Tests: run the tests related to your change. '
    + 'When GUI-only tests (WebView, Electron, headed browser) cannot run on this host (no display, locked screen), skip them locally and let CI cover them. '
    + 'Never ask the user to unlock a screen or keep a display awake. '
    + 'Tests that also fail without your change (on the default branch) are not yours: do not fix them in this PR and do not ask the user about them. '
    + 'Open the PR anyway, list those failures in its description, and let CI decide; ask only when CI fails because of your change. '
    + 'Whenever you do ask about tests, name each failing test and its error in the question.';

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
        peers.send(origin.server, THREAD_MESSAGE, payload);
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
 * full list sits in the transcript.
 */
interface ProjectThreadsDigestState {
    entries: ProjectThreadsDigestEntry[];
    /** When the last full list was sent. */
    fullAt: string;
    /** How many turns the transcript had when the last full list was sent. */
    fullTurnCount: number;
}

function readDigestState(value: unknown): ProjectThreadsDigestState | undefined {
    const state = value as Partial<ProjectThreadsDigestState> | undefined;
    return state && Array.isArray(state.entries) && typeof state.fullAt === 'string' && typeof state.fullTurnCount === 'number'
        ? state as ProjectThreadsDigestState : undefined;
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
            const previous = readDigestState(process?.metadata?.projectThreadsDigest);
            const full = !sessionCarriesHistory || !previous || turns.length < previous.fullTurnCount
                || hasCompactionSince(turns, previous.fullTurnCount - 1, previous.fullAt, process?.metadata?.compaction);
            const text = full ? formatProjectThreadsDigest(rows, now) : formatProjectThreadsDigestDelta(rows, previous.entries, now);
            if (process && (full || text)) {
                const next: ProjectThreadsDigestState = full
                    ? { entries, fullAt: new Date(now).toISOString(), fullTurnCount: turns.length }
                    : { ...previous!, entries };
                await store.updateProcess(processId, {
                    metadata: { type: process.metadata?.type ?? 'chat', ...process.metadata, projectThreadsDigest: next },
                });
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

    const excludedTools: string[] = orchestrator ? [...ORCHESTRATOR_EXCLUDED_BUILT_IN_TOOLS] : [];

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
        excludeTools: orchestrator ? [...(input.excludeTools ?? []), ...ORCHESTRATOR_EXCLUDED_LLM_TOOLS] : input.excludeTools,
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
    }

    let canvasCatalog = '';
    if (input.canvasExtensionRuntime && input.dataDir && input.workspaceId
        && toolBundle.tools.some(tool => (CANVAS_EXTENSION_LLM_TOOL_NAMES as readonly string[]).includes(tool.name))) {
        try {
            const extensions = await discoverCanvasExtensions({
                config: input.canvasExtensionRuntime.config(), dataDir: input.dataDir,
                store: input.store, workspaceId: input.workspaceId,
            });
            if (extensions.length) {
                const line = (value: string) => value.replace(/\s+/g, ' ').trim();
                canvasCatalog = '\n\nInstalled canvas extensions (use list_canvas_capabilities for canvases and actions):\n'
                    + extensions.map(extension => `- ${line(extension.extensionKey)}${extension.description ? `: ${line(extension.description)}` : ''}`).join('\n');
            }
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
            const activated = input.browserActivation ?? /(?:^|\s)\/browser(?=\s|$)/i.test(input.query ?? '');
            if (activated && process && process.metadata?.browserMode !== true) {
                await input.store.updateProcess(processId, {
                    metadata: { type: process.metadata?.type ?? 'chat', ...process.metadata, browserMode: true },
                });
            }
            return activated || process?.metadata?.browserMode === true
                ? `Browser mode is active. Use the browser tool to browse and interact with ${input.browserRuntime?.getGuidance?.() ?? 'the desktop browser.'}`
                : '';
        });
    }
    return {
        browserPrompt: [projectThreadsDigest, browserPrompt].filter(Boolean).join('\n\n'),
        tools: toolBundle.tools,
        toolGuidance: toolBundle.toolGuidance + canvasCatalog + (orchestrator ? `\n\n${ORCHESTRATOR_GUIDANCE}` : '')
            + (projectChat && toolBundle.tools.some(tool => tool.name === 'write_artifact') ? `\n\n${PROJECT_ARTIFACT_GUIDANCE}` : '')
            + (projectThread ? `\n\n${THREAD_OWN_TASK_GUIDANCE}\n\n${THREAD_REPLY_GUIDANCE}\n\n${THREAD_SLICES_GUIDANCE}\n\n${THREAD_TESTS_GUIDANCE}\n\n${THREAD_CLEANUP_GUIDANCE}` : '')
            + (projectThread && toolBundle.tools.some(tool => tool.name === 'write_artifact') ? `\n\n${UI_SCREENSHOT_GUIDANCE}` : '')
            + (projectThread && toolBundle.tools.some(tool => tool.name === SET_THREAD_RESOLVED_TOOL_NAME) ? `\n\n${THREAD_RESOLVE_GUIDANCE}` : ''),
        excludedTools,
        orchestrator,
        askUser: toolBundle.askUser,
        scriptMcpTools: toolBundle.scriptMcpTools,
        dispose: () => {
            void toolBundle.mcpScope?.close();
        },
    };
}
