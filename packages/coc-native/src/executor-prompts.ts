/**
 * The chat executors' prompt text, run natively (`rust/core/src/executors`).
 *
 * Was coc `server/executors/`: `prompt-tags.ts`, `reply-text.ts`,
 * `continuation-mode.ts`, `conversation-context-invalidation.ts`, the pure
 * half of `chat-mode-directive.ts`, `system-message-builder.ts`,
 * `chat-turn-system-message.ts` and the pure half of `prompt-builder.ts`.
 * The exported names and shapes are the old ones. coc keeps the store writes
 * (`persistChatModeContextOnUserTurn`) and the tool wiring.
 *
 * Also the filesystem half of `skill-config-resolver.ts` (skill folder
 * candidates, OneDrive detection, the staged effective-skills folder and the
 * skill path diagnostics) with `effective-skills-resolver.ts`, the chat-style
 * re-injection decision of `chat-style-prompt.ts` and the title text of
 * `title-generator.ts`. Those last two cross as UTF-16 so lone surrogates in
 * admin style prompts and user text survive.
 *
 * Turns cross slimmed to what the decisions read: role, `displayOnly`,
 * `chatModeContext`, the timeline's compaction items and the timestamp
 * (`Date` as epoch milliseconds, anything else as `String(timestamp)`).
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import type { TurnPerformanceEvent, TurnPerformanceStatus } from './forge-ai';
import type { AutoFolderContext } from './forge-tasks';

/** The slice of the addon this capability needs. */
export interface NativeExecutorPromptsAddon {
    executorPromptsCall: typeof Bindings.executorPromptsCall;
    executorPromptsConstants: typeof Bindings.executorPromptsConstants;
    executorPromptsBuildSystemMessage: typeof Bindings.executorPromptsBuildSystemMessage;
    executorPromptsBuildChatTurnSystemMessage: typeof Bindings.executorPromptsBuildChatTurnSystemMessage;
    executorSkillOnedriveRoots: typeof Bindings.executorSkillOnedriveRoots;
    executorSkillUnified: typeof Bindings.executorSkillUnified;
    executorSkillEffectivePaths: typeof Bindings.executorSkillEffectivePaths;
    executorChatStyleShouldInject: typeof Bindings.executorChatStyleShouldInject;
    executorTitleDeriveScriptTitle: typeof Bindings.executorTitleDeriveScriptTitle;
    executorTitlePrompt: typeof Bindings.executorTitlePrompt;
    executorTitleClean: typeof Bindings.executorTitleClean;
}

const ADDON_FUNCTIONS: readonly (keyof NativeExecutorPromptsAddon)[] = [
    'executorPromptsCall',
    'executorPromptsConstants',
    'executorPromptsBuildSystemMessage',
    'executorPromptsBuildChatTurnSystemMessage',
    'executorSkillOnedriveRoots',
    'executorSkillUnified',
    'executorSkillEffectivePaths',
    'executorChatStyleShouldInject',
    'executorTitleDeriveScriptTitle',
    'executorTitlePrompt',
    'executorTitleClean',
];

let cached: NativeExecutorPromptsAddon | undefined;

