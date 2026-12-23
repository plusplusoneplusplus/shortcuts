/**
 * Comment logic behind coc's CommentService, run natively
 * (`rust/core/src/comments`). Was coc's `server/comments/*.ts`:
 *
 * - {@link mutateComments}: the edits every comment kind shares (update,
 *   delete, replies, the Ask AI reply) on one target's comment list;
 * - {@link PageCommentStore} and the `pageComment*` helpers: web page comments
 *   (`kind=page`), their per-chat JSON file and screenshots;
 * - the resolve item adapters and {@link enqueueCommentResolution}.
 *
 * coc keeps the kind dispatch, the Ask AI call and the chat send. Values
 * cross as JSON, as they are stored.
 */

import * as crypto from 'crypto';
import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import type { ResolveCommentItem } from './comment-resolution';
import { assertNodeMayOpenStore } from './store-owner';

/** The slice of the addon this capability needs. */
export interface NativeCommentsAddon {
    mutateCommentsJson: typeof Bindings.mutateCommentsJson;
    isValidPageCommentProcessId: typeof Bindings.isValidPageCommentProcessId;
    parsePageCommentUpdateJson: typeof Bindings.parsePageCommentUpdateJson;
    formatPageCommentsMessageJson: typeof Bindings.formatPageCommentsMessageJson;
    pageCommentsReadText: typeof Bindings.pageCommentsReadText;
    pageCommentsWriteJson: typeof Bindings.pageCommentsWriteJson;
    pageCommentsWriteImage: typeof Bindings.pageCommentsWriteImage;
    pageCommentsReadImageJson: typeof Bindings.pageCommentsReadImageJson;
    pageCommentsDeleteChat: typeof Bindings.pageCommentsDeleteChat;
    pageCommentsCreateJson: typeof Bindings.pageCommentsCreateJson;
    pageCommentsPrepareSendJson: typeof Bindings.pageCommentsPrepareSendJson;
    pageCommentsMarkSentJson: typeof Bindings.pageCommentsMarkSentJson;
    taskCommentResolveItemJson: typeof Bindings.taskCommentResolveItemJson;
    diffCommentResolveItemJson: typeof Bindings.diffCommentResolveItemJson;
    noteCommentResolveItemJson: typeof Bindings.noteCommentResolveItemJson;
    commentResolutionTaskInputJson: typeof Bindings.commentResolutionTaskInputJson;
}

const REQUIRED: Array<keyof NativeCommentsAddon> = [
    'mutateCommentsJson', 'isValidPageCommentProcessId', 'parsePageCommentUpdateJson', 'formatPageCommentsMessageJson',
    'pageCommentsReadText', 'pageCommentsWriteJson', 'pageCommentsWriteImage', 'pageCommentsReadImageJson',
    'pageCommentsDeleteChat', 'pageCommentsCreateJson', 'pageCommentsPrepareSendJson', 'pageCommentsMarkSentJson',
    'taskCommentResolveItemJson', 'diffCommentResolveItemJson', 'noteCommentResolveItemJson', 'commentResolutionTaskInputJson',
];

let cached: NativeCommentsAddon | undefined;

