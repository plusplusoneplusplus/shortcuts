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
    TokenUsageStatsEntry,
    TokenUsageStatsResponse,
    aggregateTokenUsageStats,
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

// ============================================================================
// Process Store
// ============================================================================

export {
    HookStepEvent,
    ProcessOutputEvent,
    WorkspaceInfo,
    ProcessFilter,
    ProcessChangeCallback,
    ProcessStore,
    PAGE_TURNS,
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
export { HistoryAwareProcessMap } from './process-history';


export { createProcessEventBus, type ProcessEventBus } from './process-event-bus';
export {
    projectRelayRequest,
    type ProcessOwnerProjection,
    type RelayFailureEvidence,
    type RelayRequestProjection,
} from './relay-request-projection';

export { SqliteProcessStore, SqliteProcessStoreOptions } from './sqlite-process-store';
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
export { initializeDatabase, SCHEMA_VERSION, MIN_SUPPORTED_SCHEMA_VERSION, UnsupportedSchemaVersionError, getSchemaVersion } from './sqlite-schema';

// ============================================================================
// Map-Reduce Framework
// ============================================================================

export {
    // Core types
    WorkItem,
    MapContext,
    MapResult,
    ReduceContext,
    ReduceResult,
    ReduceStats,
    ReduceMode,
    MapReduceOptions,
    Splitter,
    Mapper,
    Reducer,
    MapReduceJob,
    ProgressCallback,
    JobProgress,
    MapReduceResult,
    ExecutionStats,
    PromptTemplate,
    PromptRenderOptions,
    AIInvoker,
    AIInvokerOptions,
    AIInvokerResult,
    ProcessTracker,
    ExecutorOptions,
    SessionMetadata,
    ItemCompleteCallback,
    DEFAULT_MAP_REDUCE_OPTIONS,
    // Executor
    MapReduceExecutor,
    createExecutor,
    // ConcurrencyLimiter is now exported from ./runtime (via export * from './runtime')
    // Extracted collaborators
    ProgressReporter,
    ProcessTrackerAdapter,
    // Prompt template
    renderTemplate,
    createTemplate,
    extractVariables,
    validateTemplate,
    composeTemplates,
    TemplateHelpers,
    ResponseParsers,
    MissingVariableError,
    TemplateRenderError,
    // Reducers
    BaseReducer,
    IdentityReducer,
    FlattenReducer,
    AggregatingReducer,
    DeterministicReducer,
    createDeterministicReducer,
    StringDeduplicationReducer,
    NumericAggregationReducer,
    AIReducer,
    createAIReducer,
    createTextSynthesisReducer,
    HybridReducer,
    createHybridReducer,
    createSimpleHybridReducer,
    // Splitters
    FileSplitter,
    createFileSplitter,
    createExtensionFilteredSplitter,
    BatchedFileSplitter,
    createBatchedFileSplitter,
    ChunkSplitter,
    createChunkSplitter,
    createLineChunkSplitter,
    createParagraphChunkSplitter,
    // Jobs
    createTemplateJob,
    createSimpleTemplateJob,
    createJsonTemplateJob,
    createListProcessingJob,
    createPromptMapJob,
    createPromptMapInput,
    // Temp file utilities
    writeTempFile,
    readTempFile,
    cleanupTempFile,
    cleanupAllTempFiles,
    ensureTempDir,
    generateTempFileName,
    isTempFilePath,
    getTempDirPath,
} from './map-reduce';
export type {
    Deduplicatable,
    DeterministicReducerOptions,
    DeterministicReduceOutput,
    AIReducerOptions,
    TextSynthesisOutput,
    TextSynthesisOptions,
    HybridReducerOptions,
    SimplePolishedOutput,
    FileItem,
    FileInput,
    FileWorkItemData,
    FileSplitterOptions,
    BatchedFileWorkItemData,
    ChunkInput,
    ChunkWorkItemData,
    ChunkSplitterOptions,

    TemplateItem,
    TemplateJobInput,
    TemplateWorkItemData,
    TemplateItemResult,
    TemplateJobOptions,
    PromptItem,
    PromptMapInput,
    PromptWorkItemData,
    PromptMapResult,
    PromptMapOutput,
    PromptMapSummary,
    PromptMapJobOptions,
    OutputFormat,
    TempFileResult,
} from './map-reduce';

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
    PipelineProcessMetadata,
} from './pipeline-types';

// ============================================================================
// Template Engine (from utils/pipeline-template)
// ============================================================================

export {
    substituteTemplate,
    validateItemForTemplate,
    buildFullPrompt,
    buildPromptFromTemplate,
    escapeTemplateValue,
    previewTemplate,
    TemplateError,
} from './utils/pipeline-template';
export type { SubstituteTemplateOptions } from './utils/pipeline-template';

// ============================================================================
// Filter Executor (from utils/filter-executor)
// ============================================================================

export {
    executeFilter,
    executeRuleFilter,
    executeAIFilter,
    executeHybridFilter,
} from './utils/filter-executor';
export type { FilterExecuteOptions, FilterProgress } from './utils/filter-executor';

// ============================================================================
// Input Generator (from utils/input-generator)
// ============================================================================

