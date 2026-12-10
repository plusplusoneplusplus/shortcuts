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
    nativeAddonStatus,
    NativeAddonLoadError,
    nativeBinaryCandidates,
    nativeBinaryName,
    nativeTriple,
    resetNativeAddonCache,
} from './loader';
export type { NativeAddon, NativeAddonStatus } from './types';
export { loadNativeMessaging, MessagingError, WhatsAppConnector } from './messaging';
export type {
    ConnectorStatus, MessagingConnector, MessagingConnectorOptions, MessagingRequestOptions,
    MessagingSendOptions, MessagingMention, MessagingTarget, MessagingOutboundMedia,
    MessagingInboundMessage, MessagingInboundImage, ImageDownloadOptions,
    MessagingPairingChallenge, MessagingWhatsAppMetadata, MessagingErrorCode, MessagingDelivery, WhatsAppConnectorOptions,
} from './messaging';
export { loadNativeTranscripts, NativeTranscriptStore, readCopilotSessionState } from './transcripts';
export type {
    NativeTranscriptFormat, NativeTranscriptMetadata, NativeTranscriptsAddon, NativeTranscriptStoreStats,
} from './transcripts';
export { NativeTeamsError, TeamsIc3Session } from './teams';
export type {
    NativeTeamsDelivery, NativeTeamsErrorCode, TeamsIc3Account, TeamsIc3SessionOptions,
    TeamsIc3Credential, TeamsIc3CredentialProvider, TeamsIc3Request, TeamsIc3Result,
    TeamsIc3Chat, TeamsIc3Cursor, TeamsIc3Message, TeamsIc3Page,
} from './teams';
export { loadWebView2Binary, webview2BinaryCandidates, WEBVIEW2_BINARY_NAME } from './webview2';
export { loadWkWebViewBinary, wkWebViewBinaryCandidates, wkWebViewBinaryName } from './wkwebview';
export { acquireClaudeCredential, loadNativeClaudeAuth, ClaudeCredentialError } from './claude-auth';
export type { ClaudeCredentialOptions, ClaudeCredentialSnapshot } from './claude-auth';
export { loadNativeGitHubAuth, readGitHubCredential } from './github-auth';
export type { GitHubAccount, GitHubCredentialOptions, GitHubCredentialSnapshot } from './github-auth';
export {
    AuthError, DEFAULT_MICROSOFT_CLIENT_ID, loadNativeAuth, MicrosoftOAuthSignIn, MicrosoftTokenProvider,
    exchangeMicrosoftRefreshToken, loadNativeMicrosoftOAuthRefresh, MicrosoftOAuthRefreshError,
} from './auth';
export type {
    AuthErrorCode,
    OAuthRefreshRejection,
    MicrosoftAccount,
    MicrosoftOAuthOptions,
    MicrosoftOAuthRefreshOptions,
    MicrosoftOAuthRefreshResponse,
    MicrosoftOAuthRefreshRejection,
    MicrosoftSignInInstructions,
    MicrosoftSignInResult,
    MicrosoftToken,
    MicrosoftTokenProviderOptions,
    MicrosoftTokenSource,
} from './auth';

export { loadNativeRepoFiles, nativeRepoFilesStatus } from './repo-files';
export { loadNativeWatch, nativeWatchStatus } from './watch';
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


export {
    loadSymbolsLspBinary,
    resetSymbolsLspCache,
    symbolsLspBinaryCandidates,
    symbolsLspBinaryName,
    symbolsLspStatus,
    SymbolsLspBinaryError,
} from './symbols-lsp';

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
