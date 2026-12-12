import type {
  AddTaskCommentReplyRequest,
  AskTaskCommentAIRequest,
  CreateTaskCommentRequest,
  GitDiffComment,
  ResolveTaskCommentsRequest,
  TaskComment,
  TaskCommentReply,
  UpdateTaskCommentRequest,
} from '../contracts';
import type { CocRequestOptions, RequestAdapter } from '../types';
import { encodePathSegment } from '../url';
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
 * by their diff storage key.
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
}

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

function commentsPath(workspaceId: string, suffix = ''): string {
  return `/workspaces/${encodePathSegment(workspaceId)}/comments${suffix}`;
}

function statusParam(value?: string | string[]): string | undefined {
  return Array.isArray(value) ? value.join(',') : value;
}

/** Client for `/api/workspaces/:ws/comments`, the one route for every comment kind. */
export class CommentsClient {
  constructor(private readonly transport: RequestAdapter) {}

  private item(workspaceId: string, commentId: string, suffix = ''): string {
    return commentsPath(workspaceId, `/${encodePathSegment(commentId)}${suffix}`);
  }

  /** Comments on one target. */
  async list<K extends CommentKind>(workspaceId: string, kind: K, key: string): Promise<CommentOf<K>[]> {
    const response = await this.transport.request<{ comments?: CommentOf<K>[] }>(commentsPath(workspaceId), { query: { kind, key } });
    return response.comments ?? [];
  }

  /** Every diff comment in the workspace, optionally limited to one ref range. */
  async listAll(workspaceId: string, kind: 'diff', query?: GitDiffCommentListQuery): Promise<GitDiffComment[]> {
    const response = await this.transport.request<{ comments?: GitDiffComment[] }>(commentsPath(workspaceId), {
      query: { kind, oldRef: query?.oldRef, newRef: query?.newRef },
    });
    return response.comments ?? [];
  }

  async get<K extends CommentKind>(workspaceId: string, kind: K, key: string, commentId: string): Promise<CommentOf<K>> {
    const response = await this.transport.request<{ comment: CommentOf<K> }>(this.item(workspaceId, commentId), { query: { kind, key } });
    return response.comment;
  }

  /** Create a comment. File comments need the task `key`; diff comments pass no key (the target is the body's `context`). */
  async create<K extends CommentKind>(workspaceId: string, kind: K, key: string | undefined, request: CommentKinds[K]['create']): Promise<CommentOf<K>> {
    const response = await this.transport.request<{ comment: CommentOf<K> }>(commentsPath(workspaceId), {
      method: 'POST', query: { kind, key }, body: { ...request },
    });
    return response.comment;
  }

  async update<K extends CommentKind>(workspaceId: string, kind: K, key: string, commentId: string, request: CommentKinds[K]['update']): Promise<CommentOf<K>> {
    const response = await this.transport.request<{ comment: CommentOf<K> }>(this.item(workspaceId, commentId), {
      method: 'PATCH', query: { kind, key }, body: { ...request },
    });
    return response.comment;
  }

  delete(workspaceId: string, kind: CommentKind, key: string, commentId: string): Promise<void> {
    return this.transport.request<void>(this.item(workspaceId, commentId), { method: 'DELETE', query: { kind, key } });
  }

  async addReply(workspaceId: string, kind: CommentKind, key: string, commentId: string, request: AddTaskCommentReplyRequest): Promise<TaskCommentReply> {
    const response = await this.transport.request<{ reply: TaskCommentReply }>(this.item(workspaceId, commentId, '/replies'), {
      method: 'POST', query: { kind, key }, body: { ...request },
    });
    return response.reply;
  }

  /** Ask AI about one comment (Clarify, Go Deeper, custom question); the answer is added as a reply. */
  askAI(workspaceId: string, kind: CommentKind, key: string, commentId: string, request: AskTaskCommentAIRequest = {}): Promise<AskCommentAIResponse> {
    return this.transport.request<AskCommentAIResponse>(this.item(workspaceId, commentId, '/ask-ai'), {
      method: 'POST', query: { kind, key }, body: { ...request },
    });
  }

  /**
   * Start a Resolve with AI chat. File comments need the task `key`; diff
   * comments name their range in the request body and pass no key.
   */
  resolve<K extends CommentKind>(workspaceId: string, kind: K, key: string | undefined, request: CommentKinds[K]['resolve']): Promise<ResolveCommentsResponse> {
    return this.transport.request<ResolveCommentsResponse>(commentsPath(workspaceId, '/resolve'), {
      method: 'POST', query: { kind, key }, body: { ...request },
    });
  }

  /** Comment counts per target (file: per task path; diff: per file path in a ref range). */
  async counts<K extends CommentKind>(workspaceId: string, kind: K, query?: CommentKinds[K]['counts']): Promise<Record<string, number>> {
    const q = query as GitDiffCommentCountsQuery | undefined;
    const options: CocRequestOptions = {
      query: { kind, oldRef: q?.oldRef, newRef: q?.newRef, status: statusParam(q?.status) },
    };
    const response = await this.transport.request<{ counts?: Record<string, number> }>(commentsPath(workspaceId, '/counts'), options);
    return response.counts ?? {};
  }

  /** Diff comment totals per commit. */
  async totals(workspaceId: string, kind: 'diff', query: GitDiffCommentTotalsQuery): Promise<Record<string, number>> {
    const response = await this.transport.request<{ totals?: Record<string, number> }>(commentsPath(workspaceId, '/totals'), {
      query: { kind, commits: query.commits.join(','), status: statusParam(query.status) },
    });
    return response.totals ?? {};
  }
}
