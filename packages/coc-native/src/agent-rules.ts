/**
 * The decisions of coc's agent providers that need no process, timer or
 * session, run natively (`rust/core/src/agent_rules`): model rules, the
 * runtime tool inventory, and what the Claude service reads from its CLI and
 * writes to its log. One JSON operation crosses per call.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import type { ModelInfo } from './generated-model-types';
import type { CompactResult, IModelInfo } from './generated-agent-contract';

/** The slice of the addon this capability needs. */
export interface NativeAgentRulesAddon {
    agentRule: typeof Bindings.agentRule;
}

/** Required agent rules capability; a missing or stale addon is a hard error. */
export function loadNativeAgentRules(): NativeAgentRulesAddon {
    const addon = loadNativeAddon() as Partial<NativeAgentRulesAddon> | null;
    if (typeof addon?.agentRule === 'function') return addon as NativeAgentRulesAddon;
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the agent rules capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

function rule<T>(op: string, args: Record<string, unknown>): T {
    const answer = loadNativeAgentRules().agentRule(op, JSON.stringify(args));
    return (answer == null ? undefined : JSON.parse(answer)) as T;
}

// ── Models ──────────────────────────────────────────────────────────────────

/** A model's known context window, used until the provider reports the live one. */
export function getModelContextWindow(modelId: string): number | undefined {
    return rule('model.contextWindow', { model: modelId });
}

/**
 * Claude Code's context window for a model, used until the CLI reports the
 * live one: 1M for a `[1m]` model, else 200K (the provider default included).
 */
export function getClaudeContextWindow(modelId: string | undefined): number {
    return rule('model.claudeContextWindow', { model: modelId });
}

export type EffortTierKey = 'very-low' | 'low' | 'medium' | 'high';

export interface EffortTierDefaultEntry {
    model: string;
    /** `null` leaves the effort to the provider. */
    reasoningEffort: string | null;
}

export type EffortTierDefaultsMap = Record<EffortTierKey, EffortTierDefaultEntry>;

export interface MergedEffortTierEntry extends EffortTierDefaultEntry {
    source: 'config' | 'default';
}

export type MergedEffortTiersMap = Partial<Record<EffortTierKey, MergedEffortTierEntry>>;

export interface StoredEffortTierEntry {
    model: string;
    reasoningEffort?: string | null;
}

export type StoredEffortTiersMap = Partial<Record<EffortTierKey, StoredEffortTierEntry>>;

/**
 * Narrows a value to a tier key. Check a string from a request or a stored
 * task before indexing a tier map with it: `tiers['constructor']` exists.
 */
export function isEffortTierKey(value: unknown): value is EffortTierKey {
    return typeof value === 'string' && rule('model.isEffortTier', { value });
}

/** A provider's default effort tiers, a fresh object each time; `null` for a provider without any. */
export function getDefaultEffortTiers(provider: string): EffortTierDefaultsMap | null {
    return rule('model.effortTiers', { provider });
}

/** Stored tiers, with the provider's defaults for the ones not configured. */
export function mergeEffortTiersWithDefaults(
    provider: string,
    stored: StoredEffortTiersMap | undefined | null,
): MergedEffortTiersMap {
    return rule('model.mergeEffortTiers', { provider, stored });
}

/** The parts of a Claude catalog entry used for matching. */
export interface ClaudeCatalogModelLike {
    id: string;
    name?: string;
    /** The CLI's description (e.g. "Sonnet 4.6 · Best for everyday tasks"). */
    description?: string;
}

/**
 * The Claude catalog entry for a requested model id: exact, then with a dotted
 * version dashed, then by model family. A known family the catalog lacks takes
 * the `default` entry. `undefined` means the id's efforts are unknown.
 */
export function findClaudeCatalogModel<T extends ClaudeCatalogModelLike>(
    models: readonly T[],
    modelId: string | undefined,
): T | undefined {
    const at = rule<number | undefined>('model.findClaudeModel', {
        models: models.map(({ id, name, description }) => ({ id, name, description })),
        id: modelId,
    });
    return at === undefined ? undefined : models[at];
}

export interface ProviderModelResolution {
    /** Model that is safe to send to the provider. Omitted means provider default. */
    model?: string;
    /** True when a requested model was invalid for the provider and was dropped. */
    coerced: boolean;
    /** Original non-empty requested model, when present. */
    requestedModel?: string;
}

/** The model to send to a provider for a requested one, dropping a model it cannot run. */
export function resolveModelForProvider(
    provider: 'copilot' | 'codex' | 'claude' | 'freehand',
    requestedModel: string | undefined | null,
): ProviderModelResolution {
    return rule('model.resolveForProvider', { provider, model: requestedModel });
}

/** Copilot context-window tier selection. */
export type CopilotContextTier = 'default' | 'long_context';

/** The long-context window a Copilot model's tiered billing advertises, if any. */
export function getCopilotLongContextPromptLimit(model: ModelInfo | undefined): number | undefined {
    return rule('model.longContextLimit', { billing: model?.billing });
}

/** The context tier to request for a Copilot model; `undefined` leaves the option out. */
export function getCopilotContextTierForModel(model: ModelInfo | undefined): CopilotContextTier | undefined {
    return getCopilotLongContextPromptLimit(model) === undefined ? undefined : 'long_context';
}

// ── Tool inventory ──────────────────────────────────────────────────────────

export type ToolInventorySource = 'builtin' | 'coc' | 'mcp';

/** One tool as stored and shown. Never an executable tool object. */
export interface ToolInventoryDescriptor {
    name: string;
    source: ToolInventorySource;
    serverName?: string;
    description?: string;
    inputSchema?: Record<string, unknown> | boolean;
}

export interface ToolInventoryCategory {
    source: ToolInventorySource;
    status: 'complete' | 'partial' | 'unavailable';
    reason?: string;
}

export interface RuntimeToolInventory {
    version: 1;
    provider: string;
    capturedAt: string;
    tools: ToolInventoryDescriptor[];
    categories: ToolInventoryCategory[];
    truncated: boolean;
}

/**
 * Whether a schema is plain JSON data, checked without running a getter or
 * `toJSON`. Bounded so that a cycle ends; the native limits are the same.
 */
export function isPlainJson(value: unknown, budget = { nodes: 0 }, depth = 0): boolean {
    if (++budget.nodes > 10_000 || depth > 32) return false;
    if (value === null || typeof value === 'boolean' || typeof value === 'string') return true;
    if (typeof value === 'number') return Number.isFinite(value);
    if (typeof value !== 'object') return false;
    const proto = Object.getPrototypeOf(value);
    if (Array.isArray(value) ? value.length > 10_000 : proto !== Object.prototype && proto !== null) return false;
    return Object.values(Object.getOwnPropertyDescriptors(value)).every(property =>
        !property.enumerable || ('value' in property && isPlainJson(property.value, budget, depth + 1)));
}

/** A schema that is not plain JSON crosses as `null`, which is no schema and drops the tool. */
function plainSchema<T>(schema: T): T | null {
    return schema === undefined || isPlainJson(schema) ? schema : null;
}

/**
 * The inventory of a turn's tools: known fields only, within fixed limits on
 * count and size. A source that lost a tool, or part of one, is marked partial.
 */
export function createRuntimeToolInventory(
    provider: string,
    descriptors: readonly ToolInventoryDescriptor[],
    categories: readonly ToolInventoryCategory[],
): RuntimeToolInventory {
    return rule('inventory.create', {
        provider,
        capturedAt: new Date().toISOString(),
        tools: descriptors.map(({ name, source, serverName, description, inputSchema }) => ({
            name, source, serverName, description, inputSchema: plainSchema(inputSchema),
        })),
        categories,
    });
}

/** The inventory of a provider that could not report its catalog. */
export function unavailableToolInventory(provider: string): RuntimeToolInventory {
    return rule('inventory.unavailable', { provider, capturedAt: new Date().toISOString() });
}

/** Claude's inventory, from the running turn's `system`/`init` frame and the CoC tools offered. */
export function claudeToolInventory(
    frame: Record<string, unknown>,
    cocTools: readonly { name: string; description: string; inputSchema: Record<string, unknown> }[],
): RuntimeToolInventory {
    return rule('inventory.claude', {
        tools: frame.tools,
        mcpServers: frame.mcp_servers,
        cocTools: cocTools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema: plainSchema(inputSchema) })),
        capturedAt: new Date().toISOString(),
    });
}

