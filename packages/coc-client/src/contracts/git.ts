export interface GitCommit {
  hash: string;
  shortHash: string;
  subject: string;
  author: string;
  authorEmail?: string;
  date: string;
  parentHashes: string[];
  body?: string;
}

export interface GitCommitListResponse {
  commits: GitCommit[];
  unpushedCount: number;
  /** Upstream `unpushedCount` was compared against; absent when there is none (detached, untracked, unreadable). */
  upstream?: string;
}

export interface GitFileHistoryCommit {
  hash: string;
  shortHash: string;
  subject: string;
  author: string;
  authorEmail: string;
  date: string;
  /** The file's path in this commit. */
  path: string;
  /** The path before this commit when it renamed or copied the file. */
  oldPath?: string;
  status: string;
}

export interface GitFileHistoryResponse {
  commits: GitFileHistoryCommit[];
  hasMore: boolean;
}

export interface GitFileBlameCommit {
  hash: string;
  shortHash: string;
  subject: string;
  author: string;
  authorEmail: string;
  date: string;
  /** The file's path in this commit. */
  path: string;
}

export interface GitFileBlameResponse {
  /** One entry per line of the file at HEAD; empty when HEAD has no such file. */
  lines: Array<{ hash: string; text: string }>;
  commits: Record<string, GitFileBlameCommit>;
}

export interface GitFileChange {
  status: string;
  path: string;
  additions?: number;
  deletions?: number;
  oldPath?: string;
}

export interface GitCommitFilesResponse {
  files: GitFileChange[];
}

export interface GitDiffResponse {
  diff: string;
  truncated?: boolean;
  totalLines?: number;
  path?: string;
}

/** Which ref a branch range is compared against. */
export type GitRangeBaseMode = 'default-branch' | 'upstream';

export interface GitBranchRangeInfo {
  /** Resolved snapshot identity for mutable comparison refs. */
  baseSha?: string;
  headSha?: string;
  baseRef: string;
  headRef: string;
  commitCount: number;
  additions: number;
  deletions: number;
  mergeBase: string;
  branchName?: string;
  fileCount: number;
  files?: GitFileChange[];
  commits?: GitCommit[];
  /** Base mode actually used to resolve `baseRef`. */
  baseMode?: GitRangeBaseMode;
  /** Set when `upstream` was requested but the branch has no upstream. */
  baseModeFallback?: true;
}

export interface GitDefaultBranchResponse {
  onDefaultBranch: true;
  branchName?: string;
  /** Resolved base ref, when the server could determine one. */
  baseRef?: string;
  baseMode?: GitRangeBaseMode;
  baseModeFallback?: true;
}

export type GitBranchRangeResponse = GitBranchRangeInfo | GitDefaultBranchResponse;

export interface GitBranchRangeFilesResponse {
  files: GitFileChange[];
}

export interface GitFileContentResponse {
  path: string;
  fileName: string;
  lines: string[];
  totalLines: number;
  truncated: boolean;
  language: string;
  resolvedRef: string;
}

/** Stage of a working-tree file whose two full-text sides are requested. */
export type GitWorkingTreeContentStage = 'staged' | 'unstaged' | 'untracked';

/** One side of a working-tree file. `content` is the stored text, line endings untouched. */
export interface GitWorkingTreeFileSide {
  content: string;
  /** Resolved HEAD hash, `INDEX` for the staged head, `WORKTREE` for disk, or `''` when there is no ref. */
  ref: string;
  /** `false` (with `content: ""`) for an added file's base or a deleted file's head. */
  exists: boolean;
}

/**
 * Both full-text sides of one working-tree file.
 *
 * When `binary` or `tooLarge` is set, neither side carries content — the
 * client falls back to the classic viewer.
 */
export interface GitWorkingTreeFileContentResponse {
  path: string;
  fileName: string;
  language: string;
  base: GitWorkingTreeFileSide;
  head: GitWorkingTreeFileSide;
  binary: boolean;
  tooLarge: boolean;
  /** Branch-range head is checked-out HEAD with a clean index and byte-identical disk content. */
  modifiedMatchesWorkingCopy?: boolean;
}

/** Both immutable git snapshots, with the working-tree full-text response shape. */
export type GitFileDiffContentResponse = GitWorkingTreeFileContentResponse;

export interface GitBranch {
  name: string;
  isCurrent: boolean;
  isRemote: boolean;
  remoteName?: string;
  lastCommitSubject?: string;
  lastCommitDate?: string;
}

export interface GitPaginatedBranchResult {
  branches: GitBranch[];
  totalCount: number;
  hasMore: boolean;
}

export interface GitBranchesResponse {
  local?: GitPaginatedBranchResult;
  remote?: GitPaginatedBranchResult;
}

