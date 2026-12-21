/**
 * Exports AI service components for interacting with the Copilot SDK.
 * SDK integration is delegated to the copilot-sdk-wrapper module.
 */

// Types
export {
    AIBackendType,
    AIInvocationResult,
    DEFAULT_PROMPTS,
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
    DEFAULT_AI_COMMANDS,
    SerializedAICommand,
    SerializedAIMenuConfig
} from './command-types';

// Prompt Builder (Pure)
export {
    PromptContext,
    buildPromptFromContext
} from './prompt-builder';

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

// Timeline Utilities
export { mergeConsecutiveContentItems } from './timeline-utils';

