import type {
  AddTaskCommentReplyRequest,
  AskTaskCommentAIRequest,
  CanvasComment,
  CreateCanvasCommentRequest,
  CreateNoteCommentRequest,
  CreatePageCommentRequest,
  CreateTaskCommentRequest,
  GitDiffComment,
  NoteComment,
  PageComment,
  ResolveNoteCommentsRequest,
  ResolveTaskCommentsRequest,
  SendPageCommentsRequest,
  TaskComment,
  TaskCommentReply,
  UpdateCanvasCommentRequest,
  UpdateNoteCommentRequest,
  UpdatePageCommentRequest,
  UpdateTaskCommentRequest,
} from '../contracts';
import type {
  GitCreateDiffCommentRequest,
  GitDiffCommentCountsQuery,
  GitDiffCommentListQuery,
  GitDiffCommentTotalsQuery,
  GitResolveDiffCommentsRequest,
  GitUpdateDiffCommentRequest,
} from './git';

/**
 * Per-kind shapes for the shared comment route. A comment target is
 * `(kind, key)`: `file` comments are keyed by task file path, `diff` comments
 * by their diff storage key, `note` comments by note path (plus an optional
 * notes `root`, see {@link CommentKey}), `artifact` comments by artifact or
 * canvas record id, `page` comments (web pages in CoC's browser) by the
 * process id of the chat they belong to.
 */
export interface CommentKinds {
  file: {
    comment: TaskComment;
    create: CreateTaskCommentRequest;
    update: UpdateTaskCommentRequest;
    resolve: ResolveTaskCommentsRequest;
    counts: undefined;
  };
  diff: {
    comment: GitDiffComment;
    create: GitCreateDiffCommentRequest;
    update: GitUpdateDiffCommentRequest;
    resolve: GitResolveDiffCommentsRequest;
    counts: GitDiffCommentCountsQuery | undefined;
  };
  note: {
    comment: NoteComment;
    create: CreateNoteCommentRequest;
    update: UpdateNoteCommentRequest;
    resolve: ResolveNoteCommentsRequest;
    counts: never;
  };
  /** Artifact and canvas records, keyed by record id. Sent to the AI through the owning chat, so no resolve. */
  artifact: {
    comment: CanvasComment;
    create: CreateCanvasCommentRequest;
    update: UpdateCanvasCommentRequest;
    resolve: never;
    counts: never;
  };
  /** Web pages in CoC's browser, keyed by chat. Resolve sends the open comments to that chat. */
  page: {
    comment: PageComment;
    create: CreatePageCommentRequest;
    update: UpdatePageCommentRequest;
    resolve: SendPageCommentsRequest;
    counts: never;
  };
}

/** A target key, or a note path with the notes root it lives in. */
export type CommentKey = string | { key: string; root?: string };

export type CommentKind = keyof CommentKinds;
export type CommentOf<K extends CommentKind> = CommentKinds[K]['comment'];

export interface AskCommentAIResponse {
  aiResponse: string;
  reply?: TaskCommentReply;
}

export interface ResolveCommentsResponse {
  taskId: string;
  totalCount?: number;
}

/**
 * Comment calls in their REST-era shapes (raw comment ids, ISO times, replies
 * inline). The server serves comments only over CommentService; the dashboard
 * implements this over it (`api/comments.ts`).
 */
export interface CommentsApi {
  /** Comments on one target. */
  list<K extends CommentKind>(workspaceId: string, kind: K, key: CommentKey): Promise<CommentOf<K>[]>;
  /** Every diff comment in the workspace, optionally limited to one ref range. */
  listAll(workspaceId: string, kind: 'diff', query?: GitDiffCommentListQuery): Promise<GitDiffComment[]>;
  get<K extends CommentKind>(workspaceId: string, kind: K, key: CommentKey, commentId: string): Promise<CommentOf<K>>;
  /** Create a comment. File and note comments need a `key`; diff comments pass no key (the target is the body's `context`). */
  create<K extends CommentKind>(workspaceId: string, kind: K, key: CommentKey | undefined, request: CommentKinds[K]['create']): Promise<CommentOf<K>>;
  update<K extends CommentKind>(workspaceId: string, kind: K, key: CommentKey, commentId: string, request: CommentKinds[K]['update']): Promise<CommentOf<K>>;
  delete(workspaceId: string, kind: CommentKind, key: CommentKey, commentId: string): Promise<void>;
  addReply(workspaceId: string, kind: CommentKind, key: CommentKey, commentId: string, request: AddTaskCommentReplyRequest): Promise<TaskCommentReply>;
  /** Edit a reply's text. */
  updateReply(workspaceId: string, kind: CommentKind, key: CommentKey, commentId: string, replyId: string, text: string): Promise<TaskCommentReply>;
  deleteReply(workspaceId: string, kind: CommentKind, key: CommentKey, commentId: string, replyId: string): Promise<void>;
  /** Ask AI about one comment (Clarify, Go Deeper, custom question); the answer is added as a reply. */
  askAI(workspaceId: string, kind: CommentKind, key: CommentKey, commentId: string, request?: AskTaskCommentAIRequest): Promise<AskCommentAIResponse>;
  /** Start a Resolve with AI chat. File and note comments need a `key`; diff comments name their range in the request and pass no key. */
  resolve<K extends CommentKind>(workspaceId: string, kind: K, key: CommentKey | undefined, request: CommentKinds[K]['resolve']): Promise<ResolveCommentsResponse>;
  /** Comment counts per target (file: per task path; diff: per file path in a ref range). */
  counts<K extends CommentKind>(workspaceId: string, kind: K, query?: CommentKinds[K]['counts']): Promise<Record<string, number>>;
  /** Diff comment totals per commit. */
  totals(workspaceId: string, kind: 'diff', query: GitDiffCommentTotalsQuery): Promise<Record<string, number>>;
}