export interface GitBranchStatus {
  name: string;
  isDetached: boolean;
  detachedHash?: string;
  ahead: number;
  behind: number;
  trackingBranch?: string;
  hasUncommittedChanges: boolean;
}

export type GitRepoOperationType = 'none' | 'merge' | 'rebase' | 'cherry-pick' | string;

export interface GitRepoState {
  operation: GitRepoOperationType;
  conflictFiles: string[];
}

export type GitOpType =
  | 'pull'
  | 'push'
  | 'fetch'
  | 'rebase-autosquash'
  | 'rebase-continue'
  | 'rebase-abort'
  | 'merge-continue'
  | 'merge-abort'
  | 'rebase-reorder'
  | 'reword'
  | 'drop-commit'
  | 'cherry-pick-transfer'
  | string;

export type GitOpStatus = 'running' | 'success' | 'failed' | 'interrupted' | string;

export interface GitOpJob {
  id: string;
  workspaceId: string;
  op: GitOpType;
  status: GitOpStatus;
  startedAt: string;
  finishedAt?: string;
  output?: string;
  error?: string;
  pid?: number;
  metadata?: GitOpMetadata;
}

export interface GitOpWorkspaceMetadata {
  id: string;
  name?: string;
}

export interface GitOpServerMetadata {
  id: string;
  label?: string;
}

export interface GitOpCommitAuthorMetadata {
  name?: string;
  email?: string;
  date?: string;
}

export interface GitOpCommitMetadata {
  hash: string;
  subject?: string;
  author?: GitOpCommitAuthorMetadata;
}

export interface GitPatchTransferOperationMetadata {
  kind: 'patch-transfer';
  sourceServer?: GitOpServerMetadata;
  sourceWorkspace?: GitOpWorkspaceMetadata;
  sourceCommit?: GitOpCommitMetadata;
  sourceCommits?: GitOpCommitMetadata[];
  normalizedSourceRemoteUrl?: string | null;
  targetWorkspace: GitOpWorkspaceMetadata;
  targetBranch?: string | null;
  targetHead?: string;
  newCommitHash?: string;
  stashed?: boolean;
}

export type GitOpMetadata = GitPatchTransferOperationMetadata;

export interface GitFormatPatchPayload {
  format: 'format-patch';
  body: string;
}

export interface GitPatchExportResponse {
  sourceWorkspace: GitOpWorkspaceMetadata;
  sourceCommit: GitOpCommitMetadata;
  /** Present when a range was exported; ordered oldest-first. */
  sourceCommits?: GitOpCommitMetadata[];
  normalizedSourceRemoteUrl: string | null;
  /** Source repo name (lowercased, `.git` stripped) so a target with no detectable remote can still be matched. */
  sourceRepoName: string;
  patch: GitFormatPatchPayload;
}

export interface GitPatchApplyRequest {
  patch: GitFormatPatchPayload;
  stashAndContinue?: boolean;
  sourceServer?: GitOpServerMetadata;
  sourceWorkspace?: GitOpWorkspaceMetadata;
  sourceCommit?: GitOpCommitMetadata;
  sourceCommits?: GitOpCommitMetadata[];
  normalizedSourceRemoteUrl?: string | null;
  /** Source repo name; carried so the target can enforce the same-repo rule when either side has no remote. */
  sourceRepoName?: string;
}

export interface GitPatchApplyResponse {
  success: true;
  targetWorkspace: GitOpWorkspaceMetadata;
  targetBranch: string | null;
  targetHead?: string;
  newCommitHash?: string;
  stashed: boolean;
  /** Commits that landed on the target (full or partial on conflict). */
  appliedCount?: number;
  operation: GitOpJob;
}

export interface GitOperationResult {
  success: boolean;
  error?: string;
  message?: string;
  conflicts?: boolean;
  [key: string]: unknown;
}

export interface GitAsyncJobResponse extends Partial<GitOperationResult> {
  jobId?: string;
  taskId?: string;
}

export interface GitAmendResponse {
  hash?: string;
  error?: string;
}

/** Which files a working-tree commit takes: only staged files, or every change (untracked included). */
export type GitCommitMode = 'staged' | 'all';

export interface GitGenerateCommitMessageRequest {
  model?: string;
}

/** AI-generated commit message for the pending working-tree commit. */
export interface GitGenerateCommitMessageResponse {
  message: string;
  mode: GitCommitMode;
  fileCount: number;
}

export interface GitCommitWorkingTreeResponse {
  hash: string;
  mode: GitCommitMode;
  fileCount: number;
}

