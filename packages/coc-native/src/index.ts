/**
 * Native (Rust/N-API) capabilities for the CoC server.
 *
 * The addon is required, not optional: {@link loadNativeAddon} and every
 * capability accessor throw {@link NativeAddonLoadError} when a binary is
 * missing, will not load, or lacks the capability, so a packaging mistake
 * surfaces at startup instead of as a silently slower server.
 *
 * There is no opt-out. The `*Status` accessors never throw and report every one
 * of these states, which is what startup diagnostics and `/api/health` can
 * surface.
 *
 * Loading is capability-agnostic — a new capability adds a module beside
 * `repo-files` and nothing else.
 */

export {
    loadNativeAddon,
    loadNativeSdksAddon,
    nativeAddonStatus,
    nativeSdksAddonStatus,
    NativeAddonLoadError,
    nativeBinaryCandidates,
    nativeBinaryName,
    nativeTriple,
    sdksBinaryCandidates,
    sdksBinaryName,
} from './loader';
export type { NativeAddon, NativeAddonStatus } from './types';
export * from './generated-base';
export type * from './generated-agent-contract';
export { loadNativeBase } from './base';
export type { NativeBaseAddon } from './base';
export * from './shared-git';
export * from './shared-editor';
export * from './shared-models';
export * from './forge-utils';
export * from './remote-connectors';
export * from './forge-git';
export * from './branch-service';
export * from './forge-git-repo';
export * from './forge-git-services';
export * from './forge-review';
export * from './forge-skills';
export * from './plugins';
export * from './forge-queue';
export * from './forge-tasks';
export * from './shared-chat';
export * from './shared-runtime';
export * from './shared-helpers';
export * from './shared-config';
export * from './shared-reference';
export * from './pull-requests';

// Auth (Microsoft, Claude, GitHub), Teams and WhatsApp: from the SDK repos.
export * from './sdks';
export { AcpTurn, definedEnv, loadNativeAcp, nativeAcpStatus, probeAcpAgent } from './acp';
export { loadNativeFreehandJournal, openFreehandJournal, parseFreehandJournalCompactionText, parseFreehandJournalText } from './acp-freehand';
export type { FreehandJournal, FreehandJournalCompaction, FreehandJournalUsage, NativeFreehandJournalAddon } from './acp-freehand';
export type {
    AcpAgentLaunch,
    AcpAttachment,
    AcpPermissionVerdict,
    AcpToolBridge,
    AcpTurnOptions,
    AcpTurnOutput,
    NativeAcpAddon,
} from './acp';
export { AdoRequestError, loadNativeAdo, NativeAdoRestClient } from './ado';
export type {
    AdoRawResponse,
    AdoRequestErrorKind,
    AdoRestResponse,
    NativeAdoAddon,
    NativeAdoRateLimit,
    NativeAdoRestClientOptions,
} from './ado';
export { loadNativeCodexItems, readCodexToolItem, serializeToolResultWithImages } from './codex-items';
export type { CodexToolCall, CodexToolItemView, CodexToolPhase, NativeCodexItemsAddon } from './codex-items';
export { codexCatalogModels, codexNormalizeModel, codexRateLimitsQuota, codexTurnInput, createCodexExecTurn, loadNativeCodexService, planCodexThread } from './codex-service';
export type { CodexExecOutput, CodexThreadInput, CodexThreadPlan, CodexTurnInput, NativeCodexExecTurn, NativeCodexServiceAddon } from './codex-service';
export { CodexAppServerClient, compactCodexThread, loadNativeCodexClient, nativeCodexClientStatus, readCodexRateLimits } from './codex-client';
export type {
    CodexAppServerEvent,
    CodexAppServerInput,
    CodexAppServerSpawnSpec,
    CodexAppServerThread,
    CodexAppServerThreadOptions,
    CodexCompaction,
    NativeCodexClientAddon,
} from './codex-client';
export {
    codexRolloutSize,
    loadNativeCodexRollout,
    locateCodexRollout,
    readCodexRolloutContextUsage,
    readCodexRolloutModel,
    readCodexRolloutTailTokens,
    scanCodexRolloutCompactions,
} from './codex-rollout';
export type {
    CodexRolloutCompaction,
    CodexRolloutCompactionScan,
    CodexRolloutContextUsage,
    NativeCodexRolloutAddon,
} from './codex-rollout';
export {
    createAutopilotProgress,
    createTurnTimers,
    isAgentConnectionDisposed,
    isAgentStreamDestroyed,
    loadNativeAgentTurn,
} from './agent-turn';
export type { NativeAgentTurnAddon, NativeAutopilotProgress, NativeTurnTimers, TurnTimerKind } from './agent-turn';
export { createWarmScopes, loadNativeWarmScopes } from './warm-scopes';
export type { NativeWarmScopes, NativeWarmScopesAddon, WarmStatusChange } from './warm-scopes';
export { copilotCompactContextUsage, createCopilotModelFallback, loadNativeCopilotRequest, normalizeCopilotAccountQuota } from './copilot-request';
export { loadNativeCopilotTrust } from './copilot-trust';
export type { CopilotFolderTrust, NativeCopilotTrustAddon } from './copilot-trust';
export {
    evaluateClaudeImageFile,
    isImageFilePath,
    isSupportedCodexImagePath,
    loadNativeImageFile,
    MAX_CLAUDE_IMAGE_BYTES,
    MAX_IMAGE_FILE_SIZE,
    sniffClaudeImageMediaType,
    sniffUnsupportedImageFormat,
    tryConvertImageFileToDataUrl,
    tryReadImageAsBase64,
} from './image-file';
export type {
    ClaudeImageEvaluation,
    ClaudeImageSkip,
    ClaudeImageSkipReason,
    ClaudeImageSource,
    NativeImageFileAddon,
} from './image-file';
export { createMcpConfigCache, loadNativeMcpConfig, mergeMcpServerMaps } from './mcp-config';
export type { McpConfigFileLoad, McpSkippedServer, NativeMcpConfigAddon, NativeMcpConfigCache } from './mcp-config';
export type {
    CopilotMcpServerFacts,
    CopilotRequestFacts,
    CopilotSandboxPolicy,
    CopilotSessionPlan,
    NativeCopilotModelFallback,
    NativeCopilotRequestAddon,
} from './copilot-request';
export {
    ClaudeCliClosedError,
    ClaudeCliConnection,
    ClaudeCliRequestError,
    loadNativeClaudeCli,
} from './claude-cli';
export type {
    ClaudeCliEvent,
    ClaudeCliLaunch,
    ClaudeCliMessage,
    ClaudeCliRequestHandler,
    NativeClaudeCliAddon,
} from './claude-cli';
export { loadNativeCocToolBridge, NativeCocToolBridgeServer } from './coc-tool-bridge';
export type {
    CocToolBridgeHost,
    CocToolBridgeRequest,
    NativeCocToolBridgeAddon,
    NativeCocToolBridgeRegistration,
} from './coc-tool-bridge';
export {
    CopilotCliClosedError,
    CopilotCliConnection,
    CopilotCliRpcError,
    loadNativeCopilotCli,
} from './copilot-cli';
export type { CopilotCliEvent, CopilotCliLaunch, NativeCopilotCliAddon } from './copilot-cli';
export { claudeStopsAfterTool, loadNativeClaudeOptions, normalizeClaudeToolName, planClaudeSession } from './claude-options';
export type { ClaudeSessionInput, ClaudeSessionPlan, NativeClaudeOptionsAddon } from './claude-options';
export { createClaudeTurn, loadNativeClaudeTurn } from './claude-turn';
export type { ClaudeTurnOutput, NativeClaudeTurn, NativeClaudeTurnAddon } from './claude-turn';
export {
    ClaudeForkStore,
    claudeAccountInfoQuota,
    claudeContextSnapshot,
    claudeOAuthUsageQuota,
    claudeRateLimitQuota,
    loadNativeClaudeSession,
} from './claude-session';
export type {
    ClaudeContextSnapshot,
    ClaudeForkStoreOptions,
    ClaudePendingFork,
    ClaudeQuotaSnapshot,
    ClaudeResumeOptions,
    ClaudeRewindPlan,
    NativeClaudeSessionAddon,
} from './claude-session';
export { captureProcessTree, loadNativeProcessTree, terminateProcessTree } from './process-tree';
export type { NativeProcessTreeAddon, ProcessTreeRow, ProcessTreeSnapshot, ProcessTreeTermination, TerminateProcessTreeOptions } from './process-tree';
export { createCopilotTurn, loadNativeCopilotTurn } from './copilot-turn';
export type { CopilotTurnOutput, NativeCopilotTurn, NativeCopilotTurnAddon } from './copilot-turn';
export { NativeCopilotHttpClient, copilotHttpDefaultBindings, loadNativeCopilotHttp, nativeCopilotHttpStatus } from './copilot-http';
export type {
    CopilotHttpCredential,
    CopilotHttpFailure,
    CopilotHttpNativeBinding,
    CopilotHttpNativeCompletion,
    CopilotHttpOutcome,
    CopilotHttpPrepared,
    NativeCopilotHttpAddon,
    NativeCopilotHttpOptions,
} from './copilot-http';
export { GitHubGraphqlResponseError, GitHubRequestError, loadNativeGitHub, NativeGitHubRestClient } from './github';
export type {
    GitHubRequestErrorKind,
    GitHubRestResponse,
    NativeGitHubAddon,
    NativeGitHubRestClientOptions,
    NativeGitHubRestRateLimit,
    NativeGitHubRestRequest,
} from './github';
export { loadNativeTranscripts, NativeTranscriptStore, readCopilotSessionState } from './transcripts';
export type {
    NativeTranscriptFormat, NativeTranscriptMetadata, NativeTranscriptsAddon, NativeTranscriptStoreStats,
} from './transcripts';
export { loadWebView2Binary, webview2BinaryCandidates, WEBVIEW2_BINARY_NAME } from './webview2';
export { loadWkWebViewBinary, wkWebViewBinaryCandidates, wkWebViewBinaryName } from './wkwebview';

