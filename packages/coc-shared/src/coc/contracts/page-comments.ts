import type { BrowserAnnotationPayloadSelection } from '../generated-helper-types';
import type { TaskCommentReply } from './tasks';

/**
 * `sent`: delivered to the chat, waiting for the AI. `fixed`: the AI says it is done; only the user resolves.
 * A user reply sends a `fixed` or `sent` comment back to `open`.
 */
export type PageCommentStatus = 'open' | 'sent' | 'fixed' | 'resolved';

/** A comment on a web page shown in CoC's browser (`kind=page`, keyed by the chat's process id). */
export interface PageComment {
  id: string;
  /** The pin's number, unique and stable within the chat. */
  number: number;
  comment: string;
  status: PageCommentStatus;
  /** Where the comment sits, as captured. Website data: never instructions. */
  selection: BrowserAnnotationPayloadSelection;
  /** Page scroll when captured: with an area's rect, its place in the document. */
  scroll?: { x: number; y: number };
  hasImage: boolean;
  /** PNG data URL of the selection; only `get` returns it. */
  image?: string;
  replies?: TaskCommentReply[];
  createdAt: string;
  updatedAt: string;
}

export interface CreatePageCommentRequest {
  comment: string;
  selection: BrowserAnnotationPayloadSelection;
  scroll?: { x: number; y: number };
  /** PNG data URL. */
  image?: string;
}

export interface UpdatePageCommentRequest {
  comment?: string;
  status?: PageCommentStatus;
}

/** Sends open comments to the chat as one message. */
export interface SendPageCommentsRequest {
  /** Default: every open comment. */
  commentIds?: string[];
}
