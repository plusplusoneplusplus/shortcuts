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

// Explicit allow-list of copilot-sdk-wrapper symbols re-exported at the ai/ boundary.
// Only the symbols listed here are part of the ai module's public surface.
// Internal SDK implementation details stay inside copilot-sdk-wrapper/.
export {
    // Model registry
    AIModel,
    VALID_MODELS,
    DEFAULT_MODEL_ID,
    ModelDefinition,
    MODEL_REGISTRY,
    getModelLabel,
    getModelDescription,
    getModelDefinition,
    getAllModels,
    getActiveModels,
    isValidModelId,
    getModelCount,
    getModelsByTier,
    getModelContextWindow,
    // MCP types
    MCPServerConfigBase,
    MCPLocalServerConfig,
    MCPRemoteServerConfig,
    MCPServerConfig,
    MCPControlOptions,
    // Attachment types
    Attachment,
    // Message types
    SendMessageOptions,
    McpOAuthEvent,
    SystemMessageConfig,
    TokenUsage,
    SDKInvocationResult,
    SDKAvailabilityResult,
    // Agent mode type
    AgentMode,
    DeliveryMode,
    // Permission types
    PermissionRequest,
    PermissionRequestResult,
    PermissionHandler,
    // Permission helpers
    approveAllPermissions,
    denyAllPermissions,
    isPermissionApproved,
    // Read-only mode constants
    READ_ONLY_SYSTEM_MESSAGE,
    // Tool event types
    ToolEvent,
    // Copilot SDK Service
    CopilotSDKService,
    resetCopilotSDKService,
    // Background Tasks Info
    BackgroundTasksInfo,
    type IAccountQuotaResult,
    type IAccountQuotaSnapshot,
    // ISDKService interface and provider-agnostic types
    ISDKService,
    IModelInfo,
    IAvailabilityResult,
    IInvocationResult,
    TransformOptions,
    TransformResult,
    RewindResult,
    RewindUnsupportedError,
    isRewindUnsupportedError,
    CompactResult,
    CompactUnsupportedError,
    isCompactUnsupportedError,
    // SDK Service Registry
    SDKServiceRegistry,
    sdkServiceRegistry,
    COPILOT_PROVIDER,
    SDK_PROVIDER_COPILOT,
    CODEX_PROVIDER,
    SDK_PROVIDER_CODEX,
    CLAUDE_PROVIDER,
    SDK_PROVIDER_CLAUDE,
    OPENCODE_PROVIDER,
    FREEHAND_PROVIDER,
    SDK_PROVIDER_OPENCODE,
    SDK_PROVIDER_FREEHAND,
    // Codex SDK Service and auth
    registerCodexSDKService,
    CodexSDKService,
    type CodexAuthCheckResult,
    type CodexAuthChecker,
    // Claude SDK Service
    ClaudeSDKService,
    registerClaudeSDKService,
    mapClaudeRateLimitInfoToQuota,
    type ClaudeRateLimitInfo,
    // OpenCode SDK Service
    OpenCodeSDKService,
    registerOpenCodeSDKService,
    flattenOpenCodeProvidersToModelInfo,
    parseOpenCodeModelRef,
    // ACP agents (generic client + Freehand)
    AcpSDKService,
    registerAcpSDKService,
    registerFreehandSDKService,
    FREEHAND_INSTALL_HINT,
    // Model Metadata Store
    modelMetadataStore,
    resolveReasoningEffort,
    resolveReasoningSelection,
    resolveModelForProvider,
    findClaudeCatalogModel,
    type ClaudeCatalogModelLike,
    ResolvedReasoningSelection,
    ResolveReasoningEffortOptions,
    ProviderModelResolution,
    SupportedProvider,
    ModelInfo,
    // MCP Config Loader
    MCPConfigFile,
    MCPConfigLoadResult,
    VSCodeMCPConfigFile,
    getHomeDirectory,
    getMcpConfigPath,
    getWorkspaceMcpConfigPath,
    loadDefaultMcpConfig,
    loadDefaultMcpConfigAsync,
    loadWorkspaceMcpConfig,
    loadEffectiveMcpConfig,
    mergeMcpConfigs,
    mergeMcpConfigSources,
    clearMcpConfigCache,
    invalidateCachedConfig,
    mcpConfigExists,
    getCachedMcpConfig,
    setHomeDirectoryOverride,
    // Trusted Folder Management
    ensureFolderTrusted,
    isFolderTrusted,
    getCopilotConfigPath,
    setTrustedFolderHomeOverride,
    // Effort-tier defaults
    getDefaultEffortTiers,
    mergeEffortTiersWithDefaults,
    isEffortTierKey,
    type EffortTierDefaultEntry,
    type EffortTierDefaultsMap,
    type DefaultedProvider,
    type EffortTierSource,
    type MergedEffortTierEntry,
    type MergedEffortTiersMap,
    type StoredEffortTierEntry,
    type StoredEffortTiersMap,
    CopilotHttpClient,
    CopilotDirectError,
    COPILOT_HTTP_BINDINGS,
    type CopilotProviderConfig,
    type CopilotHttpConfig,
    type CopilotCredentialConfig,
    type CopilotCredentialSnapshot,
    type CopilotCompletionInput,
    type CopilotCompletionResult,
    type CopilotCompletionDiagnostics,
    type CopilotModelBinding,
    type CopilotWireApi,
    type CopilotDirectErrorCode,
} from '@plusplusoneplusplus/coc-agent-sdk';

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
    PendingAskUserAnswerEntry,
    SerializedAIProcess,
    TrackedProcessFields,
    ConversationTurn,
    SerializedConversationTurn,
    ActiveProviderSession,
    TurnSource,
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

// Default timeouts
export { DEFAULT_AI_TIMEOUT_MS } from './timeouts';

// Token Usage Stats
export { TokenUsageStatsEntry, TokenUsageStatsResponse, aggregateTokenUsageStats } from './token-usage-stats';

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
