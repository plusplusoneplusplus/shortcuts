/**
 * Forge: queue and process stores, and map-reduce.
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
// AI Service
// ============================================================================

export {
    AIBackendType,
    AIInvocationResult,
    AICommandMode,
    SerializedAICommand,
    SerializedAIMenuConfig,
    AIProcessStatus,
    AIProcessType,
    SessionCategory,
    ProcessCompactionState,
    GoalCheckEvent,
    USER_STOP_INTERRUPTION_REASON,
    GenericProcessMetadata,
    GenericGroupMetadata,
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
    ProcessEventType,
    ProcessEvent,
    mergeConsecutiveContentItems,
} from './ai';
export type { AIInvoker, AIInvokerOptions, AIInvokerResult } from './ai';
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
    ForkProcessOptions,
} from './process-store';
export { getProcessInfo } from './process-store';
export type {
    ProcessHead,
    ConversationResetStart,
    ProcessOwnerProjection,
    RelayFailureEvidence,
    RelayRequestProjection,
} from './process-store';


export { createProcessEventBus, type ProcessEventBus } from './process-event-bus';

export { SqliteProcessStore, SqliteProcessStoreOptions, ToolOutputCompactionResult } from './sqlite-process-store';
export { SqliteQueueStore } from './sqlite-queue-store';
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
} from './pipeline-types';

// ============================================================================
// Queue System
// ============================================================================

export * from './queue';

// ============================================================================
// Git
// ============================================================================

// Git services live in coc-native; this routes their log lines here.
import './git-logger';

// ============================================================================
// Skills
// ============================================================================

export * from './skills';

// ============================================================================
// Path Utilities
// ============================================================================

export { getRepoDataPath } from './paths';