/** Copilot's inventory, from the session's `tools.getCurrentMetadata` list. */
export function copilotToolInventory(tools: unknown): RuntimeToolInventory {
    return rule('inventory.copilot', { tools, capturedAt: new Date().toISOString() });
}

// ── Claude ──────────────────────────────────────────────────────────────────

/** The Claude models listed when the CLI cannot be asked. */
export function claudeFallbackModels(): IModelInfo[] {
    return rule('claude.fallbackModels', {});
}

/**
 * The models in one line of the CLI's output: `undefined` when the line is not
 * the reply to request `init-1`, `null` when the reply lists none.
 */
export function readClaudeCliModels(line: string): IModelInfo[] | null | undefined {
    return rule('claude.cliModels', { line });
}

/** CoC's MCP servers as Claude Code's `--mcp-config` takes them; ones without a URL or command are left out. */
export function claudeMcpServers<T>(servers: Record<string, unknown>): Record<string, T> {
    return rule('claude.mcpServers', { servers });
}

/** The MCP servers a turn asks for, sorted, for the log. */
export function claudeMcpServerNames(servers: Record<string, unknown> | undefined, hasTools: boolean): string[] {
    return rule('claude.mcpServerNames', { names: Object.keys(servers ?? {}), hasTools });
}

/** What every logged Claude failure says about its turn. */
export interface ClaudeFailureContext {
    requestedModel?: string;
    effectiveModel?: string;
    workingDirectory?: string;
    permissionMode?: string;
    mcpServerNames: string[];
}