export { loadNativeRepoFiles, nativeRepoFilesStatus } from './repo-files';
export { loadNativePty, nativePtyStatus, spawnPty } from './pty';
export type {
    NativePtyAddon,
    NativePtyDisposable,
    NativePtyEvent,
    NativePtyExitEvent,
    NativePtyHandle,
    NativePtyProcess,
    NativePtySpawnOptions,
} from './pty';
export {
    loadNativeTerminalSessions, TerminalSessionManager, TerminalPersistence, TerminalSessionRunningError,
    toSessionInfo, restartSeparator, MAX_LIVE_SESSIONS, MAX_CLOSED_SESSIONS, SCROLLBACK_MAX_BYTES,
    PERSIST_DEBOUNCE_MS, SERVER_SHUTDOWN_EXIT_CODE, TERMINALS_DIR_NAME,
} from './terminal-sessions';
export type {
    IPty, LoadedTerminalSession, NativeTerminalSessionsAddon, PersistedTerminalMeta, TerminalSession,
    TerminalSessionInfo, TerminalSessionManagerOptions,
} from './terminal-sessions';
export { loadNativeDevTunnel, nativeDevTunnelStatus } from './devtunnel';
export type {
    NativeDevTunnelAddon,
    NativeDevTunnelCliResult,
    NativeDevTunnelConfigParse,
    NativeDevTunnelConfigureResult,
    NativeDevTunnelHostEvent,
    NativeDevTunnelPublicUrlParts,
} from './devtunnel';
export { loadNativeWatch, nativeWatchStatus } from './watch';
export { setNativeCallObserver } from './observe';
export type { NativeCallObserver } from './observe';
export type {
    NativeWatchAddon,
    NativeWatchBatch,
    NativeWatchHandle,
    NativeWatchSubscriptionOptions,
} from './watch';
export type {
    NativeContentMatch,
    NativeContentSearchOptions,
    NativeContentSearchResult,
    NativeFileMatch,
    NativeRankedFileMatch,
    NativeRepoBlob,
    NativeRepoFiles,
    NativeRepoFilesAddon,
    NativeRepoReplaceFile,
    NativeRepoReplaceOptions,
    NativeRepoReplaceResult,
    NativeRepoTreeEntry,
    NativeRepoTreeListing,
} from './repo-files';


export { cocServerBinaryCandidates, cocServerBinaryName, findCocServerBinary } from './coc-server';

export {
    loadSymbolsLspBinary,
    resetSymbolsLspCache,
    symbolsLspBinaryCandidates,
    symbolsLspBinaryName,
    symbolsLspStatus,
    SymbolsLspBinaryError,
} from './symbols-lsp';

export { ImageDownloadError, WhatsAppBot, WhatsAppMediaError } from './whatsapp-bot';
export { teamsGraphCheck, teamsIc3Claims } from './teams-credentials';
export type { TeamsGraphCheck, TeamsIc3Claims } from './teams-credentials';
export {
    ic3DirectTargetValid, ic3FailureMapping, ic3OneOnOneVerified, ic3RequestWrites, ic3SourceChatValid, ic3SourceReaction, ic3ThreadRootValid,
} from './teams-ic3-policy';
export type { Ic3FailureMapping, Ic3SourceReaction, Ic3VerifiedChat } from './teams-ic3-policy';
export { TeamsNotificationScheduler } from './teams-notification-scheduler';
export type { TeamsReadHints, TeamsWake } from './teams-notification-scheduler';
export type {
    BotOptions, BotStatus, ImageDownloadErrorCode, InboundImage, InboundWAMessage, WhatsAppMediaErrorCode,
    WhatsAppOutboundMedia,
} from './whatsapp-bot';

export {
    chunkWhatsAppText,
    hasRasterImageSignature,
    imageDownloadErrorMessage,
    isRasterImageMimeType,
    validateWhatsAppMedia,
    whatsAppMediaErrorMessage,
    formatMessagingHelp,
    formatMessagingHelpCommands,
    formatWhatsAppOutbound,
    formatWhatsAppQuestion,
    isMessagingControlCommand,
    loadNativeConnector,
    messagingCommandSpecs,
    messagingModeSpecs,
    nativeConnectorStatus,
    parseMessagingCommand,
    stripWhatsAppGlobalPrefix,
} from './connector';
export type {
    MessagingChatMode,
    MessagingCommand,
    MessagingCommandSpec,
    MessagingControlCommand,
    MessagingHelpCommandSpec,
    MessagingHelpFormat,
    MessagingModeSpec,
    MessagingPlatform,
    NativeConnectorAddon,
    WhatsAppOutbound,
    WhatsAppQuestion,
} from './connector';

export {
    TEAMS_ANSWER_MAX_BYTES,
    TEAMS_CHANNEL_PREFIX,
    escapeTeamsHtml,
    escapeTeamsMarkdown,
    formatTeamsAnswerChunks,
    formatTeamsOutbound,
    formatTeamsQuestion,
    formatTeamsQuestionChunks,
    formatWhatsAppAnswer,
    formatWhatsAppResultChunks,
    parseQuestionReply,
    questionHint,
    questionOptionLines,
    relayFailureMessage,
    teamsCodeSpan,
    withoutMarkdownBlockquotes,
} from './messaging';
export type {
    RelayFailure,
    RelayQuestionReply,
    RelayQuestionShape,
    TeamsOutboundSource,
    TeamsQuestion,
} from './messaging';

export {
    changedFeedTopics,
    chatRestartRecovery,
    continuePage,
    createChangeScopes,
    loadNativeApiCore,
    moveProjectToFront,
    moveProjectToPlace,
    nativeApiCoreStatus,
    nativeSandboxCapacityRules,
    nextPendingToDrain,
    pageOffset,
    pageSize,
    pageWindow,
    routeFollowUp,
    updateMaskVerdict,
    watchStep,
} from './api-core';
export type {
    ChangeScope, ChangeScopes, ChatRecovery, FollowUpFacts, FollowUpRoute, NativeApiCoreAddon, PageWindow, PrepareSlotCounts, PrepareSlotStep, SandboxAdmission, WatchStep,
} from './api-core';