export {
    generateInputItems,
    buildGeneratePrompt,
    parseGenerateResponse,
    toGeneratedItems,
    getSelectedItems,
    createEmptyItem,
    validateGenerateConfig,
    InputGenerationError,
} from './utils/input-generator';
export type { GenerateInputResult, GeneratedItem, GenerateState } from './utils/input-generator';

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
    // Domain types
    CommentStatus,
    CommentType,
    CommentSelection,
    CommentAnchor,
    MermaidContext,
    MarkdownComment,
    isUserComment,
    CommentsSettings,
    CommentsConfig,
    DEFAULT_COMMENTS_SETTINGS,
    DEFAULT_COMMENTS_CONFIG,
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
    // Rendering - comment state
    filterCommentsByStatus,
    sortCommentsByLine,
    sortCommentsByColumnDescending,
    groupCommentsByLine,
    groupCommentsByAllCoveredLines,
    getCommentsForLine,
    blockHasComments,
    countCommentsByStatus,
    findCommentById,
    updateCommentStatus,
    updateCommentText,
    deleteComment,
    resolveAllComments,
    getSelectionCoverageForLine,
    // Rendering - selection utilities
    SelectionPositionWithText,
    calculateColumnIndices,
    getHighlightColumnsForLine,
    createPlainToHtmlMapping,
    applyCommentHighlightToRange,
    // Rendering - markdown renderer
    MarkdownLineResult,
    escapeHtml,
    applySourceModeHighlighting,
    applySourceModeInlineHighlighting,
    applyInlineMarkdown,
    applyMarkdownHighlighting,
    resolveImagePath,
    generateAnchorId,
    // Rendering - heading parser
    HeadingInfo,
    parseHeadings,
    findSectionEndLine,
    buildSectionMap,
    getHeadingLevel,
    getHeadingAnchorId,
    generateHeadingAnchorId,
    // Rendering - cursor management
    CursorPosition,
    MockNode,
    NODE_TYPES,
    TextNodeReference,
    calculateColumnOffset,
    findLineElement,
    getLineNumber,
    findTextNodeAtColumn,
    getCursorPositionFromSelection,
    adjustCursorAfterInsertion,
    adjustCursorAfterDeletion,
    validateCursorPosition,
    compareCursorPositions,
    isCursorInRange,
    restoreCursorAfterContentChange,
    // Rendering - content extraction
    ContentExtractionResult,
    ExtractionContext,
    DEFAULT_SKIP_CLASSES,
    normalizeExtractedLine,
    createExtractionContext,
    shouldSkipElement,
    isBlockElement,
    isLineContentElement,
    isLineRowElement,
    isBlockContentElement,
    isBrElement,
    processTextNode,
    addNewLine,
    extractBlockText,
    extractTableText,
    hasMeaningfulContentAfterBr,
    processNode,
    extractPlainTextContent,
    applyInsertion,
    applyDeletion,
    getTotalCharacterCount,
    positionToOffset,
    offsetToPosition,
    // Parsing - markdown structural parser
    CodeBlock,
    MarkdownHighlightResult,
    MarkdownLineType,
    ParsedTable,
    parseCodeBlocks,
    hasMermaidBlocks,
    parseMermaidBlocks,
    detectHeadingLevel,
    isBlockquote,
    isUnorderedListItem,
    isOrderedListItem,
    isHorizontalRule,
    isTaskListItem,
    isCodeFenceStart,
    isCodeFenceEnd,
    detectLineType,
    detectEmphasis,
    extractLinks,
    extractInlineCode,
    extractImages,
    isExternalImageUrl,
    isDataUrl,
    parseTableRow,
    parseTableAlignments,
    isTableSeparator,
    isTableRow,
    parseTable,
    parseTables,
    getLanguageDisplayName,
    // Parsing - block renderers
    TableRenderOptions,
    CodeBlockRenderOptions,
    renderTable,
    renderCodeBlock,
    renderMermaidContainer,
    // Anchor types
    BaseAnchorData,
    AnchorRelocationStrategy,
    AnchorRelocationResult,
    // Anchor functions
    extractTextFromSelection,
    createAnchorData,
    relocateAnchorPosition,
    needsRelocationCheck,
    batchRelocateAnchors,
    // Diff comment types
    DiffCommentSelection,
    DiffCommentContext,
    DiffCommentReply,
    DiffComment,
} from './editor';

// ============================================================================
// Review (Unified Diff Review)
// ============================================================================

export * from './review';

// ============================================================================
// Memory
// ============================================================================

export * from './memory';

// ============================================================================
// Skills
// ============================================================================

export * from './skills';

// ============================================================================
// ADO (Azure DevOps)
// ============================================================================

export * from './ado';
export { createAdoPullRequestsAdapter } from './ado/create-ado-adapter';

// ============================================================================
// Templates
// ============================================================================

export * from './templates';

// ============================================================================
// Provider Abstractions (pull requests + work items)
// ============================================================================

export {
    ProviderType,
    type Identity as ProviderIdentity,
    type Comment as ProviderComment,
    type CommentThread as ProviderCommentThread,
    type PullRequestStatus as ProviderPullRequestStatus,
    type ReviewVote,
    type Reviewer,
    type PullRequestCommit,
    type PullRequest as ProviderPullRequest,
    type PullRequestCommit as ProviderPullRequestCommit,
    type ReviewedPullRequest,
    type CheckStatus as ProviderCheckStatus,
    type CheckSource as ProviderCheckSource,
    type PullRequestCheck as ProviderPullRequestCheck,
    type PullRequestAutoMerge as ProviderPullRequestAutoMerge,
    type AutoMergeState as ProviderAutoMergeState,
    type AutoMergeBlockedReason as ProviderAutoMergeBlockedReason,
    type WorkItem as ProviderWorkItem,
    type SearchCriteria as ProviderSearchCriteria,
    type CreatePullRequestInput,
    type UpdatePullRequestInput,
    type CreateWorkItemInput,
    type UpdateWorkItemInput,
} from './providers';

export type {
    IProviderConfig,
    AdoProviderConfig,
    GitHubProviderConfig,
    IPullRequestsService,
    IWorkItemsService,
} from './providers';

// ============================================================================
// GitHub
// ============================================================================

export * from './github';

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
