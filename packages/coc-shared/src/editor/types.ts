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
