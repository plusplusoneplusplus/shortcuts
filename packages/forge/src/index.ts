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
export type { AIInvoker, AIInvokerOptions, AIInvokerResult, ProcessTracker, SessionMetadata, JobProgress, PromptItem } from './ai';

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
// Templates
// ============================================================================

export * from './templates';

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