export interface GitWorkingTreeChange {
  filePath: string;
  originalPath?: string;
  oldPath?: string;
  status: string;
  stage: 'staged' | 'unstaged' | 'untracked' | string;
  repositoryRoot: string;
  repositoryName: string;
  /** Counts for this section only; absent when unavailable or binary. */
  additions?: number;
  deletions?: number;
  isBinary?: boolean;
}

/** One status row as the change list reported it (single-character `status`). */
export interface GitWorkingTreeRevertRow {
  filePath: string;
  stage: GitWorkingTreeContentStage;
  status: string;
  originalPath?: string;
}

/**
 * Revert one status row. `expected` is every row the caller showed for the
 * affected paths; the server refuses when fresh status differs.
 */
export interface GitWorkingTreeRevertRequest {
  filePath: string;
  stage: GitWorkingTreeContentStage;
  expected: GitWorkingTreeRevertRow[];
}

export interface GitWorkingTreeChangesResponse {
  changes: GitWorkingTreeChange[];
  repoState: GitRepoState;
  /**
   * Total number of untracked files before capping. Present only when the
   * untracked list was truncated (see `untrackedTruncated`).
   */
  untrackedTotal?: number;
  /**
   * True when the number of untracked files exceeded the server cap and only
   * the first N (sorted by path) are included in `changes`.
   */
  untrackedTruncated?: boolean;
}

/**
 * Terminal outcome of one server-side auto-pull tick. Mirrors the server's
 * `AutoPullOutcome`; `skipped-*` values mean no pull was attempted.
 */
export type GitAutoPullOutcome =
  | 'success'
  | 'failed'
  | 'failed-conflict'
  | 'skipped-dirty'
  | 'skipped-precheck-error'
  | 'skipped-in-flight'
  | 'skipped-in-progress';

/**
 * A repo's server-side auto-pull schedule and last run, as served by
 * `GET /api/workspaces/:id/git/auto-pull`. The server owns the timer, so the
 * client renders this rather than running a countdown of its own.
 */
export interface GitAutoPullStatusResponse {
  enabled: boolean;
  intervalMinutes?: number;
  /** ISO instant of the next scheduled tick; absent when no timer is armed. */
  nextRunAt?: string;
  /** ISO instant of the last terminal tick; absent when the repo never ran. */
  lastRunAt?: string;
  outcome?: GitAutoPullOutcome;
  /** Human-readable detail for skips and failures. */
  message?: string;
}

export interface GitDiscardAllResponse {
  success: boolean;
  /** Number of files successfully discarded/deleted. */
  discarded: number;
  /** Per-file/phase error messages; empty when fully successful. */
  errors: string[];
}

export interface GitCommitChatBinding {
  commitHash: string;
  taskId: string;
}

export interface GitCommitChatBindingListResponse {
  bindings: GitCommitChatBinding[];
}

export interface GitCommitChatRebindResponse {
  oldHash: string;
  newHash: string;
  taskId: string;
}

export interface GitCommitChatFreshResponse {
  commitHash: string;
  archivedTaskId: string | null;
}

export interface GitDiffCommentSelection {
  diffLineStart: number;
  diffLineEnd: number;
  side: 'added' | 'removed' | 'context' | string;
  oldLineStart?: number;
  oldLineEnd?: number;
  newLineStart?: number;
  newLineEnd?: number;
  startColumn: number;
  endColumn: number;
}

export interface GitDiffCommentContext {
  repositoryId: string;
  filePath: string;
  oldRef: string;
  newRef: string;
  commitHash?: string;
}

export interface GitDiffCommentReply {
  id: string;
  author: string;
  text: string;
  createdAt: string;
  isAI?: boolean;
}

export interface GitDiffComment {
  id: string;
  context: GitDiffCommentContext;
  /** `'file'` for a whole-file comment, which has no selection. */
  scope?: 'file';
  selection?: GitDiffCommentSelection;
  selectedText: string;
  comment: string;
  status: 'open' | 'resolved' | 'orphaned' | string;
  createdAt: string;
  updatedAt: string;
  author?: string;
  tags?: string[];
  replies?: GitDiffCommentReply[];
  aiResponse?: string;
  [key: string]: unknown;
}

export interface GitDiffCommentsResponse {
  comments: GitDiffComment[];
}

export interface GitDiffCommentResponse {
  comment: GitDiffComment;
}

export interface GitDiffCommentReplyResponse {
  reply: GitDiffCommentReply;
}

export interface GitDiffCommentCountsResponse {
  counts: Record<string, number>;
}

export interface GitDiffCommentTotalsResponse {
  totals: Record<string, number>;
}

export interface GitDiffCommentResolveResponse {
  taskId?: string;
  totalCount?: number;
  aiResponse?: string;
}