export { loadNativeSandboxCache, nativeSandboxCacheStatus, sandboxCloneBytes, sandboxCloneSlug, sandboxListClones, sandboxRepoKey } from './sandbox-cache';
export type { NativeSandboxCacheAddon } from './sandbox-cache';
export { loadNativeSandboxQuota, nativeSandboxQuotaStatus, sandboxRepoLimits } from './sandbox-quota';
export type { NativeSandboxQuotaAddon, NativeSandboxRepoLimit } from './sandbox-quota';
export { sandboxBaseRefCandidates, sandboxParseRequestId, sandboxPlanRequest, sandboxSameRepoUrl } from './sandbox-plan';
export type { NativeSandboxPlanAddon, SandboxPlanResult, SandboxPlannedRepo, SandboxRequestIdResult } from './sandbox-plan';
export { sandboxBuildWorktreeBranch, sandboxMatchesCopyPattern, sandboxSlugifyBranchComponent } from './sandbox-names';
export type { NativeSandboxNamesAddon } from './sandbox-names';
export { sandboxParseRepoUrl } from './sandbox-repo-url';
export {
    loadNativeSandboxManager, nativeSandboxManagerStatus, parseSandboxRepoLimits, resolveSandboxLocation, sandboxAdmissionError, sandboxCacheToDrop,
    sandboxCachedRepos, sandboxCheckoutBytes, sandboxClaimSpareFile, sandboxClonePath, sandboxCommonDirIsClone, sandboxCopyCandidates,
    sandboxCopyErrorMessage, sandboxDiskFreeBytes, sandboxDiskShortfall, sandboxFitsDisk, sandboxGitAuthEnv, sandboxHostLimits, sandboxIdle,
    sandboxIsInside, sandboxMaxCopied, sandboxParkedExpired, sandboxPrepareRoot, sandboxPrewarmPlan, sandboxReadSpare, sandboxRealPath,
    sandboxRecordTitle, sandboxRepoKeyOf, sandboxReusableWarmSetup, sandboxSetupOutcome, sandboxSpareCandidates, sandboxSpareRoot,
    sandboxStatusSummary, sandboxTrashEntries, sandboxWantsAuthHeader, sandboxWarmStatePath, sandboxWorktrees, sandboxWriteSpare,
} from './sandbox-manager';
export type {
    NativeSandboxManagerAddon, SandboxCachedRepo, SandboxPrewarmPlan, SandboxSetupInfo, SandboxSpare, SandboxSpareCandidate, SandboxStatusInput,
    SandboxStatusSummary, SandboxUpkeepRecord,
} from './sandbox-manager';
export type { NativeSandboxRepoUrlAddon, ParsedRepoUrl, SandboxRepoUrlParseResult } from './sandbox-repo-url';
export {
    loadNativeSandboxLifecycle, nativeSandboxLifecycleStatus, sandboxBaseRefError, sandboxLifecycleRoute, sandboxParseWorktrees, sandboxReleaseAction, sandboxWorktreeHasUncommittedChanges, sandboxWorktreeHoldsWork,
} from './sandbox-lifecycle';
export type { NativeSandboxLifecycleAddon, SandboxLifecycleOperation, SandboxLifecycleRoute, SandboxParkMode, SandboxReleaseAction } from './sandbox-lifecycle';

export {
    describeCron,
    loadNativeCron,
    localTimeZone,
    nativeCronStatus,
    nextCronTime,
    validateCronExpression,
} from './cron';
export type { NativeCronAddon } from './cron';

export {
    cancelCron,
    completeCronTick,
    cronTickAction,
    expireCron,
    loadNativeSchedules,
    NativeCronStore,
    NativeRepoScheduleOverrideStore,
    NativeScheduleRunStore,
    NativeWakeupStore,
    parseRepoScheduleOnBlock,
    pauseCron,
    repoScheduleFromFile,
    repoScheduleId,
    repoScheduleOnBlockError,
    resumeCron,
    toRepoScheduleOnBlock,
    wakeupDelayMs,
    wakeupTimes,
} from './schedules';
export type {
    NativeCronRecord,
    NativeCronTickAction,
    NativeCronTickState,
    NativeRepoEventTrigger,
    NativeRepoScheduleEntry,
    NativeRepoScheduleFile,
    NativeRepoScheduleOverride,
    NativeRepoScheduleOverrides,
    NativeScheduleRunGroup,
    NativeScheduleRunRecord,
    NativeSchedulesAddon,
    NativeWakeupRecord,
} from './schedules';
export {
    countScheduleRuns,
    deleteAllScheduleRuns,
    deleteRepoScheduleYamls,
    deleteScheduleYaml,
    diffRepoItems,
    importSnapshotScheduleRuns,
    loadNativeScheduleStore,
    MAX_REPO_EVENT_SNAPSHOT_ITEMS,
    REPO_EVENT_SNAPSHOT_RETENTION_MS,
    saveRepoScheduleYamls,
    saveScheduleYaml,
    snapshotScheduleRuns,
    writeRepoScheduleYaml,
    writeSnapshotScheduleYamls,
} from './schedule-store';
export type {
    NativeScheduleStoreAddon,
    RepoItem,
    RepoItemDiffInput,
    RepoItemDiffResult,
    RepoItemSnapshot,
} from './schedule-store';

export {
    loadNativeDangerousCommandGuard,
    nativeDangerousCommandGuardStatus,
    tryMatchDangerousCommand,
} from './dangerous-command';
export type {
    NativeDangerousCommandGuardAddon,
    NativeDangerousCommandVerdict,
} from './dangerous-command';

export { loadNativeGit, nativeGitStatus } from './git';
export type {
    NativeGitAddon,
    NativeGitBranchEntry,
    NativeGitBranchListOptions,
    NativeGitBranchPage,
    NativeGitBranchStatus,
    NativeGitCommitFile,
    NativeGitCommitFiles,
    NativeGitExecOptions,
    NativeGitLogCommit,
    NativeGitLogOptions,
    NativeGitLogPage,
    NativeGitNoIndexDiffInput,
    NativeGitPatchFile,
    NativeGitPatchContent,
    NativeGitPatchSummary,
    NativeGitPatchStore,
    NativeGitRemotePatchSource,
    NativeGitRangeBaseRef,
    NativeGitRangeDefaultBranch,
    NativeGitRepositoryStatus,
    NativeGitStatusEntry,
    NativeGitUpstreamConfig,
} from './git';

export {
    loadNativeMcpOAuth,
    nativeMcpOAuthStatus,
    McpOauthManager,
    DEFAULT_MCP_OAUTH_TTL_MS,
    createCopilotMcpOAuthStore,
    createClaudeMcpOAuthStore,
    createCodexMcpOAuthStore,
    readMcpServerAuthInfo,
    readMcpServerAccessToken,
    clearMcpServerAuth,
    getMcpOauthCacheDir,
    runMcpOauthMaintenancePass,
    startMcpOauthMaintenanceTimer,
    aadTokenEndpoint,
    composeRefreshScope,
    sanitizeRequestScope,
    mcpServerStoreKey,
    readOsSecret,
    decodeKeychainValue,
    CLAUDE_KEYCHAIN_SERVICE,
    CODEX_KEYRING_SERVICE,
} from './mcp-oauth';
export type {
    McpServerAuthStatus,
    McpOAuthProvider,
    PendingMcpOAuthStatus,
    McpServerAuthInfo,
    MaintenancePassResult,
    McpServerRef,
    McpOAuthTokenStore,
    PendingMcpOAuth,
    RegisterMcpOAuthInput,
    McpOauthManagerOptions,
    MaintenancePassOptions,
    MaintenanceTimerOptions,
    MaintenanceTimerHandle,
    CopilotMcpOAuthStoreOptions,
    ClaudeMcpOAuthStoreOptions,
    CodexMcpOAuthStoreOptions,
    OsSecretReader,
    NativeClaudeMcpOAuthStore,
    NativeClaudeMcpOAuthStoreOptions,
    NativeCodexMcpOAuthStore,
    NativeCodexMcpOAuthStoreOptions,
    NativeMcpOAuthAddon,
    NativeMcpOAuthAuthInfo,
    NativeMcpOAuthCachedAuth,
    NativeMcpServerHeader,
} from './mcp-oauth';

export {
    EFFECTIVE_SKILLS_MARKER,
    findEffectiveSkillsFolder,
    loadNativeSkills,
    nativeSkillsStatus,
    parseSkillMd,
    readSkillDirectory,
    skillFileReadError,
    readSkillFolder,
    withoutShadowedPluginSkills,
} from './skills';
export type { EffectiveSkillsFolder, NativeParsedSkillMd, NativeSkillEntry, NativeSkillsAddon } from './skills';

