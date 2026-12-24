/**
 * "Resolve with AI" prompts for comments, rendered natively
 * (`rust/core/src/comment_resolution.rs`). Was the renderers of coc's
 * `server/comments/comment-resolution.ts`; the per-kind adapters that build
 * {@link ResolveCommentItem}s and the enqueue are in `./comments`.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';

/** A comment ready to be written into a resolve prompt. */
export interface ResolveCommentItem {
    /** The id the model passes to `resolve_comment`. */
    id: string;
    /** Where the comment sits, e.g. `Line 12`, `Diff line 3`, `Whole file`. */
    location?: string;
    selectedText?: string;
    contextBefore?: string;
    contextAfter?: string;
    comment: string;
    author?: string;
    category?: string;
    tags?: string[];
    previousAiResponse?: string;
    replies: Array<{ author?: string; text: string }>;
    /** Sort key within its file; lower first. */
    order: number;
}

/** The slice of the addon this capability needs. */
export interface NativeCommentResolutionAddon {
    buildDocumentResolvePrompt: typeof Bindings.buildDocumentResolvePrompt;
    buildDiffResolvePrompt: typeof Bindings.buildDiffResolvePrompt;
}

function isCommentResolutionAddon(addon: unknown): addon is NativeCommentResolutionAddon {
    const candidate = addon as Partial<NativeCommentResolutionAddon> | null;
    return typeof candidate?.buildDocumentResolvePrompt === 'function'
        && typeof candidate.buildDiffResolvePrompt === 'function';
}

let cached: NativeCommentResolutionAddon | undefined;

/** Required comment resolution capability; a missing or stale addon is a hard error. */
export function loadNativeCommentResolution(): NativeCommentResolutionAddon {
    if (cached) return cached;
    const addon = loadNativeAddon();
    if (isCommentResolutionAddon(addon)) return (cached = addon);
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the comment resolution capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/** Revise one document; the model outputs the whole revised document. Items sort by `order`. */
export function buildDocumentResolvePrompt(input: {
    displayPath: string;
    absolutePath?: string;
    documentContent?: string;
    items: ResolveCommentItem[];
    userContext?: string;
}): string {
    return loadNativeCommentResolution().buildDocumentResolvePrompt(
        input.displayPath, input.absolutePath, input.documentContent, input.items, input.userContext,
    );
}

/**
 * Address comments on code changes across files. Returns `''` when no file
 * has a comment.
 */
export function buildDiffResolvePrompt(input: {
    files: Array<{ filePath: string; items: ResolveCommentItem[] }>;
    oldRef: string;
    newRef: string;
    userContext?: string;
}): string {
    return loadNativeCommentResolution().buildDiffResolvePrompt(input.files, input.oldRef, input.newRef, input.userContext);
}
