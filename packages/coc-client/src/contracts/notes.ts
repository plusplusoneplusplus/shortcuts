import type { TaskCommentReply } from './tasks';
import type { EffortTierKey, EnqueueTaskResponse } from './queue';
import type { ChatProvider, ChatStyle, ReasoningEffort } from './common';

export type NoteNodeType = 'notebook' | 'section' | 'page';

export interface NoteTreeNode {
  name: string;
  path: string;
  type: NoteNodeType;
  children?: NoteTreeNode[];
  lastModifiedAt?: string;
}

export interface NoteSearchMatch {
  line: number;
  text: string;
}

export interface NoteSearchResult {
  path: string;
  matches: NoteSearchMatch[];
}

export interface NoteSearchResponse {
  results: NoteSearchResult[];
  truncated: boolean;
}

export interface NoteTreeResponse {
  tree: NoteTreeNode[];
  notesRoot: string;
  systemFolders?: string[];
  /** Identifies which root is being served (e.g. 'default' or a relative path). */
  rootId?: string;
}

export interface NotesRootEntry {
  /** 'default' for the managed root, or the relative path for repo-folder roots. */
  rootId: string;
  /** Display label for the root. */
  label: string;
  /** Whether this is the default managed root (always present, cannot be removed). */
  isDefault: boolean;
  /** Task-derived collections are protected and managed through task settings. */
  isProtected?: boolean;
}

export interface NotesRootsResponse {
  roots: NotesRootEntry[];
  maxAdditionalRoots: number;
}

export interface NoteContentResponse {
  content: string;
  path: string;
  mtime: number;
}

export interface SaveNoteContentResponse {
  path: string;
  updated: boolean;
  mtime: number;
}

export interface CreateNoteNodeResponse {
  path: string;
  type: string;
}

export interface RenameNoteNodeResponse {
  oldPath: string;
  newPath: string;
  /** Number of per-note chat binding rows moved by the cascade. */
  bindingsMoved?: number;
}

export interface NoteChatBinding {
  taskId: string;
  createdAt: string;
}

export interface NoteChatBindingsResponse {
  bindings: Record<string, NoteChatBinding>;
}

export interface NoteChatBindingResponse {
  notePath: string;
  taskId: string;
  createdAt: string;
}

export interface ReorderNotesResponse {
  parentPath: string;
  order: string[];
}

export interface UploadNoteImageResponse {
  path: string;
}

export interface TextAnchor {
  quotedText: string;
  prefix: string;
  suffix: string;
}

/** A comment on a note (`kind=note` on the shared comment route); stored in the note's `.comments.json` sidecar. */
export interface NoteComment {
  id: string;
  selectedText: string;
  comment: string;
  status: 'open' | 'resolved';
  anchor: TextAnchor;
  resolvedAt?: string;
  aiResponse?: string;
  replies?: TaskCommentReply[];
  createdAt: string;
  updatedAt: string;
}

export interface CreateNoteCommentRequest {
  anchor: TextAnchor;
  comment: string;
}

export interface UpdateNoteCommentRequest {
  comment?: string;
  status?: 'open' | 'resolved';
  /** `null` clears it when a comment is reopened. */
  resolvedAt?: string | null;
  anchor?: TextAnchor;
  selectedText?: string;
}

export interface ResolveNoteCommentsRequest {
  documentContent: string;
  /** Resolve this comment only; otherwise every open comment on the note. */
  commentId?: string;
  userContext?: string;
}

export interface NotesGitStatus {
  initialized: boolean;
  branch: string;
  clean: boolean;
  staged: string[];
  unstaged: string[];
  untracked: string[];
  totalChanges: number;
  /** True when a local `origin/<branch>` tracking ref exists. */
  hasUpstream: boolean;
  /** Local commits not yet pushed to `origin/<branch>` (null when no upstream). */
  ahead: number | null;
  /** `origin/<branch>` commits not in local, as of last fetch (null when no upstream). */
  behind: number | null;
}

export interface NotesGitLogEntry {
  hash: string;
  shortHash: string;
  message: string;
  date: string;
  filesChanged: number;
}

export interface NotesGitLogResponse {
  entries: NotesGitLogEntry[];
  limit: number;
  offset: number;
}

export interface NotesGitDiffFile {
  path: string;
  status: string;
  diff: string;
}

export interface NotesGitDiff {
  files: NotesGitDiffFile[];
}

export interface NotesGitCommitResponse {
  hash?: string;
  message?: string;
  committed?: boolean;
  clean?: boolean;
  [key: string]: unknown;
}

export interface NotesGitSyncResponse {
  synced: boolean;
  branch: string;
  committed: boolean;
  pulled: boolean;
  pushed: boolean;
}