export { loadNativeNotesIndex, nativeNotesIndexStatus } from './notes-index';
export type {
    NativeNotesIndex,
    NativeNotesIndexAddon,
    NativeNotesIndexBuildOptions,
    NativeNotesMatch,
    NativeNotesSearchResponse,
    NativeNotesSearchResult,
} from './notes-index';

export {
    isNativeNotesPathError,
    loadNativeNotesFs,
    nativeNotesFsStatus,
    NotesFsError,
    toNotesFsError,
} from './notes-fs';

export {
    canonicalizeExistingNotesDirectory,
    createNotesRootOps,
    DEFAULT_ROOT_ID,
    discoverTaskDerivedNotesRoots,
    encodeRootPath,
    isRootResolveError,
    loadNativeNotesRoots,
    MAX_ADDITIONAL_NOTES_ROOTS,
    NotesRootError,
    resolveAllTaskRoots,
    resolveExistingTaskRoots,
    resolveNotesRoot,
    resolveTaskRoot,
    TASK_DERIVED_ROOT_ID_PREFIX,
    taskRootPathComparisonKey,
    validateNotesRootPath,
} from './notes-roots';
export type {
    ExistingTaskRoot,
    ExistingTaskRootSource,
    NativeNotesRootsAddon,
    NotesRootEntry,
    NotesRootErrorKind,
    NotesRootOps,
    NotesRootPreferences,
    NotesRootResolveError,
    NotesRootWorkspaceSource,
    ResolvedNotesRoot,
    TaskDerivedNotesRoot,
    TaskRootInfo,
    TaskRootOptions,
} from './notes-roots';

export { loadNativeNotesGit, nativeNotesGitStatus, NotesGitError, notesGitRepo } from './notes-git';
export type {
    NativeNotesGitAddon,
    NativeNotesGitCommitResult,
    NativeNotesGitDiffFile,
    NativeNotesGitFileVersion,
    NativeNotesGitLogEntry,
    NativeNotesGitRepo,
    NativeNotesGitStatus,
    NativeNotesGitSyncResult,
} from './notes-git';

export {
    applySyncMergePlan,
    buildSyncConflictBlob,
    isNotesTreeNonEmpty,
    isUnrelatedHistoriesError,
    loadNativeNotesSync,
    nativeNotesSyncStatus,
    planSyncMirror,
    planSyncUnionMerge,
    readSyncReconcileMarker,
    readSyncResolutionMarker,
    resolveSyncConflictSimple,
    resolveSyncConflictWithAI,
    runSyncGit,
    scanSyncTree,
    shouldReconcileSync,
    summarizeSyncMergePlan,
    SYNC_LOCAL_CONFLICT_LABEL,
    SYNC_RECONCILE_MARKER_NAME,
    SYNC_RECONCILE_MARKER_VERSION,
    SYNC_REMOTE_CONFLICT_LABEL,
    SYNC_RESOLUTION_MARKER_NAME,
    syncReconcileCommitMessage,
    syncReconcileMarkerPath,
    syncReconcileReport,
    syncResolutionCommitMessage,
    syncResolutionMarkerPath,
    syncResolutionStrategyLabel,
    writeSyncReconcileMarker,
    writeSyncResolutionMarker,
} from './notes-sync';
export type {
    ApplySyncMergePlanOptions,
    NativeNotesSyncAddon,
    NativeSyncAiResult,
    NativeSyncConflictResolver,
    NativeSyncFlaggedBinary,
    NativeSyncGitAnswer,
    NativeSyncGitOp,
    NativeSyncMergeEntry,
    NativeSyncMergeOutcome,
    NativeSyncMergePlan,
    NativeSyncMirrorOp,
    NativeSyncMirrorPlanInput,
    NativeSyncNameFolding,
    NativeSyncReconcileMarker,
    NativeSyncReconcileReport,
    NativeSyncReconcileSummary,
    NativeSyncResolutionReport,
    NativeSyncResolutionStrategy,
    NativeSyncResolvedFile,
    NativeSyncTreeEntry,
    NativeSyncTreeFile,
} from './notes-sync';

export {
    applyGlobalPreferencesPatch,
    applyRepoPreferencesPatch,
    AUTO_PULL_MAX_INTERVAL_MINUTES,
    loadNativePreferences,
    normalizeGlobalPreferencesForRead,
    PREFERENCES_FILE_NAME,
    RALPH_DEFAULT_MAX_ITERATIONS,
    RALPH_MAX_ITERATIONS_LIMIT,
    readGlobalPreferences,
    readPreferences,
    readRepoPreferences,
    resolveDefaultModel,
    validateGlobalPreferences,
    validatePerRepoPreferences,
    writePreferences,
    writeRepoPreferences,
} from './preferences';
export type {
    DefaultModelMode,
    DefaultModelsByMode,
    GlobalPreferences,
    LastModelsByMode,
    LastSkillsByMode,
    NativePreferencesAddon,
    PerRepoPreferences,
    PreferencesFile,
    PreferencesPatchResult,
    PreferencesToolPolicy,
    ScriptTemplateEntry,
    SkillMode,
    SkillTemplateEntry,
} from './preferences';

export { buildDiffResolvePrompt, buildDocumentResolvePrompt, loadNativeCommentResolution } from './comment-resolution';
export type { NativeCommentResolutionAddon, ResolveCommentItem } from './comment-resolution';
export {
    buildCommentResolutionTask,
    diffCommentResolveItem,
    enqueueCommentResolution,
    formatPageCommentsMessage,
    isValidPageCommentProcessId,
    loadNativeComments,
    MAX_PAGE_COMMENT_LENGTH,
    mutateComments,
    noteCommentResolveItem,
    PAGE_COMMENTS_DIR,
    PageCommentStore,
    parsePageCommentUpdate,
    taskCommentResolveItem,
} from './comments';
export type {
    CommentErrorResult,
    CommentMutation,
    CommentMutationResult,
    CommentRecord,
    CommentResolutionQueues,
    CommentResolutionRun,
    NativeCommentsAddon,
    PreparedPageCommentSend,
} from './comments';