/** Log fields for a failed `result` frame, without its text. */
export function claudeResultFailureLog(
    { result: _text, ...result }: Record<string, unknown>,
    context: ClaudeFailureContext & { latestRateLimitInfo?: unknown },
): Record<string, unknown> {
    return rule('claude.resultFailure', { result, context });
}

/** The texts a Claude request carries, which must not reach the log. */
export interface ClaudeRequestTexts {
    prompt?: string;
    systemMessage?: string;
    mcpServers?: Record<string, unknown>;
}

/** Log fields for a thrown error, with the request's texts redacted. */
export function claudeExceptionLog(
    error: unknown,
    context: ClaudeFailureContext,
    request: ClaudeRequestTexts,
): Record<string, unknown> {
    const cause = error instanceof Error ? error.cause : undefined;
    return rule('claude.exception', {
        error: errorFields(error),
        cause: cause === undefined ? undefined : errorFields(cause),
        stack: error instanceof Error ? error.stack : undefined,
        context,
        request,
    });
}

/** An error's plain fields; `JSON.stringify` leaves out the ones an `Error` inherits. */
function errorFields(error: unknown): Record<string, unknown> {
    if (typeof error !== 'object' || error === null) return { message: String(error) };
    const fields: Record<string, unknown> = {};
    for (const key of ['name', 'message', 'code', 'status', 'statusCode', 'type']) {
        const value = (error as Record<string, unknown>)[key];
        if (typeof value === 'string' || typeof value === 'number') fields[key] = value;
    }
    return fields;
}

// ── Starting the Claude CLI ─────────────────────────────────────────────────

/** The CLI flags for a query's options, in the Agent SDK's order; the connection adds the stream-json ones. */
export function claudeCliArgs(options: { canUseTool?: unknown; hooks?: unknown; env?: unknown; wsl?: unknown }): string[] {
    const { hooks: _hooks, env: _env, wsl: _wsl, ...flags } = options;
    return rule('claude.cliArgs', { ...flags, canUseTool: !!options.canUseTool });
}

/** The CLI's environment: `env` plus the Agent SDK's markers for `sdkVersion`. */
export function claudeCliEnv(env: Record<string, string | undefined>, sdkVersion: string): Record<string, string> {
    return rule('claude.cliEnv', { env, sdkVersion });
}

