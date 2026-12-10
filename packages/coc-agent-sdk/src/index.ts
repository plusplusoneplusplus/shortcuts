export type { RuntimeToolInventory, ToolInventoryDescriptor, ToolInventoryCategory, ToolInventorySource } from './tool-inventory';
export { createRuntimeToolInventory, unavailableToolInventory } from './tool-inventory';

export {
    MCPServerConfigBase,
    MCPLocalServerConfig,
    MCPRemoteServerConfig,
    MCPServerConfig,
    MCPControlOptions,
    Attachment,
    SendMessageOptions,
    McpOAuthEvent,
    SystemMessageConfig,
    TokenUsage,
    SDKInvocationResult,
    SDKAvailabilityResult,
    AIInvocationResult,
    AgentMode,
    DeliveryMode,
    approveAllPermissions,
    denyAllPermissions,
    isPermissionApproved,
    READ_ONLY_SYSTEM_MESSAGE,
    ToolEvent,
    ToolResultInterceptor,
    ModelInfo,
    ModelPolicy,
    ModelBilling,
    ModelBillingTokenPrices,
    ModelBillingTokenPricesLongContext,
} from './types';

export type {
    MidTurnTokenUsage,
    MidTurnTokenUsageCallback,
    MidTurnUsageThrottle,
    MidTurnUsagePoller,
    MidTurnUsagePollerOptions,
} from './mid-turn-usage';
export {
    MID_TURN_TOKEN_USAGE_INTERVAL_MS,
    createMidTurnUsageThrottle,
    createMidTurnUsagePoller,
} from './mid-turn-usage';

export type { CopilotContextTier } from './model-context-tier';
export { getCopilotContextTierForModel, getCopilotLongContextPromptLimit } from './model-context-tier';

export type {
    ReasoningEffort,
    PermissionRequest,
    PermissionRequestResult,
    PermissionHandler,
    Tool,
    ToolHandler,
    ToolInvocation,
    ToolResult,
    ToolResultObject,
    ToolResultType,
    ZodSchema,
    ExtendedSdkRequest,
} from './types';

export type {
    UserInputRequest,
    UserInputResponse,
    UserInputHandler,
} from './types';

export { defineTool, approveAll } from './types';

export {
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
    IModelListClient,
    fetchModelsFromClient,
} from './model-registry';

export {
    CopilotSDKService,
    resetCopilotSDKService,
    tryConvertImageFileToDataUrl,
    tryReadImageAsBase64,
} from './copilot-sdk-service';

export {
    isImageFilePath,
    isSupportedCodexImagePath,
    evaluateClaudeImageFile,
    sniffClaudeImageMediaType,
    sniffUnsupportedImageFormat,
    MAX_CLAUDE_IMAGE_BYTES,
} from './image-converter';

export type {
    ClaudeImageSource,
    ClaudeImageSkip,
    ClaudeImageSkipReason,
    ClaudeImageEvaluation,
} from './image-converter';

export type { BackgroundTasksInfo, IAccountQuotaSnapshot, IAccountQuotaResult } from './copilot-sdk-service';

export type {
    ISDKService,
    IModelInfo,
    IAvailabilityResult,
    IInvocationResult,
    TransformOptions,
    TransformResult,
    PrewarmOptions,
    RewindResult,
    CompactResult,
} from './sdk-service-interface';
export { RewindUnsupportedError, isRewindUnsupportedError } from './sdk-service-interface';
export { CompactUnsupportedError, isCompactUnsupportedError } from './sdk-service-interface';

export {
    SDKServiceRegistry,
    sdkServiceRegistry,
    COPILOT_PROVIDER,
    CODEX_PROVIDER,
    CLAUDE_PROVIDER,
    OPENCODE_PROVIDER,
    FREEHAND_PROVIDER,
    SDK_PROVIDER_COPILOT,
    SDK_PROVIDER_CODEX,
    SDK_PROVIDER_CLAUDE,
    SDK_PROVIDER_OPENCODE,
    SDK_PROVIDER_FREEHAND,
} from './sdk-service-registry';

export {
    resolveModelForProvider,
} from './provider-model-resolver';

export type {
    ProviderModelResolution,
    SupportedProvider,
} from './provider-model-resolver';

export {
    CodexSDKService,
    registerCodexSDKService,
    mapCodexRateLimitsToQuota,
} from './codex-sdk-service';

export type {
    CodexAuthCheckResult,
    CodexAuthChecker,
} from './codex-sdk-service';

export {
    ClaudeSDKService,
    registerClaudeSDKService,
    mapClaudeRateLimitInfoToQuota,
    mapClaudeAccountInfoToQuota,
} from './claude-sdk-service';

export type {
    ClaudeRateLimitInfo,
    ClaudeAccountInfo,
} from './claude-sdk-service';

export {
    OpenCodeSDKService,
    registerOpenCodeSDKService,
    flattenOpenCodeProvidersToModelInfo,
    parseOpenCodeModelRef,
} from './opencode-sdk-service';

export {
    AcpSDKService,
    registerAcpSDKService,
    ACP_PROTOCOL_VERSION,
} from './acp/acp-sdk-service';

export {
    registerFreehandSDKService,
    createFreehandSpec,
    parseFreehandModels,
    FREEHAND_INSTALL_HINT,
    FREEHAND_PATH_ENV,
} from './acp/freehand-provider';

