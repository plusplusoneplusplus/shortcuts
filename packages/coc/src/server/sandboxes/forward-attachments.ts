/**
 * Carry this server's chat attachments to a remote sandbox's first message,
 * which can't read the upload paths its prompt names. Native (coc-native's
 * `rust/core/src/sandboxes/attachments.rs`).
 */

import * as os from 'os';
import { runSandboxOpSync } from '@plusplusoneplusplus/coc-native';
import type { AttachmentPayload } from '../core/attachment-utils';
import { MAX_ATTACHMENT_SIZE } from '../core/attachment-utils';

/** This server's temp dir, as written and resolved (macOS `/var` vs `/private/var`). */
export function attachmentTempRoots(tmpDir: string = os.tmpdir()): string[] {
    return runSandboxOpSync('attachments.roots', { tmpDir });
}

/**
 * Paths in `content` that name a file directly inside one of this server's
 * `coc-attach-*` upload folders, in order of first appearance, without duplicates.
 */
export function findLocalAttachmentPaths(content: string, roots: string[] = attachmentTempRoots()): string[] {
    return runSandboxOpSync('attachments.find', { content, roots });
}

export type AttachmentOmissions = Partial<Record<'missing' | 'too-large' | 'unreadable' | 'not-file' | 'limit', number>>;

export interface ForwardedAttachments {
    /** The prompt with each forwarded path replaced by its file name. */
    content: string;
    /** Wire attachments for `payload.attachments`; empty when nothing was readable. */
    attachments: AttachmentPayload[];
    /** Counts only: diagnostics never expose local paths, filenames or filesystem errors. */
    omissions: AttachmentOmissions;
}

export function attachmentOmissionWarning(omissions: AttachmentOmissions): string | undefined {
    return runSandboxOpSync('attachments.warning', omissions);
}

/** Callers resolve required chat-owned image ids before preparing optional file delivery. */
export function prepareFirstMessageAttachments(
    content: string,
    sources: { paths?: readonly string[]; images: readonly AttachmentPayload[]; attachments?: readonly AttachmentPayload[] },
): ForwardedAttachments {
    const forwarded = forwardLocalAttachments(content, sources.paths ?? []);
    return { ...forwarded, attachments: [...forwarded.attachments, ...sources.images, ...(sources.attachments ?? [])] };
}

/**
 * Read the given local attachment files and rewrite `content` to name them.
 * Files that are gone, too large or unreadable are skipped and their paths
 * left as written.
 */
export function forwardLocalAttachments(content: string, paths: readonly string[]): ForwardedAttachments {
    return runSandboxOpSync('attachments.forward', { content, paths, maxSize: MAX_ATTACHMENT_SIZE });
}
