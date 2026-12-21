/**
 * Forge: queue and process stores, Git, diff, tasks, map-reduce and connectors.
 * Agent SDK, workflow and memory APIs are imported from their own packages.
 */

// ============================================================================
// Pino Logger (structured logging)
// ============================================================================

export {
    PinoLoggerOptions,
    LogStoreName,
    createRootPinoLogger,
    createLogStore,
    createPinoAdapter,
    createPinoNullLogger,
} from './pino-logger';

// ============================================================================
// AI Service Logger (structured Pino logging for AI domain)
// ============================================================================

export {
    initAIServiceLogger,
    getAIServiceLogger,
    createSessionLogger,
} from './ai-logger';

// ============================================================================
// Runtime (Async Policies + Concurrency Limiter)
// ============================================================================

export * from './runtime';

// ============================================================================
// Utils
// ============================================================================

export * from './utils';

// ============================================================================
// AI Service
// ============================================================================

export {
    AIBackendType,
    AIInvocationResult,
    DEFAULT_PROMPTS,
    InteractiveToolType,
    AICommand,
    AICommandMode,
    AICommandsConfig,
    DEFAULT_AI_COMMANDS,
    SerializedAICommand,
    SerializedAIMenuConfig,
    serializeCommand,
    serializeCommands,
    PromptContext,
    substitutePromptVariables,
    buildPromptFromContext,
    usesTemplateVariables,
    getAvailableVariables,
    checkProgramExists,
    clearProgramExistsCache,
    parseCopilotOutput,
    AIToolType,
    AIProcessStatus,
    AIProcessType,
    SessionCategory,
    ProcessCompactionState,
    GoalCheckEvent,
    USER_STOP_INTERRUPTION_REASON,
    GenericProcessMetadata,
    GenericGroupMetadata,
    TypedProcessOptions,
    ProcessGroupOptions,
    CompleteGroupOptions,
    CodeReviewProcessMetadata,
    DiscoveryProcessMetadata,
    CodeReviewGroupMetadata,
    AIProcess,
    PendingMessage,
    PendingFileAttachmentMeta,
    PendingAskUserQuestion,
    PendingAskUserAnswer,
    ProcessDecision,
    PendingAskUserAnswerEntry,
    SerializedAIProcess,
    TrackedProcessFields,
    ConversationTurn,
    SerializedConversationTurn,
    ActiveProviderSession,
    TurnSource,
    PrAutoFixSource,
    ChatRelaySource,
    TimelineItem,
    SerializedTimelineItem,
    ToolCall,
    ToolCallStatus,
    ToolCallApprovalOutcome,
    ToolCallPermissionRequest,
    ToolCallPermissionResult,
    SerializedToolCall,
    serializeProcess,
    deserializeProcess,
    ProcessEventType,
    ProcessEvent,
    ProcessCounts,
    PROMPT_LENGTH_THRESHOLD,
    PROBLEMATIC_CHARS_PATTERN,
    COPILOT_BASE_FLAGS,
    escapeShellArg,
    shouldUseFileDelivery,
    writePromptToTempFile,
    buildCliCommand,
    BuildCliCommandResult,
    BuildCliCommandOptions,
    mergeConsecutiveContentItems,
    deferSteeringCuts,
    SteeringCutItem,
    TokenUsageStatsEntry,
    TokenUsageStatsResponse,
    aggregateTokenUsageStats,
    aggregateChatUsage,
    sumTokenUsage,
    ChatTokenUsage,
    ChatUsageAggregate,
    TurnPerformanceEvent,
    TurnPerformanceStatus,
    AggregateTurnPerformanceOptions,
    TURN_PERFORMANCE_GROUP_BY_VALUES,
    TurnPerformanceDistribution,
    TurnPerformanceGroup,
    TurnPerformanceGroupBy,
    TurnPerformanceStatsResponse,
    aggregateTurnPerformance,
    isTurnPerformanceGroupBy,
    COPILOT_MODEL_PRICING,
    COPILOT_PRICING_SOURCE,
    CopilotModelPricing,
    CopilotTokenCostBreakdown,
    ConversationCostBreakdown,
    ConversationCostEstimate,
    DisplayedUsdCost,
    DisplayedUsdCostInput,
    DisplayedUsdCostSource,
    estimateCopilotTokenCost,
    computeConversationCostEstimate,
    getCopilotModelPricing,
    normalizeCopilotModelId,
    resolveDisplayedUsdCost,
    withDisplayedUsdCost,
} from './ai';
export type { AIInvoker, AIInvokerOptions, AIInvokerResult, ProcessTracker, SessionMetadata, JobProgress, PromptItem } from './ai';
export { DEFAULT_AI_TIMEOUT_MS, DEFAULT_AI_IDLE_TIMEOUT_MS } from './ai/timeout-defaults';
export type {
    SupportedProvider, BackgroundTasksInfo,
    Tool, ToolHandler, ToolInvocation, ToolResultObject, ToolResultType, ToolBinaryResult, ToolTelemetry, JsonValue, ZodSchema,
} from './ai/agent-contract';