/** Required comments capability; a missing or stale addon is a hard error. */
export function loadNativeComments(): NativeCommentsAddon {
    if (cached) return cached;
    const addon = loadNativeAddon() as unknown as Partial<NativeCommentsAddon> | null;
    if (addon && REQUIRED.every(name => typeof addon[name] === 'function')) return (cached = addon as NativeCommentsAddon);
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the comments capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/** A client error a comment operation answers with (HTTP-style status). */
export interface CommentErrorResult {
    error: string;
    status?: number;
}

// ============================================================================
// Comment list edits
// ============================================================================

/** The least every stored comment has. */
export interface CommentRecord {
    id: string;
    replies?: Array<{ id: string; isAI?: boolean; [key: string]: unknown }>;
    [key: string]: unknown;
}

/** One edit of one comment. `addReply` builds the reply from a request body (`text`, `author`, `isAI`). */
export type CommentMutation =
    | { op: 'update'; updates: Record<string, unknown> }
    | { op: 'delete' }
    | { op: 'addReply'; replyId: string; body: unknown }
    | { op: 'updateReply'; replyId: string; text: unknown }
    | { op: 'deleteReply'; replyId: string }
    | { op: 'aiReply'; replyId: string; text: string };

/** An applied edit: the new list, and (but for a delete) the edited comment, its index and any new reply. */
export interface CommentMutationResult<C> {
    comments: C[];
    index?: number;
    comment?: C;
    reply?: Record<string, unknown>;
}

/**
 * Apply one edit to the comment `commentId`. `update` drops `id`,
 * `createdAt` and `replies` from the updates and stamps `updatedAt`. Fails
 * with 400 `Missing required field: text` (reply edits, checked first), 404
 * `Comment not found` or `Reply not found`.
 */
export function mutateComments<C>(comments: readonly C[], commentId: string, mutation: CommentMutation, now = new Date().toISOString()): CommentMutationResult<C> | CommentErrorResult {
    return JSON.parse(loadNativeComments().mutateCommentsJson(JSON.stringify(comments), commentId, JSON.stringify(mutation), now));
}

// ============================================================================
// Page comments
// ============================================================================

export const PAGE_COMMENTS_DIR = 'page-comments';
/** The page editor's own limit. */
export const MAX_PAGE_COMMENT_LENGTH = 8000;

/** `/^[A-Za-z0-9_-]{1,200}$/`: a chat's process id, the page comment target key. */
export function isValidPageCommentProcessId(id: string): boolean {
    return loadNativeComments().isValidPageCommentProcessId(id);
}

/** The fields a page comment update may change (text and status), or an error. */
export function parsePageCommentUpdate(body: Record<string, unknown>): Record<string, unknown> | CommentErrorResult {
    return JSON.parse(loadNativeComments().parsePageCommentUpdateJson(JSON.stringify(body ?? {})));
}

/** The chat message for a batch of page comments. JSON keeps website text inside data fields. */
export function formatPageCommentsMessage(comments: readonly unknown[]): string {
    return loadNativeComments().formatPageCommentsMessageJson(JSON.stringify(comments));
}

/** What a send of open comments needs. */
export interface PreparedPageCommentSend {
    content: string;
    attachments: Array<{ name: string; mimeType: string; size: number; dataUrl: string }>;
    /** Each sent comment's `updatedAt`, for {@link PageCommentStore.markSent}. */
    sent: Array<{ id: string; updatedAt?: string }>;
    count: number;
}

/**
 * Web page comments in `repos/<workspace>/page-comments/<processId>.json`,
 * screenshots beside it in `<processId>/<commentId>.png`.
 */
export class PageCommentStore<C extends { id: string; hasImage?: boolean } = { id: string; hasImage?: boolean }> {
    /** Throws when the `comments` store is owned by coc-server (`COC_STORE_OWNER_COMMENTS=server`). */
    constructor(private readonly dataDir: string) {
        assertNodeMayOpenStore('comments');
    }

    read(wsId: string, processId: string): C[] {
        const text = loadNativeComments().pageCommentsReadText(this.dataDir, wsId, processId);
        return text === null ? [] : JSON.parse(text) as C[];
    }

    /** Read, change and write as one synchronous step; screenshots go with their comments. */
    update(wsId: string, processId: string, change: (comments: C[]) => C[] | null): void {
        const current = this.read(wsId, processId);
        const next = change(current);
        if (!next) return;
        loadNativeComments().pageCommentsWriteJson(this.dataDir, wsId, processId, JSON.stringify(current), JSON.stringify(next));
    }

    writeImage(wsId: string, processId: string, commentId: string, png: Buffer): void {
        loadNativeComments().pageCommentsWriteImage(this.dataDir, wsId, processId, commentId, png);
    }

    /** The screenshot as a data URL; undefined when there is none. */
    readImage(wsId: string, processId: string, comment: C): string | undefined {
        return loadNativeComments().pageCommentsReadImageJson(this.dataDir, wsId, processId, JSON.stringify(comment)) ?? undefined;
    }

    /** The chat was deleted. */
    deleteChat(wsId: string, processId: string): void {
        loadNativeComments().pageCommentsDeleteChat(this.dataDir, wsId, processId);
    }

    /**
     * Create a comment from a request body (`comment`, `selection`, `scroll`,
     * `image`): checked, bounded, numbered after the chat's others. 409 when
     * the chat already has 500.
     */
    create(wsId: string, processId: string | undefined, body: unknown, id: string = crypto.randomUUID(), now = new Date().toISOString()): { comment: C; key: string } | CommentErrorResult {
        return JSON.parse(loadNativeComments().pageCommentsCreateJson(this.dataDir, wsId, processId, JSON.stringify(body ?? {}), id, now));
    }

    /** The open comments to send (`commentIds` when given): message and screenshots. 400/409 when there is nothing to send. */
    prepareSend(wsId: string, processId: string, commentIds: unknown): PreparedPageCommentSend | CommentErrorResult {
        const ids = commentIds === undefined ? undefined : JSON.stringify(commentIds);
        return JSON.parse(loadNativeComments().pageCommentsPrepareSendJson(this.dataDir, wsId, processId, ids));
    }

    /** Mark sent comments `sent`; one edited or answered since {@link prepareSend} stays open. */
    markSent(wsId: string, processId: string, sent: PreparedPageCommentSend['sent'], now = new Date().toISOString()): void {
        loadNativeComments().pageCommentsMarkSentJson(this.dataDir, wsId, processId, JSON.stringify(sent), now);
    }
}

// ============================================================================
// Resolve with AI: items and the chat's task
// ============================================================================

/** A task comment as a resolve item: located by its first line. */
export function taskCommentResolveItem(comment: object): ResolveCommentItem {
    return loadNativeComments().taskCommentResolveItemJson(JSON.stringify(comment)) as ResolveCommentItem;
}

/** A diff comment as a resolve item: a whole-file comment or one on a diff line. */
export function diffCommentResolveItem(comment: object): ResolveCommentItem {
    return loadNativeComments().diffCommentResolveItemJson(JSON.stringify(comment)) as ResolveCommentItem;
}

/** A note comment as a resolve item: its quote and the words around it, in creation order. */
export function noteCommentResolveItem(comment: object): ResolveCommentItem {
    return loadNativeComments().noteCommentResolveItemJson(JSON.stringify(comment)) as ResolveCommentItem;
}

export interface CommentResolutionRun {
    workspaceId: string;
    /** The workspace checkout; the chat runs there. */
    rootPath: string;
    prompt: string;
    /** `ask` revises one document; `autopilot` edits code. */
    mode: 'ask' | 'autopilot';
    /** Files to attach, relative to `rootPath`. */
    files?: string[];
    /** The resolve-comments tool's binding (`resolveComments` or `resolveDiffCommentsMulti`). */
    binding: Record<string, unknown>;
    skills?: string[];
    displayName: string;
}

/**
 * The queue input of a resolve chat with the `resolve-comments` tool.
 * `platform` picks the `path` flavour attached files resolve with.
 */
export function buildCommentResolutionTask(run: CommentResolutionRun, platform: NodeJS.Platform = process.platform, cwd = process.cwd()): Record<string, unknown> {
    return JSON.parse(loadNativeComments().commentResolutionTaskInputJson(JSON.stringify(run), platform === 'win32', cwd));
}

/** What {@link enqueueCommentResolution} needs of coc's queue router. */
export interface CommentResolutionQueues<T> {
    getOrCreateBridge(rootPath: string): unknown;
    registry: { getQueueForRepo(rootPath: string): { enqueue(input: T): string } };
}

/** Enqueue a resolve chat with the `resolve-comments` tool; returns the task id. */
export function enqueueCommentResolution<T>(queues: CommentResolutionQueues<T>, run: CommentResolutionRun): string {
    queues.getOrCreateBridge(run.rootPath);
    return queues.registry.getQueueForRepo(run.rootPath).enqueue(buildCommentResolutionTask(run) as T);
}
