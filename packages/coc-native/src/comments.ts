/**
 * Comments, for the parts of coc that work on them beside coc-server, whose
 * CommentService stores and answers them (`rust/core/src/comments`):
 *
 * - {@link PageCommentStore}: what Node asks of a chat's web page comments;
 * - {@link enqueueCommentResolution}: the chat of "Resolve with AI".
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import { internalChannel } from './internal-channel';

/** The slice of the addon this capability needs. */
export type NativeCommentsAddon = Pick<typeof Bindings, 'commentResolutionTaskInputJson'>;

/** Required comments capability; a missing or stale addon is a hard error. */
export function loadNativeComments(): NativeCommentsAddon {
    const addon = loadNativeAddon() as Partial<NativeCommentsAddon> | null;
    if (typeof addon?.commentResolutionTaskInputJson === 'function') return addon as NativeCommentsAddon;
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

/** Where web page comments are, in a workspace's folder. */
export const PAGE_COMMENTS_DIR = 'page-comments';

/** The message that takes a chat its open page comments, as coc-server prepared it. */
export interface PageCommentMessage {
    content: string;
    attachments: Array<{ name: string; mimeType: string; size: number; dataUrl: string }>;
}

/** The web page comments in coc-server. Without it a call fails with `unavailable`. */
export class PageCommentStore {
    constructor(private readonly dataDir: string) {}

    /** Tell coc-server where the comments are; it answers CommentService calls about them from then on. */
    async open(): Promise<void> {
        await internalChannel().call('comments', 'open', { dataDir: this.dataDir });
    }

    /** The chat was deleted. */
    async deleteChat(wsId: string, processId: string): Promise<void> {
        await this.#call('deleteChat', { ws: wsId, chat: processId });
    }

    /** The agent's `reply_page_comment` with the model's `args`; answers the tool's result. */
    agentReply(wsId: string, processId: string, args: unknown, nowMs = Date.now()): Promise<{ success: boolean; [key: string]: unknown }> {
        return this.#call('agentReply', { ws: wsId, chat: processId, args, nowMs });
    }

    async #call<T>(op: string, input: Record<string, unknown>): Promise<T> {
        return JSON.parse(await internalChannel().call<string>('comments', op, { dataDir: this.dataDir, args: JSON.stringify(input) })) as T;
    }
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