export interface NotesGitAutoCommitStatus {
  enabled: boolean;
  intervalMs?: number;
  lastCommittedAt?: string | null;
  lastError?: string | null;
  warning?: string;
}

export interface NoteFileVersion {
  hash: string;
  shortHash: string;
  message: string;
  date: string;
  isNamedCheckpoint: boolean;
}

export interface NoteFileLogResponse {
  entries: NoteFileVersion[];
  path: string;
  limit: number;
}

export interface NoteFileContentAtRevisionResponse {
  content: string;
  hash: string;
  path: string;
}

export interface SaveNoteCheckpointResponse {
  hash: string;
  message: string;
}

export interface RestoreNoteVersionResponse {
  mtime: number;
}

export interface NoteFilePreviewResponse {
  content: string;
  exists: boolean;
  type: 'note' | 'file';
}

export interface CreateNoteWithAIResponse {
  taskId: string;
}

export interface InheritedLensChatMode {
  inherited: true;
  source: 'features.commitChatLens';
}

export type NoteChatMode = 'ask' | 'autopilot';

/**
 * Declared Notes chat scope. Carried on `context.noteChat.scope` so the server's
 * enqueue-time note-binding step is explicit:
 *
 * - `per-workspace` — the selected note path travels as first-message context
 *   only; no binding row is written.
 * - `per-section` — the chat is bound to the note's nearest parent folder, so
 *   every note under that folder resolves to the same chat. A note with no
 *   parent folder has no section, so it falls back to a `per-note` binding.
 * - `per-note` (or omitted, the legacy default) — the chat is bound to that note.
 */
export type NoteChatScope = 'per-note' | 'per-section' | 'per-workspace';

/**
 * Request body for `POST /api/processes/:id/note` — retarget the note an
 * existing Notes chat operates on. The server rewrites `metadata.notePath` /
 * `metadata.noteTitle`, which is what follow-up turns read when they snapshot
 * the note for the inline diff, so the diff lands on the note the user is
 * actually looking at.
 */
export interface SetProcessNoteRequest {
  /** Notes-root-relative path, forward slashes, no `..` traversal. */
  notePath: string;
  /** Display title; defaults server-side to the file name when omitted. */
  noteTitle?: string;
}

export interface SetProcessNoteResponse {
  notePath: string;
  noteTitle: string;
}

export interface NoteChatAttachmentPayload {
  name: string;
  mimeType: string;
  size: number;
  dataUrl: string;
}

export interface CreateNoteChatRequest {
  prompt: string;
  notePath?: string | null;
  noteTitle?: string;
  mode?: NoteChatMode;
  model?: string | null;
  skills?: string[];
  attachments?: NoteChatAttachmentPayload[];
  lensChat?: InheritedLensChatMode;
  /**
   * Declared Notes chat scope, forwarded to `context.noteChat.scope`. When
   * `per-workspace`, the server must not create a per-note binding even though a
   * {@link notePath} is present for prompt context; when `per-section`, it binds
   * the note's nearest parent folder instead of the note. Omitted → legacy
   * per-note binding. Only travels with the note context, so it is a no-op
   * without {@link notePath}.
   */
  scope?: NoteChatScope;
  /**
   * Concrete AI provider override for the chat task. Mutually exclusive with
   * {@link autoProviderRouting}; omit both to use the server default provider.
   */
  provider?: ChatProvider;
  /** Per-turn reasoning-effort override, matching the shared initial composer. */
  reasoningEffort?: ReasoningEffort;
  /** Response style for the chat, matching the shared initial composer. */
  chatStyle?: ChatStyle;
  /**
   * Effort-tier key. Carried on the top-level task `config` (not the payload),
   * exactly like the shared composer, so enqueue seeds the tier model + effort.
   */
  effortTier?: EffortTierKey;
  /** Workspace root used as the task working directory, when available. */
  workingDirectory?: string;
  /**
   * Auto-provider routing intent. When true, the request emits
   * `context.autoProviderRouting = { requested: true }` so the server resolves the
   * provider at enqueue time. Mutually exclusive with a concrete {@link provider}.
   */
  autoProviderRouting?: boolean;
  /**
   * Safe, generic composer context merged into the chat payload context. Notes-owned
   * reserved keys (`noteChat`, `lensChat`, `skills`) always win reserved-key
   * collisions, so a caller cannot override or drop the note binding or Lens metadata.
   */
  context?: Record<string, unknown>;
}

export type CreateNoteChatResponse = EnqueueTaskResponse;

export interface NoteEditSnapshot {
  editId: string;
  notePath: string;
  preEditContent: string;
  postEditContent?: string;
  timestamp: string;
  turnIndex: number;
  tooLarge?: boolean;
}