// ============================================================================
// Process Store
// ============================================================================

export {
    HookStepEvent,
    ProcessOutputEvent,
    LiveStreamingTurn,
    WorkspaceInfo,
    ProcessFilter,
    ProcessChangeCallback,
    ProcessStore,
    ConversationTurnsPage,
    ProcessHistoryOptions,
    StorageStats,
    ConversationSearchResult,
    SearchFilter,
    PromptAutocompleteHistoryItem,
    PromptAutocompleteContext,
    ProcessIndexEntry,
    StoredProcessEntry,
    ForkProcessOptions,
} from './process-store';
export { getProcessInfo } from './process-store';
export type { ProcessHead, ConversationResetStart } from './process-store';
export { HistoryAwareProcessMap } from './process-history';


export { createProcessEventBus, type ProcessEventBus } from './process-event-bus';
export {
    projectRelayRequest,
    type ProcessOwnerProjection,
    type RelayFailureEvidence,
    type RelayRequestProjection,
} from './relay-request-projection';

export { SqliteProcessStore, SqliteProcessStoreOptions, ToolOutputCompactionResult } from './sqlite-process-store';
export { processResultText } from './tool-output-dedupe';
export { SqliteQueueStore, SqliteQueueStoreOptions } from './sqlite-queue-store';
export {
    SqliteTaskGroupStore,
    TaskGroupRecord,
    TaskGroupSummaryRecord,
    TaskGroupChildLink,
    TaskGroupStatus,
    ListTaskGroupsOptions,
    TASK_GROUP_STATUSES,
    CHAT_FOLDER_GROUP_TYPE,
    isTaskGroupStatus,
} from './task-group-store';
export { initializeDatabase, checkpointWal, type WalCheckpointResult, SCHEMA_VERSION, MIN_SUPPORTED_SCHEMA_VERSION, UnsupportedSchemaVersionError, getSchemaVersion } from './sqlite-schema';

// ============================================================================
// Pipeline Phase/Event Types (from pipeline-types)
// ============================================================================

export type {
    PipelinePhase,
    PipelinePhaseStatus,
    PipelinePhaseEvent,
    PipelineProgressEvent,
    ItemProcessEventData,
    PipelinePhaseInfo,
} from './pipeline-types';

// ============================================================================
// Template Engine and Skill Resolver
// ============================================================================

export {
    TEMPLATE_VARIABLE_REGEX,
    SPECIAL_VARIABLES,
    TemplateVariableError,
    substituteVariables,
    extractVariables,
    validateVariables,
} from './utils/template-engine';

export {
    resolveSkill,
    resolveSkillSync,
    resolveSkillWithDetails,
    resolveSkillWithDetailsSync,
    getSkillsDirectory,
    getSkillDirectory,
    getSkillPromptPath,
    skillExists,
    listSkills,
    validateSkill,
    SkillResolverError,
    SKILL_PROMPT_FILENAME,
} from './skills/skill-resolver';
export type { SkillResolutionResult, SkillMetadata } from './skills/skill-resolver';

// ============================================================================
// Queue System
// ============================================================================

export * from './queue';

// ============================================================================
// Tasks
// ============================================================================

export * from './tasks';

// ============================================================================
// Discovery
// ============================================================================

export * from './discovery';

// ============================================================================
// Git
// ============================================================================

export * from './git';

// ============================================================================
// Diff (Unified Diff Provider)
// ============================================================================

export * from './diff';

// ============================================================================
// Editor Abstractions
// ============================================================================

export {
    // Message protocol (PromptFileInfo is exported from ./discovery)
    SkillInfo as EditorSkillInfo,
    SerializedPredefinedComment,
    WebviewSettings,
    PendingSelection,
    AIInstructionType,
    AskAIContext,
    RecentPrompt,
    RecentItem,
    AIModelOption,
    FollowPromptDialogOptions,
    LineChange,
    WebviewToBackendMessage,
    BackendToWebviewMessage,
    EditorMessage,
    // Transport
    MessageListener,
    EditorTransport,
    // Host
    EditorHost,
    // State Store
    StateStore,
    FileStateStore,
} from './editor';

// ============================================================================
// Review (Unified Diff Review)
// ============================================================================


// ============================================================================
// Memory
// ============================================================================

export * from './memory';

// ============================================================================
// Skills
// ============================================================================

export * from './skills';

// ============================================================================
// Path Utilities
// ============================================================================

export { getRepoDataPath } from './paths';

// ============================================================================
// Workspace Identity (machine-scoped physical workspace IDs)
// ============================================================================

export {
    computeWorkspaceId,
    normalizeWorkspaceRootPath,
    normalizeWorkspaceHostname,
    isV2WorkspaceId,
    isLegacyPhysicalWorkspaceId,
    isPhysicalWorkspaceId,
    WORKSPACE_ID_V2_PREFIX,
    PHYSICAL_WORKSPACE_ID_PREFIX,
} from './workspace-id';