export { loadNativeSqlite, NativeDatabase, nativeSqliteStatus, NativeStatement } from './sqlite';
export type {
    NativeDatabaseOptions,
    NativePragmaOptions,
    NativeRunResult,
    NativeSqliteAddon,
    NativeSqliteParameters,
    NativeSqliteRow,
    NativeSqliteValue,
} from './sqlite';
export {
    collectImageBlobSnapshots,
    collectQueueSnapshots,
    deleteStorageDirectories,
    deleteStorageFile,
    deleteStorageFiles,
    deleteStorageFilesIfPresent,
    EXPORT_SCHEMA_VERSION,
    isStorageDirectory,
    listStorageBlobFiles,
    listStoragePreservedFiles,
    listStorageRepoDirs,
    listStorageRepoFiles,
    loadNativeStorageSnapshot,
    readStorageRepoRootPath,
    restoreImageBlobSnapshots,
    restoreQueueSnapshots,
    validateExportPayload,
} from './storage-snapshot';
export type {
    ExportPayloadValidation,
    NativeStorageSnapshotAddon,
    StorageRepoDir,
    StorageRestoreMode,
    StorageSnapshotCollection,
    StorageSnapshotRestore,
} from './storage-snapshot';
export {
    initializeProcessDatabase,
    loadNativeProcessStore,
    NativeProcessStore,
    NativeSchemaTooOldError,
    processResultText,
    processSchemaInfo,
} from './process-store';
export type {
    NativeAutocompleteOptions,
    NativeCompactionBatch,
    NativeDomainHistoryPage,
    NativeDomainObject,
    NativeForkOptions,
    NativeProcessFilter,
    NativeProcessHistoryPage,
    NativeProcessRecord,
    NativeProcessSchemaInfo,
    NativePromptAutocompleteContext,
    NativePromptAutocompleteItem,
    NativePromptAutocompleteQuery,
    NativePromptAutocompleteRows,
    NativePromptCompletion,
    NativeProcessStoreAddon,
    NativeResetStart,
    NativeRelayProjection,
    NativeStorageCounts,
} from './process-store';
export { loadNativeQueueState, NativeTaskQueueState, nativeQueueStateStatus } from './queue-state';
export type {
    NativeQueueDelayScope,
    NativeQueueHistoryAdd,
    NativeQueueHistoryItem,
    NativeQueueHistoryStatus,
    NativeQueueItemKind,
    NativeQueueOrderAdmission,
    NativeQueueOrderItem,
    NativeQueueOrderSlot,
    NativeQueueOrderSweep,
    NativeQueueSchedulerEntry,
    NativeQueueStateAddon,
    NativeQueueStateReservation,
    NativeQueueStateSnapshot,
    NativeQueueStats,
    NativeRepoGate,
    NativeRepoGateUpdate,
} from './queue-state';
export { loadNativePeerChannel, openNativePeerChannel } from './peer-channel';
export type { NativeDeadPeerEvent, NativePeer, NativePeerChannelAddon, NativePeerEvent, NativePeerInbound, NativePeerLink } from './peer-channel';
export { loadNativeQueueStore, NativeQueueStore } from './queue-store';
export type { NativeQueueControlState, NativeQueueItemObject, NativeQueueRepoStateObject, NativeQueueStoreAddon } from './queue-store';
export { CHAT_FOLDER_GROUP_TYPE, loadNativeTaskGroupStore, SqliteTaskGroupStore } from './task-group-store';
export {
    branchMergedTarget,
    fetchCiFailureLogs,
    loadNativeTriggerFetch,
    pickPrSettledWake,
    prRepoName,
    prServicePlan,
    prStatusSnapshot,
    rerunCiFailedJobs,
} from './trigger-fetch';
export type {
    CiRunWithToken,
    FetchCiFailureLogsOptions,
    NativeTriggerFetchAddon,
    PrServicePlan,
    PrStatusSnapshot,
} from './trigger-fetch';
export { loadNativeTriggerStore, NativeTriggerStore } from './trigger-store';
export type { NativeTriggerRecord, NativeTriggerStoreAddon } from './trigger-store';
export {
    clearRepoGitInfoCache, emptyReviewProgress, loadNativeRepos, MAX_FILE_PATH_LENGTH, MAX_FILES_PER_SET,
    MAX_RECENT_OPENED_PULL_REQUESTS, MAX_RECENT_PR_TITLE_LENGTH, MAX_RECENT_PR_WEB_URL_LENGTH,
    RecentOpenedPullRequestStore, REPO_GIT_INFO_TTL_MS, repoInfoFromWorkspace, ReviewProgressStore,
    validateRecentOpenedPullRequestInput, validateReviewProgressInput,
} from './repos';
export type {
    NativeRepoInfo, NativeReposAddon, PullRequestStorageScopeInput, RecentOpenedPullRequestEntry,
    RecentOpenedPullRequestValidation, RepoInfoWorkspace, ReviewProgressRecord, ReviewProgressValidation,
    ReviewProgressWrite,
} from './repos';
export {
    admitTriggerDelivery,
    applyTriggerPatch,
    BASE_MOVED_RECHECK_MS,
    beginTriggerDelivery,
    buildTriggerFromCreateRequest,
    changeTriggerStatus,
    CI_FAILURE_SETTLE_MAX_WAIT_MS,
    claimTriggerWriter,
    completeTriggerAction,
    DEFAULT_CI_POLL_INTERVAL_MS,
    DEFAULT_TRIGGER_TTL_MS,
    failTriggerDelivery,
    isTriggerExpired,
    isTriggerWatched,
    loadNativeTriggerLifecycle,
    MAX_ACTIVE_TRIGGERS,
    MAX_CI_FIX_ATTEMPTS,
    MAX_CONFLICT_FIX_ATTEMPTS,
    MAX_CONFLICT_FIX_TOTAL,
    MAX_INFRA_RERUNS_PER_HEAD,
    MIN_POLL_INTERVAL_MS,
    NativePrAutoRepairLedger,
    newTriggerRepairDelivery,
    planTriggerMonitorReuse,
    releaseStaleTriggerRepair,
    removeTrigger,
    terminateTrigger,
    triggerActionRoute,
    triggerEvaluatedGate,
    triggerKeepsPolling,
    triggerPollIntervalMs,
    triggerReceiptId,
    triggerSettledRechecks,
    triggerStaleRepairCheck,
    triggerTickGate,
    triggerTickRoute,
    validateCreateTriggerBody,
} from './trigger-lifecycle';
export type {
    CreateTriggerValidation,
    NativeTriggerLifecycleAddon,
    TriggerMonitorReuse,
    TriggerPatchOp,
    TriggerTickRoute,
} from './trigger-lifecycle';
export type {
    ListTaskGroupsOptions,
    NativeTaskGroupStoreAddon,
    TaskGroupChildLink,
    TaskGroupRecord,
    TaskGroupStatus,
    TaskGroupSummaryRecord,
    TaskGroupUpdate,
} from './task-group-store';
export {
    applyDreamCriticResponse,
    buildDreamAnalysisPrompt,
    buildDreamConversation,
    buildDreamCriticPrompt,
    buildDreamDedupFingerprint,
    checkDreamIdleReadiness,
    DREAM_CARD_CATEGORIES,
    DREAM_CARD_STATUSES,
    DREAM_CONVERSION_ARTIFACT_TYPES,
    DREAM_REVIEW_VISIBLE_STATUSES,
    DREAM_RUN_STATUSES,
    DreamCandidatePrefilterError,
    DREAMS_COLLECTION,
    DreamStore,
    loadNativeDreams,
    normalizeDreamAnalysisCandidates,
    parseDreamCriticResponse,
    planDreamSelection,
    prefilterDreamCandidate,
    resolveDreamLimits,
    screenDreamEntry,
} from './dreams';
export type {
    CompleteDreamRunInput,
    CreateDreamCandidateInput,
    CreateDreamRunInput,
    DreamAnalysisPolicy,
    DreamAnalysisRejection,
    DreamCandidateNormalizationResult,
    DreamCandidatePrefilterResult,
    DreamCard,
    DreamCardCategory,
    DreamCardListOptions,
    DreamCardStatus,
    DreamConversationSelection,
    DreamConversionArtifactType,
    DreamConversionLink,
    DreamCriticDecision,
    DreamDismissOptions,
    DreamEligibleConversation,
    DreamEligibleTurn,
    DreamIdleCheckResult,
    DreamIdleFacts,
    DreamPromotionOptions,
    DreamRelatedRecord,
    DreamRunProvider,
    DreamRunReasoningEffort,
    DreamRunRecord,
    DreamRunStatus,
    DreamRunTrigger,
    DreamSelectionPlan,
    DreamSelectionSkip,
    DreamSourceRange,
    DreamStoreOptions,
    DreamSupersedeOptions,
    DreamValidatedCandidate,
    FailDreamRunInput,
    NativeDreamsAddon,
    NormalizedDreamAnalysisCandidate,
    NormalizedDreamCandidate,
} from './dreams';
export { computeWorkspaceId } from './workspace-id';
export type { NativeWorkspaceIdAddon } from './workspace-id';
export type {
    NativeNotesContentOptions,
    NativeNotesCreatedEntry,
    NativeNotesDeleteResult,
    NativeNotesEntryOptions,
    NativeNotesFileContent,
    NativeNotesFsAddon,
    NativeNotesRenameResult,
    NativeNotesSafePathOptions,
    NativeNotesSafePathResult,
    NativeNotesTreeEntry,
    NativeNotesTreeOptions,
    NativeNotesTreeResult,
    NativeNotesWriteResult,
} from './notes-fs';

