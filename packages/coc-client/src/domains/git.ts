/**
 * Diff-comment request shapes shared by the comments domain. Git itself is
 * served by GitService (see coc-api's `createGitFacade`); there is no REST git client.
 */

export interface GitDiffCommentListQuery {
  oldRef?: string;
  newRef?: string;
}

export interface GitDiffCommentCountsQuery extends GitDiffCommentListQuery {
  status?: string | string[];
}

export interface GitDiffCommentTotalsQuery {
  commits: string[];
  status?: string | string[];
}

export interface GitCreateDiffCommentRequest {
  context: unknown;
  /** `'file'` creates a whole-file comment; it then has no selection. */
  scope?: 'file';
  selection?: unknown;
  selectedText: string;
  comment: string;
  status?: string;
  author?: string;
  tags?: string[];
  replies?: unknown[];
  aiResponse?: string;
  category?: string;
}

export interface GitUpdateDiffCommentRequest {
  comment?: string;
  status?: string;
  category?: string;
  selection?: unknown;
}

export interface GitResolveDiffCommentsRequest {
  oldRef: string;
  newRef: string;
  filePath?: string;
  commentId?: string;
  userContext?: string;
  skills?: string[];
}