/** The system prompt as the CLI's `initialize` request takes it. */
export function claudeSystemPromptFields(prompt: unknown): Record<string, unknown> {
    return rule('claude.systemPrompt', { prompt });
}

/** The Claude Code CLI's npm packages for a platform, preferred first. */
export function claudeCliPackages(platform: string, arch: string, preferMusl: boolean): string[] {
    return rule('claude.binaryPackages', { platform, arch, preferMusl });
}

/**
 * A time limit in ms: the environment's override `raw` when it is a positive
 * number, else `fallback`; a smaller `requested` budget wins.
 */
export function claudeLimitMs(raw: string | undefined, fallback: number, requested?: number): number {
    return rule('claude.limitMs', { raw, default: fallback, requested });
}

// ── Claude compaction ───────────────────────────────────────────────────────

/** Whether the CLI's commands include the native `/compact`. */
export function claudeCanCompact(commands: unknown): boolean {
    return rule('claude.canCompact', { commands });
}

/** The text of a `user` message; empty when it has none. */
export function claudeUserText({ message }: { message?: unknown }): string {
    return rule('claude.userText', { message });
}

/** The result of a `/compact` run; without a manual `boundary` there was nothing to compact. */
export function claudeCompactResult(run: { boundary?: unknown; summary?: string; usage?: unknown }): CompactResult {
    return rule('claude.compactResult', run);
}

/** The rollout's occupancy and window for a turn's `usage`; without any known window there is no occupancy. */
export function codexTurnUsage<T extends object>(usage: T, context: { currentTokens: number; tokenLimit?: number }): T {
    return rule('codex.turnUsage', { usage, context });
}

/** The result of a Codex compaction, from the rollout's occupancy around it or else the app-server's counts. */
export function codexCompactResult(
    rollout: { before?: number; after?: number } | undefined,
    done: { firstTotal?: number; latestTotal?: number },
): CompactResult {
    return rule('codex.compactResult', { rollout, done });
}

/** An MCP `CallToolResult`. */
export interface CocToolCallResult {
    content: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }>;
    isError: boolean;
}

/** A tool's `ToolResultObject` with its inline images; `undefined` for any other value. */
export function cocToolCallResult(value: object): CocToolCallResult | undefined {
    return rule('tool.result', value as Record<string, unknown>);
}

/**
 * What happens to a command once a dangerous-command rule fired. `answer` is
 * the approval prompt's: `error` when it failed, `undefined` when there was no
 * one to ask. `audit` is the audit trail's word for it.
 */
export function dangerousCommandVerdict<TMatch extends { ruleId: string; description: string; matchedSegment: string }>(
    match: TMatch,
    answer: 'approve-once' | 'approve-session' | 'deny' | 'error' | undefined,
): {
    result: { allowed: boolean; match: TMatch; decision: 'approve-once' | 'approve-session' | 'deny'; denialMessage?: string };
    audit: 'approved-once' | 'approved-session' | 'denied' | 'auto-denied-non-interactive';
} {
    return rule('guard.verdict', { match, answer });
}

/** What CoC needs to know about a WSL distribution before it runs work there. */
export interface WslDistroFacts {
    name: string;
    /** The default user's home folder (Linux path). */
    home: string;
    arch: 'x64' | 'arm64';
    /** The C library is musl (Alpine). */
    musl: boolean;
    /** Linux programs reach this computer's loopback addresses (mirrored networking). */
    sharesLoopback: boolean;
}

/** What a distribution's probe printed. Throws why CoC can't use the distribution. */
export function readWslProbe(name: string, output: string): WslDistroFacts {
    return rule('wsl.readProbe', { name, output });
}

/** Whether `dir` is one of `roots` (UNC paths into WSL) or below it, in the same distribution. */
export function isWslAgentFolder(dir: string, roots: string[]): boolean {
    return rule('wsl.agentFolder', { dir, roots });
}

/** A whole Windows path as `distro` opens it; any other text, and another distribution's file, as it is. */
export function wslTextToLinux(distro: string, value: string): string {
    // Most texts are not paths: spare them the crossing.
    return /^(?:[A-Za-z]:|[\\/]{2})/.test(value) ? rule('wsl.toLinux', { distro, value }) : value;
}