export * from './providers';
export { teamsValidateAction } from './teams-action-policy';
export type { TeamsActionFailure } from './teams-action-policy';
export { graphActionSupported, graphHtmlToText, graphHttpFailure } from './teams-graph-policy';
export type { GraphHttpFailure } from './teams-graph-policy';
export {
    graphChannelMessagesUrl, graphChatMessagesUrl, graphMessagePayload, graphPageUrl, graphPageValid, graphReactionUrl, graphRetryAfterMs,
} from './teams-graph-request';
export type { GraphMention } from './teams-graph-request';
export { graphChannelImageUrls, graphDecodeHtmlEntities } from './teams-graph-request';
export { mcpRetryAfterMs, mcpShouldRestartSession, mcpSseLastData } from './teams-mcp-policy';
export * from './teams-trouter-rules';
export { azureCliSignedInUserId } from './teams-azure-cli';
export * from './teams/operations';
export { TeamsAzureCliCredential, TEAMS_AZURE_CLI_TIMEOUT_MS } from './teams/azure-cli-credential';
export { Ic3DirectMessageClient, TeamsIc3SendError } from './teams/ic3/ic3-direct-message';
export { Ic3ReactionClient } from './teams/ic3/ic3-reaction';
export { Ic3ChatClient, type Ic3ChatContent } from './teams/ic3/ic3-chat-client';
export { Ic3CredentialStore, boundedIc3 } from './teams/ic3/ic3-credential';
export { Ic3Operations, type Ic3OperationsOptions } from './teams/ic3/operations-ic3';
export {
    IC3_CREDENTIAL_EXPIRY_MARGIN_MS, IC3_DIRECT_MESSAGE_TIMEOUT_MS, IC3_RESOURCE, IC3_SELF_CHAT,
    IC3_SOURCE_REPLY_TIMEOUT_MS, isIc3DirectMessageRegion,
} from './teams/ic3/ic3-direct-message-config';
export type {
    Ic3ChatVerifier, Ic3DirectMessageOptions, Ic3DirectMessageRegion, Ic3TokenProvider,
} from './teams/ic3/ic3-direct-message-config';
export type { InboundTeamsMessage, TeamsChannel, TeamsTransport, TransportSendOptions } from './teams/types';
export { GraphClient, GraphHttpError, GraphProtocolError } from './teams/graph/graph-client';
export type { GraphChannel, GraphListResponse, GraphMessage, GraphTeam } from './teams/graph/graph-client';
export { GraphTransport } from './teams/graph/transport-graph';
export { GraphOperations, type GraphOperationsOptions } from './teams/graph/operations-graph';
export { GraphCredentialStore, type GraphOutboundOptions } from './teams/graph/graph-credential';
export { GraphChannelReader } from './teams/graph/channel-reader';
export { decodeGraphHtmlEntities } from './teams/graph/inbound-image';
export { downloadInboundImage } from './inbound-image-download';
export { overrideTeamsNatives } from './teams/seams';
export { TrouterClient, parseTrouterFrame } from './teams/trouter';
export type {
    TeamsTrouterOptions, TrouterWake, TrouterMessageUpdate, TrouterStatus, TrouterNotificationError, TrouterFailure,
    TrouterEffects, TrouterSocket,
} from './teams/trouter';
export { McpClient, McpHttpError, McpCredentialError, type McpClientOptions } from './teams/mcp/mcp-client';
export { extractTenantId, TeamsOAuthCredential, type TeamsOAuthCredentialOptions } from './teams/auth';
export type { McpToolCall, McpToolResult, McpToolsListResult } from './teams/types';
export { TeamsBot, createTransport } from './teams/bot';
export { ChannelTransport, type McpChannelRootPage } from './teams/channel-transport';
export { McpTransport } from './teams/mcp/transport-mcp';
export type { TeamsBotOptions, BotStatus as TeamsBotStatus, TeamsAuthConfig, TeamsTransportMode } from './teams/types';
export type { InboundMessage, SendOptions } from './connector-view';
export {
    aggregateChatUsage,
    aggregateTokenUsageStats,
    computeConversationCostEstimate,
    estimateCopilotTokenCost,
    loadNativeUsageCost,
    normalizeCopilotModelId,
    sumTokenUsage,
} from './usage-cost';
export {
    buildCiInfraSection,
    buildConflictGaveUpNotice,
    buildConflictHeadsUp,
    buildInfraRerunNote,
    CI_INFRA_REASONS,
    ciRunKey,
    classifyCiInfraFailure,
    collectFailingRuns,
    DEFAULT_MAX_JOB_LOG_LINES,
    DEFAULT_MAX_LOG_LINES,
    evaluateCiFailure,
    failedBeforeCheckout,
    failedJobForCheck,
    jobFailureExcerpt,
    loadNativeTriggers,
    matchInfraSignature,
    parseGithubActionsRun,
    perJobLineBudget,
    truncateToLastLines,
    withCiInfraSection,
} from './triggers';
export type {
    CiCheckSnapshot,
    CiCheckStatus,
    CiFailedJob,
    CiFailureEvaluation,
    CiFailureLogs,
    CiFailureMonitorState,
    CiInfraFailedJob,
    CiInfraPromptMode,
    CiJobFailureEvidence,
    CiJobStep,
    CiPrAutoFix,
    CiPrChecksSnapshot,
    CiPrStatus,
    CiRunRef,
    EvaluateCiFailureArgs,
    GithubActionsRun,
    NativeTriggersAddon,
} from './triggers';
export type {
    ChatTokenUsage,
    ChatUsageAggregate,
    ConversationCostBreakdown,
    ConversationCostEstimate,
    CopilotTokenCostBreakdown,
    CostTurn,
    NativeUsageCostAddon,
    TokenUsageStatsEntry,
    TokenUsageStatsResponse,
    UsageProcess,
} from './usage-cost';
export {
    applyDictationEdits,
    applyDictationFixes,
    buildDictationFixPrompt,
    cleanWhisperOutput,
    deleteWhisperModel,
    DICTATION_AI_MAX_TEXT_CHARS,
    DICTATION_AI_TIMEOUT_MS,
    DictationFixStore,
    diffDictationFixes,
    extractDictationTerms,
    findManagedWhisperBinary,
    findWhisperBinary,
    findWhisperServerBinary,
    isCodeLikeTerm,
    isWav,
    isWhisperModel,
    loadNativeVoice,
    MAX_DICTATION_TERMS,
    MAX_VOICE_PROMPT_CHARS,
    parseDictationEdits,
    parseFoundryEndpoint,
    phoneticKey,
    pickFoundryWhisperModel,
    sharedWhisperServerPool,
    soundsAlike,
    startWhisperInstall,
    startWhisperModelDownload,
    transcribeWithFoundry,
    trimVoicePrompt,
    voiceContextTerms,
    voiceModels,
    voiceStatus,
    voiceTranscribePrompt,
    whisperDownloadError,
    whisperDownloadProgress,
    whisperInstaller,
    whisperInstallState,
    whisperLanguage,
    whisperModelCatalog,
    whisperModelPath,
    whisperPromptWithTerms,
    WhisperServerPool,
} from './voice';
export type {
    DictationEdit,
    LearnedFix,
    NativeVoiceAddon,
    VoiceEngineConfig,
    VoiceEngineStatus,
    VoiceModelEntry,
    VoiceModelsList,
    VoiceTranscript,
    WhisperDownloadProgress,
    WhisperInstaller,
    WhisperInstallOptions,
    WhisperInstallState,
    WhisperModelInfo,
    WhisperServerKey,
} from './voice';
export {
    aggregateTurnPerformance,
    deferSteeringCuts,
    isTurnPerformanceGroupBy,
    loadNativeForgeAi,
    TURN_PERFORMANCE_GROUP_BY_VALUES,
} from './forge-ai';
export type {
    AggregateTurnPerformanceOptions,
    NativeForgeAiAddon,
    SteeringCutItem,
    TurnPerformanceDistribution,
    TurnPerformanceEvent,
    TurnPerformanceGroup,
    TurnPerformanceGroupBy,
    TurnPerformanceStatsResponse,
    TurnPerformanceStatus,
} from './forge-ai';
export {
    DETECTION_EXCLUDED_DIRECTORIES,
    DETECTION_MAX_DEPTH,
    DETECTION_MAX_ENTRIES,
    MAX_SEARCH_PATHS,
    MAX_SEARCH_PATH_LENGTH,
    bestMatchingPattern,
    buildLanguageServerEnv,
    builtInLanguageServerDefinitions,
    definitionMatchesFile,
    detectWorkspaceLanguages,
    detectableLanguageServerDefinitions,
    fileExtension,
    languageServerPreset,
    loadNativeLanguageServers,
    matchesPattern,
    mergeWithBuiltIns,
    normalizeRelativePath,
    patternSpecificity,
    resolveLanguageId,
    resolveServerRoot,
    selectDefinitionForFile,
    selectDefinitionsForFile,
    selectDefinitionsForWorkspace,
    toolchainLanguageServerPresets,
    validateLanguageServerDefinition,
    validateLanguageServerDefinitions,
    validateSearchPaths,
} from './language-servers';
export {
    JSON_RPC_ERROR_CODES,
    LanguageServerConnection,
    LanguageServerRequestError,
    LanguageServerSpawnError,
    loadNativeLanguageServerConnection,
} from './language-server-connection';
export type {
    JsonRpcErrorBody,
    LanguageServerConnectionOptions,
    LanguageServerRequestFailure,
    NativeLanguageServerConnectionAddon,
    SendRequestOptions,
    ServerNotificationHandler,
    ServerRequestHandler,
} from './language-server-connection';
export {
    LanguageServerClientRequests,
    LanguageServerSessionLifecycle,
    LanguageServerSessionRegistry,
    defaultClientCapabilities,
    installableLanguageServerIds,
    loadNativeLanguageServerSessions,
    primeDocumentDefaults,
    resolveConfigurationSection,
    resolveFileIdentity,
    resolvePrimeDocument,
} from './language-server-sessions';
export type {
    ClientRequestOptions,
    DynamicRegistration,
    LanguageServerAcquireInput,
    LanguageServerAcquireOutcome,
    LanguageServerClosedSession,
    LanguageServerCloseReason,
    LanguageServerExitOutcome,
    LanguageServerLifecycleOptions,
    LanguageServerPrimeDocument,
    LanguageServerSessionRow,
    LanguageServerSessionState,
    LanguageServerStatus,
    NativeLanguageServerSessionsAddon,
    PrimeDocumentLimits,
    WorkspaceFolder,
} from './language-server-sessions';
export {
    BROWSER_URI_SCHEME,
    EXTERNAL_URI_SCHEME,
    browserDocumentUri,
    collectUris,
    externalResourceUri,
    isInsideRoot,
    loadNativeLanguageServerUris,
    parseBrowserDocumentUri,
    parseExternalResourceUri,
    resolveWorkspaceDocument,
    textDocumentUri,
    toBrowserUri,
    toServerUri,
    translateUrisToBrowser,
    translateUrisToServer,
} from './language-server-uris';
export type {
    DocumentResolution,
    NativeLanguageServerUrisAddon,
    ResolvedDocument,
    UriMappingFailure,
    UriTranslation,
} from './language-server-uris';
export {
    MANAGED_SERVERS_DIR,
    MIN_WORKSPACE_TYPESCRIPT_VERSION,
    RUSTUP_RESOLUTION_TIMEOUT_MS,
    RUST_ANALYZER_INSTALL_GUIDANCE,
    RUST_ANALYZER_RECOVERY_COMMAND,
    SYMBOLS_LSP_BUILD_COMMAND,
    SYMBOL_INDEX_FILE_NAME,
    applyClangdRuntime,
    applyPythonRuntime,
    applyRustRuntime,
    applySymbolsRuntime,
    applyToolchainRuntime,
    applyTypeScriptRuntime,
    buildInstallCommand,
    claimsToolchain,
    clangdInstallCommand,
    describeExternalSourceFailure,
    externalSemanticTokensRequest,
    findExecutableOnPath,
    installableDefinitionIds,
    isAtLeast,
    languageServerInstallFailureMessage,
    loadNativeLanguageServerRuntimes,
    managedNpmPackage,
    managedServerDirs,
    managedServerRoot,
    normalizeLanguageServerConfig,
    npmEntryPoint,
    planLanguageServerInstall,
    prepareLanguageServerRuntime,
    resolveClangdRuntime,
    resolveClangdServerRoot,
    resolveLanguageServerDefinitionRoot,
    resolvePythonInterpreter,
    resolvePythonRuntime,
    resolvePythonServerRoot,
    resolveRustRuntime,
    resolveRustServerRoot,
    resolveSymbolsRuntime,
    resolveToolchainRuntime,
    resolveTypeScriptRuntime,
    symbolIndexDatabasePath,
    validateDisabledIds,
    validateLanguageServerConfigForWrite,
} from './language-server-runtimes';
export type {
    ClangdRuntime,
    ClangdRuntimeDeps,
    ClangdRuntimeOrigin,
    ExternalSourceFailure,
    InstallCommand,
    LanguageServerConfigIssue,
    LanguageServerConfigShape,
    InstallerDeps,
    LanguageServerInstallPlan,
    LanguageServerRuntimeDeps,
    NativeLanguageServerRuntimesAddon,
    PathResolutionOptions,
    PreparedLanguageServerRuntime,
    PythonRuntime,
    PythonRuntimeDeps,
    PythonRuntimeOrigin,
    RustRuntime,
    RustRuntimeDeps,
    RustRuntimeOrigin,
    SymbolsRuntime,
    SymbolsRuntimeDeps,
    SymbolsRuntimeOrigin,
    ToolchainRuntime,
    ToolchainRuntimeDeps,
    TypeScriptRuntime,
    TypeScriptRuntimeDeps,
    TypeScriptRuntimeOrigin,
} from './language-server-runtimes';
export type {
    DetectLanguagesOptions,
    LanguageServerDefinition,
    LanguageServerDefinitionError,
    LanguageServerDefinitionValidation,
    LanguageServerEnvOptions,
    LanguageServerJsonValue,
    NativeLanguageServersAddon,
    SearchPathPlatform,
} from './language-servers';
export {
    ARTIFACT_CANVAS_TYPES,
    CANVAS_TYPES,
    CanvasRecordStore,
    createEmptyKustoState,
    generateCanvasId,
    hasEncodedPathEscape,
    IMAGE_ARTIFACT_MIME_TYPES,
    isSafeCanvasFilePath,
    isValidCanvasId,
    loadNativeCanvasStore,
    MAX_ARTIFACT_FILE_BYTES,
    MAX_CANVAS_VERSIONS,
    MAX_COMMENT_ANCHOR_LENGTH,
    MAX_COMMENT_BODY_LENGTH,
    MAX_IMAGE_VERSIONS,
    normaliseExcalidrawScene,
    normaliseSceneElements,
    normalizeCanvasLanguage,
    parseKustoState,
    readVersionMeta,
    serializeKustoState,
    truncateRows,
    writeCanvasFileAtomic,
} from './canvas-store';
export type {
    CanvasCorruptionReport,
    CanvasRecordStoreOptions,
    CanvasStoreCreateInput,
    CanvasStoreDescriptor,
    CanvasStoreUpdateInput,
    CanvasStoreUpdateResult,
    CanvasStoreVersion,
    CanvasStoreVersionMeta,
    ExcalidrawScene,
    KustoStateShape,
    NativeCanvasStoreAddon,
    NormaliseSceneResult,
} from './canvas-store';
export {
    assertManagedPath,
    canvasMcpServerList,
    deleteGeneratedCanvasRecords,
    discoverCanvasExtensionDirectory,
    GENERATED_ASSET_BYTES,
    GENERATED_ASSET_COUNT,
    GENERATED_PACKAGE_BYTES,
    GENERATED_SOURCE_BYTES,
    generatedExtensionKey,
    generatedOwnerRoot,
    generatedPackageRoot,
    listCanvasExtensionInstances,
    listGeneratedPackages,
    listSessionWorkspaceOwners,
    loadCanvasExtensionInstances,
    loadNativeCanvasExtensions,
    readCanvasExtensionInstance,
    readGeneratedPackage,
    readSource,
    removeManagedPath,
    sessionWorkspacePath,
    stageGeneratedPackage,
    writeGeneratedPublication,
} from './canvas-extensions';
export type {
    CanvasExtensionInstance,
    CanvasExtensionRecord,
    CanvasExtensionRecordStore,
    CanvasExtensionSourceRecord,
    CanvasInstanceRequest,
    CanvasMcpServerList,
    CanvasToolMetadata,
    CanvasToolMetadataResult,
    DiscoveredCanvasExtension,
    GeneratedAsset,
    GeneratedPackage,
    GeneratedPublication,
    NativeCanvasExtensionsAddon,
    SessionOwner,
} from './canvas-extensions';
export {
    compactParamType,
    filterApprovalRequiredLlmToolNames,
    filterDisabledLlmTools,
    filterRemovedLlmToolNames,
    getEffectiveDefaultDisabledTools,
    getEffectiveLlmToolRegistry,
    isLlmToolApprovalGateable,
    isRemovedLlmToolName,
    isScriptableLlmTool,
    llmToolGroups,
    llmToolParameterSchemas,
    llmToolRegistry,
    llmToolSettingsList,
    loadNativeLlmToolRegistry,
    summarizeToolParameters,
} from './llm-tool-registry';
export type {
    LlmToolGroups,
    LlmToolMeta,
    LlmToolParam,
    LlmToolRegistryFlags,
    NativeLlmToolRegistryAddon,
} from './llm-tool-registry';
export {
    llmToolDefinition,
    loadNativeLlmTools,
    runLlmTool,
    runLlmToolSync,
} from './llm-tools';
export type {
    LlmToolDefinition,
    LlmToolHost,
    NativeLlmToolsAddon,
} from './llm-tools';
export {
    buildFinalCheckPrompt,
    buildRalphIterationPrompt,
    buildRalphSubmitPrompt,
    buildRalphSynthesisPrompt,
    decideRalphFinalCheckActions,
    decideRalphIterationActions,
    formatHumanInputSection,
    formatProgressSection,
    loadNativeRalph,
    parseProgressSections,
    parseRalphSubmitResult,
    RALPH_SYNTHESIS_HINT_MAX_LENGTH,
} from './ralph';
export type {
    BuildFinalCheckPromptInput,
    BuildRalphIterationPromptInput,
    BuildRalphSubmitPromptInput,
    BuildRalphSynthesisPromptInput,
    DecideRalphFinalCheckActionsInput,
    DecideRalphIterationActionsInput,
    FinalCheckGap,
    FinalCheckParseStatus,
    FinalCheckResult,
    FormatProgressSectionInput,
    NativeRalphAddon,
    ParsedProgressSection,
    RalphAppendFinalCheckSectionAction,
    RalphAwaitInputAction,
    RalphBroadcastSessionCompleteAction,
    RalphCompleteSessionAction,
    RalphEnqueueFinalCheckAction,
    RalphEnqueueNextIterationAction,
    RalphExitSignal,
    RalphFinalCheckAction,
    RalphFinalCheckDecision,
    RalphFinalCheckRecord,
    RalphFinalCheckRecordPatch,
    RalphFinalCheckStatus,
    RalphHumanAnswer,
    RalphHumanInput,
    RalphInputOption,
    RalphInputQuestion,
    RalphInputQuestionType,
    RalphInputRequest,
    RalphIterationAction,
    RalphIterationCompletionReason,
    RalphIterationDecision,
    RalphIterationRecord,
    RalphLoopRecord,
    RalphPendingInput,
    RalphProgressStagnationClassification,
    RalphRecordIterationAction,
    RalphRequestFinalCheckRepairAction,
    RalphSessionCompleteReason,
    RalphSessionPhase,
    RalphSessionRecord,
    RalphStartGapFixLoopAction,
    RalphSubmitParseStatus,
    RalphSubmitRecord,
    RalphSubmitResult,
    RalphSubmitStatus,
    RalphSurfaceTerminalReasonAction,
    RalphTerminalReason,
    RalphUpsertFinalCheckRecordAction,
    RalphWorktreeMetadata,
} from './ralph';
export {
    admitRalphGrilling,
    extractGoalSpecFromGrillingResponse,
    goalRevision,
    isValidRalphGoal,
    loadNativeRalphGrilling,
    projectRalphGrillingState,
    RalphGrillingStore,
    reconcileRalphGrillingGoal,
    resolveRalphExecutionOwner,
} from './ralph-grilling';
export type {
    NativeRalphGrillingAddon,
    RalphGoalReadiness,
    RalphGrillingMetadataPatch,
    RalphGrillingProcessView,
    RalphGrillingState,
    RalphExecutionOwner,
} from './ralph-grilling';
export {
    loadNativeRalphSessionStore,
    RalphSessionStore,
    registerRalphSessionChangeListener,
    unregisterRalphSessionChangeListener,
} from './ralph-session-store';
export type {
    AppendProgressInput,
    InitSessionInput,
    NativeRalphSessionStoreAddon,
    RalphSessionFile,
    RalphSessionStoreOptions,
    RecordIterationOutcomeInput,
} from './ralph-session-store';
export {
    buildRepoGroupAccessPolicy,
    claimRepoGroupOrchestrator,
    clearDueThreadReminders,
    createRepoGroup,
    deleteRepoGroup,
    getRepoGroupAccess,
    isEnvironmentId,
    isProjectAppearanceKey,
    isRepoGroupWorkspaceId,
    isSafeBranchName,
    loadNativeRepoGroups,
    MAX_PINNED_THREADS,
    MAX_PROJECT_NAME_LENGTH,
    mutateRepoGroup,
    normalizeProjectFilePath,
    parseModelChoice,
    parseSandboxSetupEntry,
    PROJECT_FILES_DIR_NAME,
    PROJECT_INSTRUCTIONS_MAX_LENGTH,
    PROJECT_ORDER_FILE_NAME,
    PROJECT_PINNED_FILES_MAX,
    projectAppearance,
    projectFilesRoot,
    projectSettings,
    readRepoGroup,
    readSavedProjectOrder,
    redactUrlCredentials,
    REPO_GROUP_DESCRIPTION_MAX_LENGTH,
    REPO_GROUP_FILE_NAME,
    REPO_GROUP_ID_PREFIX,
    RepoGroupAccessPolicyError,
    RepoGroupConflictError,
    repoGroupRootsOverlap,
    RepoGroupValidationError,
    repoUrlHasCredentials,
    resolveRepoGroupMembers,
    setRepoGroupPaused,
    updateRepoGroup,
    updateRepoGroupPinnedFiles,
    updateRepoGroupThreadPins,
    updateRepoGroupThreads,
    withRepoGroupMutation,
    writeSavedProjectOrder,
} from './repo-groups';
export type {
    NativeRepoGroupsAddon,
    ProjectNotificationSwitches,
    ProjectRemoteRepo,
    RepoGroupAccess,
    RepoGroupAccessPolicy,
    RepoGroupAppearanceUpdate,
    RepoGroupCreateInput,
    RepoGroupFile,
    RepoGroupMember,
    RepoGroupModelChoice,
    RepoGroupModels,
    RepoGroupRunOn,
    RepoGroupSandboxSetup,
    RepoGroupSettingsUpdate,
    RepoGroupThreadMark,
    RepoGroupUpdate,
    RepoGroupWorkspace,
    RepoGroupWriterConflict,
} from './repo-groups';
export {
    createProjectFileOps,
    loadNativeProjectFiles,
    projectFileContentType,
    projectFileForRead,
    projectFileMimeType,
    ProjectFileNotFoundError,
    ProjectFilePathError,
    projectFilesContextSection,
    projectFilesStorage,
    ProjectNotFoundError,
    resolveProjectFilePath,
} from './project-files';
export type {
    NativeProjectFilesAddon,
    ProjectFileEntry,
    ProjectFileOps,
    ProjectFileOpsDeps,
    ProjectFilesStorage,
    ProjectFolderListing,
} from './project-files';
export {
    createMyWorkOps,
    ensureGlobalWorkspace,
    ensureMyWorkWorkspace,
    GLOBAL_WORKSPACE_ID,
    GLOBAL_WORKSPACE_NAME,
    loadNativeMyWork,
    MY_WORK_WORKSPACE_ID,
    MY_WORK_WORKSPACE_NAME,
    seedMyWorkDefaultNotes,
} from './my-work';
export type { MyWorkOps, MyWorkTask, MyWorkTaskPatch, MyWorkTasks, NativeMyWorkAddon } from './my-work';
export {
    browseServerFolder,
    DiscoverReposError,
    findUnregisteredRepos,
    hasGitDirectory,
    loadNativeServerFolders,
    readServerFile,
    resolveServerPath,
    ServerFsError,
} from './server-folders';
export type { BrowseFolderResult, BrowseRoot, NativeServerFoldersAddon, ServerFile } from './server-folders';