export {
    createFreehandUsageReader,
    parseFreehandJournalUsage,
    freehandHome,
} from './acp/freehand-usage';

export type {
    AcpAgentSpec,
    AcpLaunchOptions,
    AcpUsageReader,
    AcpServiceOptions,
} from './acp/acp-sdk-service';

export {
    SessionManager,
    IAbortableSession,
} from './session-manager';

export {
    WarmClientRegistry,
    makeWarmKey,
} from './warm-client-registry';

export type {
    WarmClientHandle,
    WarmClientFactory,
    WarmAcquireResult,
    WarmClientRegistryOptions,
    WarmStatus,
    WarmStateChangeListener,
} from './warm-client-registry';

export {
    runWithWarmClient,
} from './warm-client-runner';

export type {
    WarmRunOutcome,
    WarmRunParams,
} from './warm-client-runner';

export {
    resolveWarmClientTtlMs,
    DEFAULT_WARM_CLIENT_TTL_MS,
    WARM_CLIENT_TTL_ENV,
    resolveWarmPrewarmDebounceMs,
    DEFAULT_WARM_PREWARM_DEBOUNCE_MS,
    WARM_PREWARM_DEBOUNCE_ENV,
} from './warm-client-config';

export {
    DEFAULT_AI_TIMEOUT_MS,
    DEFAULT_AI_IDLE_TIMEOUT_MS,
} from './timeout-defaults';

export {
    modelMetadataStore,
} from './model-metadata-store';

export {
    resolveReasoningEffort,
    resolveReasoningSelection,
    ResolvedReasoningSelection,
    ResolveReasoningEffortOptions,
} from './model-reasoning';

export {
    findClaudeCatalogModel,
    ClaudeCatalogModelLike,
} from './claude-model-catalog';

export {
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
} from './mcp-config-loader';

export {
    ensureFolderTrusted,
    isFolderTrusted,
    getCopilotConfigPath,
    setTrustedFolderHomeOverride,
    stripJsoncComments,
} from './trusted-folder';

export {
    ToolCall,
    ToolCallStatus,
    ToolCallPermissionRequest,
    ToolCallPermissionResult,
    SerializedToolCall,
} from './tool-call';

export { initSDKLogger, resetSDKLogger, getSDKLogger } from './logger';

export {
    getDefaultEffortTiers,
    mergeEffortTiersWithDefaults,
    isEffortTierKey,
} from './effort-tier-defaults';

export type {
    EffortTierKey as EffortTierDefaultKey,
    EffortTierDefaultEntry,
    EffortTierDefaultsMap,
    DefaultedProvider,
    EffortTierSource,
    MergedEffortTierEntry,
    MergedEffortTiersMap,
    StoredEffortTierEntry,
    StoredEffortTiersMap,
} from './effort-tier-defaults';

export {
    CocToolRuntime,
    resolveInputSchema,
    normalizeToolResult,
    errorResult,
    runToolScript,
    toModelPayload,
    RUN_TOOL_SCRIPT_TOOL_NAME,
    MAX_SCRIPT_DEPTH,
    MAX_CALLS_PER_SCRIPT,
    MAX_IN_FLIGHT_PER_SCRIPT,
} from './llm-tools';

export type {
    RuntimeToolDescriptor,
    RuntimeToolResult,
    RuntimeToolResultContent,
    CocToolRuntimeContext,
    CocToolCallOptions,
    ToolScriptRunOptions,
    ToolScriptRunResult,
    ToolScriptCallRecord,
} from './llm-tools';

export {
    CocToolBridgeServer,
    cocToolBridgeServer,
    COC_LLM_TOOLS_MCP_SERVER_NAME,
    COC_LLM_TOOLS_ENDPOINT_ENV,
    COC_LLM_TOOLS_TOKEN_ENV,
    COC_LLM_TOOLS_BRIDGE_PATH_ENV,
    buildCocLlmToolsMcpConfig,
    resolveCocLlmToolsBridgePath,
    setCocLlmToolsBridgePath,
    createBridgeHandlers,
    createHttpTransport,
    runBridge,
} from './llm-tools';

export type {
    CocToolBridgeRegistration,
    CocLlmToolsMcpServerConfig,
    BridgeTransport,
    BridgeHandlerOptions,
} from './llm-tools';

// The SDK carries its own copy of the workspace-execution helpers, so it also
// carries its own default-distro cache. Warm it alongside the host's during
// startup, otherwise the synchronous readers here answer "no distro" for the
// whole process lifetime.
export { warmWslDistroCache as warmSdkWslDistroCache } from './platform/workspace-execution';

export {
    screenDangerousCommand,
    isScreenedShellTool,
    extractShellCommand,
    extractPermissionRequestShellCommand,
    buildDangerousCommandDenialMessage,
} from './dangerous-command-guard';
export type {
    DangerousCommandDecision,
    DangerousCommandMatch,
    DangerousCommandApprovalRequest,
    DangerousCommandApprovalHandler,
    DangerousCommandGuardOptions,
    DangerousCommandAuditDecision,
    DangerousCommandAuditRecord,
    DangerousCommandAuditSink,
    DangerousCommandGuardResult,
    DangerousCommandMatcher,
} from './dangerous-command-guard';

export * from './copilot-http';
