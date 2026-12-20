/** Dashboard editor contracts generated from Rust; runtime helpers stay browser-safe. */
import type { MarkdownComment, CommentsSettings, CommentsConfig } from './generated-types';
export type {
    CommentStatus, CommentType, CommentSelection, CommentAnchor, MermaidContext,
    MarkdownComment, DiffCommentSelection, DiffCommentContext, DiffCommentReply, DiffComment,
    CommentsSettings, CommentsConfig,
} from './generated-types';

export function isUserComment(comment: MarkdownComment): boolean {
    return !comment.type || comment.type === 'user';
}

export const DEFAULT_COMMENTS_SETTINGS: CommentsSettings = {
    showResolved: true,
    highlightColor: 'rgba(255, 235, 59, 0.3)',
    resolvedHighlightColor: 'rgba(76, 175, 80, 0.2)',
    aiSuggestionHighlightColor: 'rgba(33, 150, 243, 0.3)',
    aiClarificationHighlightColor: 'rgba(156, 39, 176, 0.3)',
    aiCritiqueHighlightColor: 'rgba(255, 152, 0, 0.3)',
    aiQuestionHighlightColor: 'rgba(0, 188, 212, 0.3)'
};

export const DEFAULT_COMMENTS_CONFIG: CommentsConfig = {
    version: 1,
    comments: [],
    settings: DEFAULT_COMMENTS_SETTINGS
};
