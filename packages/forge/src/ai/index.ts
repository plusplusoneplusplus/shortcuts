/**
 * Exports AI service components for interacting with the Copilot SDK.
 * SDK integration is delegated to the copilot-sdk-wrapper module.
 */

// Types
export {
    AIBackendType,
    AIInvocationResult,
    DEFAULT_PROMPTS,
    InteractiveToolType,
    // Shared AI execution types (relocated from map-reduce)
    type PromptItem,
    type AIInvoker,
    type AIInvokerOptions,
    type AIInvokerResult,
    type SessionMetadata,
    type ProcessTracker,
    type JobProgress,
} from './types';


// AI Command Types
export {
    AICommand,
    AICommandMode,
    AICommandsConfig,
    DEFAULT_AI_COMMANDS,
    SerializedAICommand,
    SerializedAIMenuConfig,
    serializeCommand,
    serializeCommands
} from './command-types';

// Prompt Builder (Pure)
export {
    PromptContext,
    substitutePromptVariables,
    buildPromptFromContext,
    usesTemplateVariables,
    getAvailableVariables
} from './prompt-builder';

// Program Utilities
export {
    checkProgramExists,
    clearProgramExistsCache,
    parseCopilotOutput
} from './program-utils';

// Process Types
export {
    AIToolType,
    AIProcessStatus,
    AIProcessType,
    SessionCategory,
    BotControlSource,
    BotControlMetadata,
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
    ToolCallStatus,
    ToolCallApprovalOutcome,
    ToolCallPermissionRequest,
    ToolCallPermissionResult,
    ToolCall,
    SerializedToolCall,
    serializeProcess,
    deserializeProcess,
    ProcessEventType,
    ProcessEvent,
    ProcessCounts
} from './process-types';

// CLI Utilities
export {
    PROMPT_LENGTH_THRESHOLD,
    PROBLEMATIC_CHARS_PATTERN,
    COPILOT_BASE_FLAGS,
    escapeShellArg,
    shouldUseFileDelivery,
    writePromptToTempFile,
    buildCliCommand,
    BuildCliCommandResult,
    BuildCliCommandOptions
} from './cli-utils';

// Timeline Utilities
export { mergeConsecutiveContentItems } from './timeline-utils';
export { deferSteeringCuts, type SteeringCutItem } from './steering-cuts';

// Token Usage Stats
export { TokenUsageStatsEntry, TokenUsageStatsResponse, aggregateTokenUsageStats, aggregateChatUsage, sumTokenUsage, type ChatTokenUsage, type ChatUsageAggregate } from './token-usage-stats';

// Turn Performance (TTFT / TPS raw metric events)
export { TurnPerformanceEvent, TurnPerformanceStatus } from './turn-performance-types';
export {
    AggregateTurnPerformanceOptions,
    TURN_PERFORMANCE_GROUP_BY_VALUES,
    TurnPerformanceDistribution,
    TurnPerformanceGroup,
    TurnPerformanceGroupBy,
    TurnPerformanceStatsResponse,
    aggregateTurnPerformance,
    isTurnPerformanceGroupBy,
} from './turn-performance-stats';
export {
    COPILOT_MODEL_PRICING,
    COPILOT_PRICING_SOURCE,
    CopilotModelPricing,
} from './copilot-pricing-data';
export {
    CopilotTokenCostBreakdown,
    estimateCopilotTokenCost,
    getCopilotModelPricing,
    normalizeCopilotModelId,
} from './copilot-token-cost';
export {
    DisplayedUsdCost,
    DisplayedUsdCostInput,
    DisplayedUsdCostSource,
    resolveDisplayedUsdCost,
    withDisplayedUsdCost,
} from './displayed-usd-cost';
export {
    ConversationCostBreakdown,
    ConversationCostEstimate,
    computeConversationCostEstimate,
} from './conversation-cost-estimate';