/** The note that tells an agent it runs in `distro`, in `cwd`, and how Windows paths map. */
export function wslAgentNote(place: { distro: string; homeDir: string; cwd: string }): string {
    return rule('wsl.note', place);
}

/** MCP servers as a CLI in WSL can use them, and the names of those it can't reach. */
export function wslMcpServers<T extends object>(input: { servers: Record<string, T>; distro: WslDistroFacts; systemRoot?: string }): {
    servers: Record<string, T>;
    skipped: string[];
} {
    return rule('wsl.mcpServers', input);
}

/** The variables a CLI in WSL gets out of the environment it would get on Windows. Throws when WSL can't reach its API address. */
export function wslLaunchEnv(input: {
    provider: string;
    distro: WslDistroFacts;
    env: NodeJS.ProcessEnv;
    serverEnv: NodeJS.ProcessEnv;
    /** The provider's folder under the Windows home. */
    configDir?: string;
}): Record<string, string> {
    return rule('wsl.launchEnv', { ...input, env: { ...input.env }, serverEnv: { ...input.serverEnv } });
}

/** The `wsl.exe` command that runs `argv`, with only the variables in `env` handed over, by name. */
export function wslRunCommand(input: {
    distro: string;
    argv: string[];
    cwd: string;
    env?: Record<string, string>;
    serverEnv: NodeJS.ProcessEnv;
    runId: string;
}): { command: string; args: string[]; env: Record<string, string> } {
    return rule('wsl.command', { ...input, serverEnv: { ...input.serverEnv } });
}

/** The npm package with a provider's Linux CLI, at the `version` this server's own CLI has. */
export function wslAgentCliPackage(input: { provider: string; arch: string; musl: boolean; version: string }): {
    name: string;
    version: string;
    /** The program's path in the package. */
    binary: string;
} {
    return rule('wsl.cliPackage', input);
}

// ── Copilot sessions ────────────────────────────────────────────────────────

/**
 * The `session.create` / `session.resume` params for a config, in the SDK's
 * field order. Fields the SDK does not send, handlers included, are dropped.
 */
export function copilotSessionParams(input: {
    sessionId: string;
    config: object;
    requestPermission: boolean;
    requestUserInput: boolean;
}): Record<string, unknown> {
    return rule('copilot.sessionParams', input);
}

/** The models of a `models.list` answer; one without capabilities gets empty ones and a 0 context window. */
export function copilotModels<T>(answer: { models?: T[] }): T[] {
    return rule('copilot.models', answer);
}

/** The agent's todos, from the rows of its session database. */
export function copilotTodos(rows: unknown): Array<{ id?: string; title: string; description?: string; status: string }> {
    return rule('copilot.todos', { rows });
}

/** The shells still running in a session's task list, those with a PID. */
export function copilotRunningShells(tasks: unknown): Array<{ id: string; type: 'shell'; pid: number; description?: string }> {
    return rule('copilot.runningShells', { tasks });
}

/** CoC's result of a `history.compact` answer. */
export function copilotCompactResult(answer: unknown): CompactResult {
    return rule('copilot.compactResult', { answer });
}

// ── ACP agents ──────────────────────────────────────────────────────────────

/** A turn's usage after an ACP `usage_update`: its figures over what was known before. */
export function acpTokenUsage<T extends object>(update: { used?: number; size?: number; cost?: number }, previous: T | undefined): T {
    return rule('acp.usage', { update: { used: update.used, size: update.size, cost: update.cost }, previous });
}

/** A turn's usage from Freehand's journal. */
export function freehandTokenUsage<T extends object>(journal: Bindings.FreehandJournalUsage | undefined): T | undefined {
    return rule('acp.freehandUsage', { journal });
}

/** A compaction Freehand ran on its own, as CoC's compaction event. */
export function freehandCompactionEvent<T extends object>(record: Bindings.FreehandJournalCompaction): T {
    return rule('acp.freehandCompaction', { ...record });
}