/** Required capability; a missing or stale addon is a hard error. */
export function loadNativeExecutorPrompts(): NativeExecutorPromptsAddon {
    if (cached) return cached;
    const addon = loadNativeAddon() as Record<string, unknown> | null;
    if (addon && ADDON_FUNCTIONS.every(name => typeof addon[name] === 'function')) {
        return (cached = addon as unknown as NativeExecutorPromptsAddon);
    }
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the executor prompt capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/** Runs one operation; `undefined` arguments cross as JSON `null`. */
function call<T>(op: string, ...args: unknown[]): T | undefined {
    const out = loadNativeExecutorPrompts().executorPromptsCall(op, JSON.stringify(args));
    return out == null ? undefined : JSON.parse(out) as T;
}

// ============================================================================
// Shared shapes
// ============================================================================

type ChatMode = 'ask' | 'autopilot' | 'ralph';
type LegacyChatMode = ChatMode | 'plan' | 'sentinel';
type ChatProvider = 'copilot' | 'codex' | 'claude' | 'freehand';

/** The system message config the executors pass to the agent. */
export interface ExecutorSystemMessage {
    mode: 'append';
    content: string;
}

/** Where a plan belongs when the user asks to save one. */
export interface PlanSaveContext {
    tasksRoot: string;
    existingFolders: string[];
}

/** The conversation turn fields the decisions read. */
export interface PromptConversationTurn {
    role?: string;
    displayOnly?: boolean;
    timestamp?: unknown;
    chatModeContext?: string;
    timeline?: ReadonlyArray<{ type?: string; compaction?: { phase?: string } } | null | undefined> | null;
}

/** `metadata.compaction`: the lifecycle of the most recent `/compact` run. */
export interface PromptCompactionState {
    state?: string;
    completedAt?: string;
}

function slimTimestamp(timestamp: unknown): number | string | null {
    if (timestamp instanceof Date) {
        const ms = timestamp.getTime();
        return Number.isNaN(ms) ? null : ms;
    }
    return String(timestamp);
}

function slimTurn(turn: PromptConversationTurn | null | undefined): unknown {
    if (!turn || typeof turn !== 'object') return null;
    return {
        role: turn.role,
        displayOnly: turn.displayOnly,
        timestamp: slimTimestamp(turn.timestamp),
        chatModeContext: turn.chatModeContext,
        timeline: (turn.timeline ?? []).filter(item => item?.type === 'compaction')
            .map(item => ({ type: item!.type, compaction: item!.compaction ? { phase: item!.compaction.phase } : undefined })),
    };
}

function slimTurns(turns: readonly (PromptConversationTurn | null | undefined)[] | undefined): unknown {
    return Array.isArray(turns) ? turns.map(slimTurn) : turns;
}

// ============================================================================
// Text constants
// ============================================================================

/** The prompt text constants, by their old export names. */
export interface ExecutorPromptConstants {
    CHAT_MODE_DIRECTIVE_TAG: string;
    READ_ONLY_TAG: string;
    READ_ONLY_SYSTEM_MESSAGE: string;
    PLAN_SAVE_GUIDANCE_INTRO: string;
    MODE_SWITCHED_TO_AUTOPILOT_NOTE: string;
    DEFAULT_AGENT_INSTRUCTIONS: string;
    GLOBAL_SYSTEM_PROMPT_TAG: string;
    SOURCE_LOCATION_MARKDOWN_LINK_SYSTEM_MESSAGE: string;
    /** Provider built-in tools a project orchestrator turn must not offer. */
    ORCHESTRATOR_EXCLUDED_BUILT_IN_TOOLS: readonly string[];
    /** CoC tools a project orchestrator turn must not offer. */
    ORCHESTRATOR_EXCLUDED_LLM_TOOLS: readonly string[];
    /** The guidance a project orchestrator turn carries. */
    ORCHESTRATOR_GUIDANCE: string;
    /** The prompts Admin > System Prompts lists. */
    BUILT_IN_PROMPTS: readonly BuiltInPrompt[];
}

/** A built-in prompt text, listed read-only in Admin > System Prompts. */
export interface BuiltInPrompt {
    id: string;
    title: string;
    /** Where it is used, for grouping. */
    group: string;
    /** The source file that defines it, for display. */
    source: string;
    description: string;
    text: string;
}

let constants: ExecutorPromptConstants | undefined;

/** The prompt text constants the native side owns. */
export function executorPromptConstants(): ExecutorPromptConstants {
    return (constants ??= JSON.parse(loadNativeExecutorPrompts().executorPromptsConstants()) as ExecutorPromptConstants);
}

// ============================================================================
// Prompt tags
// ============================================================================

/** Wrap `body` in a `<tag>…</tag>` block on its own lines. */
export function tagBlock(tag: string, body: string): string {
    return call<string>('tagBlock', tag, body)!;
}

/** A {@link tagBlock} after the blank line that separates tool-guidance suffixes. */
export function tagGuidanceSuffix(tag: string, body: string): string {
    return call<string>('tagGuidanceSuffix', tag, body)!;
}

// ============================================================================
// Reply text
// ============================================================================

/** The tool call fields the reply text reads. */
export interface ReplyToolCall {
    name: string;
    status?: string;
    result?: unknown;
    args?: unknown;
    error?: unknown;
    parentToolCallId?: string;
}

function slimToolCalls(toolCalls: readonly ReplyToolCall[] | undefined): unknown {
    return toolCalls?.map(c => ({
        name: c.name,
        status: c.status,
        result: typeof c.result === 'string' ? c.result : undefined,
        args: c.args == null || typeof c.args !== 'object' ? undefined : { summary: (c.args as { summary?: unknown }).summary },
        error: c.error ? true : undefined,
        parentToolCallId: c.parentToolCallId ? true : undefined,
    }));
}

/** The summary of the turn's last finished top-level `task_complete` call, or ''. */
export function getTaskCompleteSummary(toolCalls: readonly ReplyToolCall[] | undefined): string {
    return call<string>('getTaskCompleteSummary', slimToolCalls(toolCalls))!;
}

/** A turn's reply: the model's text, else the `task_complete` summary, else ''. */
export function resolveReplyText(response: string | undefined, toolCalls: readonly ReplyToolCall[] | undefined): string {
    return call<string>('resolveReplyText', response, slimToolCalls(toolCalls))!;
}

// ============================================================================
// Continuation mode
// ============================================================================

export type ContinuationMode = 'native-resume' | 'reconstructed';

export interface ContinuationDecisionInput {
    /** The conversation's authoritative provider/session binding. */
    binding: { provider: string; sessionId?: string };
    /** Concrete provider accepted with this message; omitted keeps the binding's. */
    requestedProvider?: ChatProvider;
    /** Stopped-chat strict continuation target (same provider only). */
    strictResumeSessionId?: string;
}

export interface ContinuationDecision {
    mode: ContinuationMode;
    provider: ChatProvider;
    /** Native session id to resume; never set for a reconstructed continuation. */
    resumeSessionId?: string;
    providerChanged: boolean;
    /** The resumed session must be the exact requested one. */
    strictResume: boolean;
}

/**
 * Decide how a follow-up continues: native resume of the bound provider's
 * session, or a continuation rebuilt from CoC's transcript. A session id
 * created by one provider is never offered to another.
 */
export function resolveContinuationMode(input: ContinuationDecisionInput): ContinuationDecision {
    return call<ContinuationDecision>('resolveContinuationMode', input)!;
}

// ============================================================================
// Compaction
// ============================================================================

/** True when the provider compacted the context on its own during this turn. */
export function hasProviderCompaction(turn: PromptConversationTurn | undefined): boolean {
    return call<boolean>('hasProviderCompaction', slimTurn(turn))!;
}

/** Whether the conversation was compacted after turn `turnIndex` / `timestamp`. */
export function hasCompactionSince(
    turns: readonly PromptConversationTurn[],
    turnIndex: number,
    timestamp: unknown,
    compaction: PromptCompactionState | undefined,
): boolean {
    return call<boolean>('hasCompactionSince', slimTurns(turns), turnIndex, slimTimestamp(timestamp), compaction)!;
}

// ============================================================================
// Chat mode directive
// ============================================================================

export interface ModeDirectiveInput {
    /** Mode this turn runs in. */
    mode: ChatMode;
    /** Mode the previous turn ran in; `undefined` on the first turn. */
    previousMode?: ChatMode;
    /** `.github/coc/instructions-<mode>.md`, already loaded. */
    modeInstructions?: string;
    /** Plan save destination, nested in the read-only section (ask mode only). */
    planSaveContext?: PlanSaveContext;
}

/** The tagged mode block for the outgoing user turn, or `undefined` when there is nothing to say. */
export function buildChatModeDirective(input: ModeDirectiveInput): string | undefined {
    return call<string>('buildChatModeDirective', input);
}

/** Prepend the directive to an outgoing prompt; identity when there is none. */
export function prependChatModeDirective(prompt: string, directive: string | undefined): string {
    return call<string>('prependChatModeDirective', prompt, directive)!;
}

/** Inputs for {@link shouldInjectChatModeDirective}. */
export interface ChatModeInjectionCheck {
    mode: ChatMode;
    previousMode?: ChatMode;
    /** Resolved mode instructions; authoritative only with `checkInstructionDrift`. */
    modeInstructions?: string;
    checkInstructionDrift?: boolean;
    /** Resolved plan destination; authoritative only with `checkPlanContextDrift`. */
    planSaveContext?: PlanSaveContext;
    checkPlanContextDrift?: boolean;
    /** The process's persisted turns. */
    turns: readonly PromptConversationTurn[] | undefined;
    compaction: PromptCompactionState | undefined;
    /** False when the turn rebuilds history instead of resuming a live session. */
    canResumeSession: boolean;
}

/**
 * Whether this follow-up's prompt needs the mode block: no live session, a
 * mode change, never injected, a compaction since, or (prompt side only)
 * mode-instruction or plan-destination drift.
 */
export function shouldInjectChatModeDirective(check: ChatModeInjectionCheck): boolean {
    return call<boolean>('shouldInjectChatModeDirective', { ...check, turns: slimTurns(check.turns) })!;
}

/** The pieces of a stored directive. */
export interface ParsedChatModeMarker {
    prose?: string;
    proseBase?: string;
    instructions?: string;
}

/** Split a stored `chatModeContext` marker back into its prose and instructions. */
export function parseChatModeMarker(marker: string): ParsedChatModeMarker {
    return call<ParsedChatModeMarker>('parseChatModeMarker', marker)!;
}

/** The chat-visible half of the directive: the mode prose only. */
export function buildChatModeDisplayBlock(input: { mode: ChatMode; previousMode?: ChatMode }): string | undefined {
    return call<string>('buildChatModeDisplayBlock', { mode: input.mode, previousMode: input.previousMode });
}

/** The disclosure block for a follow-up turn, or `undefined` when this turn sends nothing. */
export function buildFollowUpChatModeDisplayBlock(input: {
    mode: ChatMode;
    previousMode?: ChatMode;
    process: {
        conversationTurns?: readonly PromptConversationTurn[];
        metadata?: { compaction?: PromptCompactionState; orchestrator?: unknown };
        sdkSessionId?: string;
    } | undefined;
}): string | undefined {
    const process = input.process && {
        conversationTurns: slimTurns(input.process.conversationTurns),
        metadata: input.process.metadata && {
            compaction: input.process.metadata.compaction,
            orchestrator: input.process.metadata.orchestrator === true,
        },
        sdkSessionId: !!input.process.sdkSessionId,
    };
    return call<string>('buildFollowUpChatModeDisplayBlock', { mode: input.mode, previousMode: input.previousMode, process });
}

/** The payload fields the routing decisions read (never prompts or images). */
function taskView(task: { type?: string; displayName?: string; payload?: Record<string, unknown> } | undefined): unknown {
    if (!task) return undefined;
    const payload = task.payload;
    const context = payload?.context as Record<string, unknown> | undefined;
    const pick = (keys: string[]) => context == null || typeof context !== 'object'
        ? undefined
        : Object.fromEntries(keys.map(key => [key, context[key]]));
    return {
        type: task.type,
        displayName: task.displayName,
        payload: payload && {
            kind: payload.kind,
            mode: payload.mode,
            tools: payload.tools,
            prompt: payload.prompt,
            script: payload.script,
            trigger: payload.trigger,
            workspaceId: payload.workspaceId,
            context: pick(['orchestrator', 'taskGeneration', 'resolveComments', 'resolveDiffCommentsMulti',
                'commitChat', 'pullRequestChat', 'noteChat', 'files', 'blocks']),
        },
    };
}

/**
 * The mode a new chat's first turn runs in, or `undefined` when the task
 * routes to an executor that sends no mode directive.
 */
export function resolveFirstTurnDirectiveMode(
    task: { type?: string; payload?: Record<string, unknown> } | undefined,
): ChatMode | undefined {
    return call<ChatMode>('resolveFirstTurnDirectiveMode', taskView(task));
}

// ============================================================================
// System message
// ============================================================================

type SystemMessageStep =
    | { op: 'append'; block?: string }
    | { op: 'globalPrompt'; prompt?: string }
    | { op: 'toolGuidance'; block?: string }
    | { op: 'repoInstructions'; workingDir?: string; mode?: LegacyChatMode }
    | { op: 'baseRepoInstructions'; workingDir?: string }
    | { op: 'noteFile'; notePath?: string };

function systemMessage(content: string | null): ExecutorSystemMessage | undefined {
    return content == null ? undefined : { mode: 'append', content };
}

/**
 * Fluent builder for executor system messages. Starts with the default agent
 * instructions; `build()` resolves the steps in order (repo instructions are
 * read natively, off the Node thread).
 */
export class SystemMessageBuilder {
    private readonly steps: SystemMessageStep[] = [];

    /** Append a raw block; no-op when empty. */
    append(block: string | undefined): this {
        this.steps.push({ op: 'append', block });
        return this;
    }

    /** Append the admin global system prompt as a labeled block; no-op when blank. */
    appendGlobalSystemPrompt(prompt: string | undefined): this {
        this.steps.push({ op: 'globalPrompt', prompt });
        return this;
    }

    /** Append the aggregated tool-guidance prose; no-op when blank. */
    appendToolGuidance(block: string | undefined): this {
        this.steps.push({ op: 'toolGuidance', block });
        return this;
    }

    /** Load `.github/coc` instructions (shared and mode-specific); no-op without both inputs. */
    withRepoInstructions(workingDir: string | undefined, mode: LegacyChatMode | undefined): this {
        this.steps.push({ op: 'repoInstructions', workingDir, mode });
        return this;
    }

    /** Load the shared `.github/coc/instructions.md` only; no-op without a directory. */
    withBaseRepoInstructions(workingDir: string | undefined): this {
        this.steps.push({ op: 'baseRepoInstructions', workingDir });
        return this;
    }

    /** Permit edits to the attached note file (only after earlier content). */
    appendNoteFile(notePath: string | undefined): this {
        this.steps.push({ op: 'noteFile', notePath });
        return this;
    }

    /** The assembled message, or `undefined` when nothing was produced. */
    async build(): Promise<ExecutorSystemMessage | undefined> {
        return systemMessage(await loadNativeExecutorPrompts().executorPromptsBuildSystemMessage(JSON.stringify(this.steps)));
    }
}

/** Create a builder with the default agent instructions as its first block. */
export function systemMessageBuilder(): SystemMessageBuilder {
    return new SystemMessageBuilder();
}

/** The admin global system prompt in its labeled block, or `undefined` when blank. */
export function buildGlobalSystemPromptBlock(prompt: string | undefined): string | undefined {
    return call<string>('buildGlobalSystemPromptBlock', prompt);
}

export interface ChatTurnSystemMessageInput {
    /** Working directory used to load the shared repo instructions. */
    workingDirectory: string | undefined;
    /** Provider whose source-location link guidance applies to this turn. */
    provider: ChatProvider;
    /** Admin-configured global system prompt. */
    globalSystemPrompt?: string;
    /** Aggregated tool-guidance prose from the turn's tool bundle. */
    toolGuidance: string;
    /** Whether `ask_user` survived into this turn's final tool bundle. */
    askUserAvailable?: boolean;
    /** Whether the decision-card tools survived into this turn's final tool bundle. */
    decisionToolsAvailable?: boolean;
    /** Note being edited by a note chat. */
    notePath?: string;
    /** Time zone of the device the user writes on; an unknown one is left out. */
    timeZone?: string;
}

/**
 * The chat-turn system message in its fixed block order. Mode-invariant: the
 * mode rides the user turn so a mode switch keeps the cached prefix.
 */
export async function buildChatTurnSystemMessage(input: ChatTurnSystemMessageInput): Promise<ExecutorSystemMessage | undefined> {
    return systemMessage(await loadNativeExecutorPrompts().executorPromptsBuildChatTurnSystemMessage(JSON.stringify(input)));
}

/** The Codex `ask_user` discovery block, or `undefined` when it does not apply. */
export function buildCodexAskUserDiscoveryBlock(provider: ChatProvider | undefined, askUserAvailable: boolean | undefined): string | undefined {
    return call<string>('buildCodexAskUserDiscoveryBlock', provider, askUserAvailable);
}

/** The Codex decision-tool discovery block, or `undefined` when it does not apply. */
export function buildCodexDecisionToolsDiscoveryBlock(provider: ChatProvider | undefined, decisionToolsAvailable: boolean | undefined): string | undefined {
    return call<string>('buildCodexDecisionToolsDiscoveryBlock', provider, decisionToolsAvailable);
}

/** The source-location Markdown link rule (Copilot and Claude only). */
export function buildSourceLocationMarkdownLinkSystemMessage(provider: ChatProvider | undefined): ExecutorSystemMessage | undefined {
    return systemMessage(call<string>('buildSourceLocationMarkdownLinkSystemMessage', provider) ?? null);
}

// ============================================================================
// Prompt text
// ============================================================================

/** `See context details in <path>` when a `CONTEXT.md` sits beside the plan file. */
export function findContextFileSuffix(planFilePath?: string): string | undefined {
    return call<string>('findContextFileSuffix', planFilePath);
}

/** The user-facing prompt of a queued task, derived from its payload. */
export function extractPrompt(task: { type: string; displayName?: string; payload: Record<string, unknown> }): string {
    return call<string>('extractPrompt', taskView(task))!;
}

/**
 * The Ralph grilling directive, prepended to the user message (never the
 * system message) on every grilling turn. With the repo's `notes/Plans` folder
 * it also says where the `*.goal.md` file goes, which keeps that file out of
 * the working tree and in the Notes tab. It lives here so the generic
 * `grill-me` skill stays host-agnostic.
 */
export function buildRalphGrillSuffix(autoFolderContext?: AutoFolderContext): string {
    return call<string>('buildRalphGrillSuffix', autoFolderContext)!;
}

export interface SelectedSkillReference {
    name: string;
    skillFilePath: string;
}

/** Selected skill names resolved to their `SKILL.md` files; the first directory wins. */
export function resolveSelectedSkillReferences(
    selectedSkills?: string[],
    skillDirectories?: string[],
    disabledSkills?: string[],
): SelectedSkillReference[] {
    return call<SelectedSkillReference[]>('resolveSelectedSkillReferences', selectedSkills, skillDirectories, disabledSkills)!;
}

/** Prepend the `<selected_skills>` directive pointing at the selected skills' files. */
export function prependSelectedSkillsDirective(
    prompt: string,
    selectedSkills?: string[],
    selectedSkillReferences?: SelectedSkillReference[],
): string {
    return call<string>('prependSelectedSkillsDirective', prompt, selectedSkills, selectedSkillReferences)!;
}

// ============================================================================
// Skill folders
// ============================================================================

/** Conventional subfolders probed under a user-supplied skill container. */
export const SKILL_ROOT_SUBDIRS = ['.github/skills', 'skills'] as const;

/**
 * Candidate skill roots in precedence order, without checking existence: the
 * base first (so a folder that already is a skill root wins collisions), then
 * its conventional subfolders.
 */
export function expandSkillFolderCandidates(baseDir: string): string[] {
    return call<string[]>('expandSkillFolderCandidates', baseDir)!;
}

/** A leading `~` (alone, `~/` or `~\\`) under `homedir`; anything else unchanged. */
export function expandHomePath(folder: string, homedir: string): string {
    return call<string>('expandHomePath', folder, homedir)!;
}

/** `<homedir>/Library/CloudStorage`, where macOS keeps the OneDrive roots. */
export function oneDriveCloudStorageDir(homedir: string): string {
    return call<string>('oneDriveCloudStorageDir', homedir)!;
}

/**
 * The `OneDrive*` folders (or links) in a CloudStorage folder, in
 * `localeCompare` order. Rejects with Node's error (`code` set) when the
 * folder cannot be listed. Runs off the Node thread.
 */
export async function listOneDriveCloudStorageRoots(cloudStorageDir: string): Promise<string[]> {
    const out = JSON.parse(await loadNativeExecutorPrompts().executorSkillOnedriveRoots(cloudStorageDir)) as
        { names: string[] } | { code: string | null; message: string };
    if ('names' in out) return out.names;
    throw Object.assign(new Error(out.message), out.code ? { code: out.code } : {});
}

/**
 * Both conventional skill containers of `~/OneDrive`, `~/OneDrive - Microsoft`
 * and each listed CloudStorage root, deduplicated (case-insensitively on
 * Windows), `.github/skills` before `skills`.
 */
export function oneDriveSkillCandidates(homedir: string, cloudStorageRoots: readonly string[]): string[] {
    return call<string[]>('oneDriveSkillCandidates', homedir, cloudStorageRoots)!;
}

export type EffectiveSkillLayer = 'project' | 'plugin' | 'global';

/** A skill candidate with its precedence layer and human-readable source. */
export interface EffectiveSkillCandidate {
    name: string;
    skillFilePath: string;
    layer: EffectiveSkillLayer;
    source: string;
}

export interface ShadowedSkillCandidate extends EffectiveSkillCandidate {
    shadowedBy: EffectiveSkillCandidate;
}

export interface EffectiveSkillsResolution {
    effective: EffectiveSkillCandidate[];
    shadowed: ShadowedSkillCandidate[];
}

/**
 * Keep the first skill of each name, applying project > plugin > global
 * precedence while preserving the caller's order within each layer.
 */
export function resolveEffectiveSkills(candidates: readonly EffectiveSkillCandidate[]): EffectiveSkillsResolution {
    return call<EffectiveSkillsResolution>('resolveEffectiveSkills', candidates)!;
}

export interface UnifiedSkillsInput {
    /** Where `skills-effective/` is staged. */
    dataDir: string;
    projectDirs: readonly string[];
    pluginDirs: readonly string[];
    /** Global folders, already empty when the Global plugin is off. */
    globalDirs: readonly string[];
    disabledSkills: readonly string[];
}

export interface UnifiedSkills {
    /** The staged folder of enabled winners; `null` when no layer holds a skill. */
    staged: string | null;
    shadowed: ShadowedSkillCandidate[];
}

/**
 * Collect the skills of each layer's folders (a folder with its own
 * `SKILL.md` is one skill), resolve each name, and stage the enabled winners
 * as one folder (links, copies on Windows) keyed by a hash of the winners,
 * with a Claude plugin of the project and Global winners and a marker naming
 * the plugin skills to hide. Rejects when staging fails: falling back to the
 * original folders would expose the skills the staging hides.
 */
export async function resolveUnifiedSkills(input: UnifiedSkillsInput): Promise<UnifiedSkills> {
    return JSON.parse(await loadNativeExecutorPrompts().executorSkillUnified(JSON.stringify(input))) as UnifiedSkills;
}

/**
 * A single directory in the agent's effective skill search order, annotated
 * for diagnostic display; declared-but-missing sources are kept.
 */
export interface EffectiveSkillPathEntry {
    /** Where the path comes from; drives the UI source badge. */
    source: 'repo' | 'repo-group-member' | 'managed-global' | 'auto-detected' | 'configured' | 'repo-extra' | 'bundled';
    /** Whether the path applies globally or only to a specific workspace. */
    scope: 'global' | 'workspace';
    /** Availability of the path; drives the UI status badge. */
    status: 'available' | 'no-skills' | 'missing' | 'skipped';
    /** Absolute host-filesystem path (or the raw configured value when skipped). */
    path: string;
    /** Installed skill count found in the directory (present only when it exists). */
    skillCount?: number;
    /** Optional human-readable note (e.g. why a declared folder was skipped). */
    note?: string;
    /** The configured extra-folder value the path comes from (`configured` / `repo-extra` only). */
    configured?: string;
    /** Member repo workspace id the path was inherited from (`repo-group-member` only). */
    sourceRepoId?: string;
    /** Member repo display name the path was inherited from (`repo-group-member` only). */
    sourceRepoName?: string;
}

export interface EffectiveSkillPathsInput {
    dataDir?: string;
    homedir: string;
    /** Live repo-group members, in group member order. */
    repoGroupMembers?: readonly { workspaceId: string; name?: string; rootPath: string }[];
    workspaceRootPath?: string;
    extraSkillFolders?: readonly unknown[];
    globalExtraFolders?: readonly unknown[];
    /** Defaults to true. */
    autoDetectDefaultFolders?: boolean;
    /** The bundled skills folder; absent when it could not be located. */
    bundledDir?: string;
}

/**
 * The agent's skill search order as diagnostic entries: repo-group members,
 * repo-local, managed Global, configured Global extras, per-repo extras,
 * auto-detected OneDrive (only when present) and bundled. Runs off the Node
 * thread.
 */
export async function describeEffectiveSkillPaths(input: EffectiveSkillPathsInput): Promise<EffectiveSkillPathEntry[]> {
    return JSON.parse(await loadNativeExecutorPrompts().executorSkillEffectivePaths(JSON.stringify(input))) as EffectiveSkillPathEntry[];
}

// ============================================================================
// Chat style
// ============================================================================

/** The process fields the chat-style decision reads. */
export interface ChatStyleProcessView {
    metadata?: { chatStyleContext?: unknown; compaction?: unknown } | null;
    conversationTurns?: readonly {
        turnIndex?: unknown;
        role?: unknown;
        content?: unknown;
        displayOnly?: unknown;
        timeline?: ReadonlyArray<{ type?: string; compaction?: { phase?: string } } | null | undefined> | null;
    }[] | null;
}

/** A string with any lone surrogate replaced, for text only compared with known values or dates. */
function wellFormed(value: unknown): string | null {
    return typeof value === 'string'
        ? value.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\uFFFD')
        : null;
}

/**
 * Whether the `<chat-style>` block goes with this message. A stable native
 * session needs no repeated block; it comes back after compaction, a history
 * rebuild, a style change or prompt drift. `default` never emits one.
 */
export function shouldInjectChatStyle(
    selected: string,
    block: string | undefined,
    process: ChatStyleProcessView | undefined,
    canResumeSession: boolean,
): boolean {
    const context = process?.metadata?.chatStyleContext as Record<string, unknown> | null | undefined;
    const fields = context && typeof context === 'object'
        ? {
            style: 'style' in context ? wellFormed(context.style) : null,
            turnIndex: 'turnIndex' in context && typeof context.turnIndex === 'number' ? context.turnIndex : null,
            throughTurnIndex: 'throughTurnIndex' in context && typeof context.throughTurnIndex === 'number' ? context.throughTurnIndex : null,
            injectedAt: 'injectedAt' in context ? wellFormed(context.injectedAt) : null,
        }
        : null;
    const contextBlock = context && typeof context === 'object' && 'block' in context && typeof context.block === 'string'
        ? context.block
        : null;
    const turns = process?.conversationTurns ?? [];
    const slim = turns.map(turn => ({
        turnIndex: typeof turn.turnIndex === 'number' ? turn.turnIndex : null,
        role: wellFormed(turn.role),
        displayOnly: turn.displayOnly === true,
        timeline: (turn.timeline ?? []).filter(item => item?.type === 'compaction')
            .map(item => ({ type: 'compaction', compaction: { phase: wellFormed(item!.compaction?.phase) } })),
    }));
    // Only each turn's opening can match the block, so only that much crosses.
    const length = block?.length ?? 0;
    const openings = turns.map(turn => typeof turn.content === 'string' ? turn.content.slice(0, length) : '');
    const compaction = process?.metadata?.compaction as { state?: unknown; completedAt?: unknown } | null | undefined;
    const compactionView = compaction && typeof compaction === 'object'
        ? {
            state: wellFormed(compaction.state),
            completedAt: typeof compaction.completedAt === 'string' ? wellFormed(compaction.completedAt)
                : compaction.completedAt ? true : null,
        }
        : null;
    return loadNativeExecutorPrompts().executorChatStyleShouldInject(
        selected,
        block ?? null,
        canResumeSession,
        JSON.stringify(fields),
        contextBlock,
        JSON.stringify(fields === null ? [] : slim),
        openings,
        JSON.stringify(compactionView),
    );
}

// ============================================================================
// Titles
// ============================================================================

/**
 * A short title for a shell script without any AI call: its first non-empty,
 * non-comment line cut to 60 characters, else `Script`.
 */
export function deriveScriptTitle(script: string): string {
    return loadNativeExecutorPrompts().executorTitleDeriveScriptTitle(script);
}

/**
 * The prompt asking a model for a chat title from the first user message (as
 * stored; injected blocks are stripped) and the first reply ('' when the chat
 * stopped before one). Each is quoted up to 400 characters.
 */
export function buildTitlePrompt(firstUserContent: string, firstAssistantContent: string): string {
    return loadNativeExecutorPrompts().executorTitlePrompt(firstUserContent, firstAssistantContent);
}

/** A model's title answer, without surrounding quotes or a final full stop. */
export function cleanGeneratedTitle(text: string): string {
    return loadNativeExecutorPrompts().executorTitleClean(text);
}

// ============================================================================
// Plan save exclusions
// ============================================================================

/** A queued chat payload (first turn), a process's metadata (follow-ups), or both. */
export interface PlanSaveExclusionInput {
    payload?: unknown;
    metadata?: Record<string, unknown> | null;
}

/** A chat bound to a pull request, a commit or a note: no plan save destination. */
export function suppressesAutoFolder(input: PlanSaveExclusionInput): boolean {
    return call<boolean>('suppressesAutoFolder', input.payload, input.metadata) === true;
}

/** A Ralph chat in its grilling phase, which writes its own output. */
export function isRalphGrillingContext(input: PlanSaveExclusionInput): boolean {
    return call<boolean>('isRalphGrillingContext', input.payload, input.metadata) === true;
}

/** Either exclusion: the turn must not get the plan save destination. */
export function suppressesPlanSaveGuidance(input: PlanSaveExclusionInput): boolean {
    return call<boolean>('suppressesPlanSaveGuidance', input.payload, input.metadata) === true;
}

// ============================================================================
// Turn performance
// ============================================================================

/** When a turn was queued, started and first produced output (epoch ms). */
export interface TurnTiming {
    startedAt: number;
    enqueuedAt?: number;
    firstOutputAt?: number;
}

/** What a settling turn knows about itself. */
export interface TurnSettlement {
    turnIndex: number;
    status: TurnPerformanceStatus;
    workspaceId?: string;
    provider?: string;
    model?: string;
    effortTier?: string;
    mode?: string;
    kind?: string;
    tokenUsage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number };
}

/**
 * The 0-based ordinal of the assistant reply now settling: finished
 * assistant turns before it (`streaming` ones are the reply itself).
 */
export function computeAssistantResponseOrdinal(
    turns: readonly { role?: string; streaming?: boolean }[] | undefined,
): number {
    const slim = turns?.map(turn => ({ role: turn.role, streaming: turn.streaming }));
    return call<number>('computeAssistantResponseOrdinal', slim) ?? 0;
}

/** The performance event a finished turn records; missing data is `null`. */
export function deriveTurnPerformanceEvent(
    processId: string,
    timing: TurnTiming,
    context: TurnSettlement,
    endedAt: number,
): TurnPerformanceEvent {
    return call<TurnPerformanceEvent>('deriveTurnPerformanceEvent', processId, timing, context, endedAt)!;
}

