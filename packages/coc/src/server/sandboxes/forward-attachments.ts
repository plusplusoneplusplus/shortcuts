/**
 * Carry this server's chat attachments to a remote sandbox's first message.
 *
 * A project orchestrator that starts a thread on a remote server writes the
 * thread's prompt itself, and can only point at its own attachments by path:
 * the uploads it received live in this server's temp dir
 * (`<tmpdir>/coc-attach-XXXX/<name>`). Those paths mean nothing on another
 * machine, so before the first message goes to a remote sandbox each such
 * path is read here and sent along as a normal wire attachment (`dataUrl`),
 * which the remote's ChatService.CreateChat (`task`) decodes into its own temp dir. The
 * path in the prompt is replaced by the file's name.
 *
 * Only files directly inside a `coc-attach-*` folder of this server's temp
 * dir are forwarded, so a prompt can't be used to ship arbitrary local files.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { AttachmentPayload } from '../core/attachment-utils';
import { MAX_ATTACHMENT_SIZE } from '../core/attachment-utils';
import { getFileCategoryByName } from '../core/file-category';

/** Same cap as a chat message's own attachments. */
const MAX_FORWARDED = 10;

const IMAGE_MIME: Record<string, string> = {
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
    webp: 'image/webp', bmp: 'image/bmp', svg: 'image/svg+xml',
};

function escapeRegExp(s: string): string {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** This server's temp dir, as written and resolved (macOS `/var` vs `/private/var`). */
export function attachmentTempRoots(tmpDir: string = os.tmpdir()): string[] {
    const roots = [tmpDir];
    try {
        const real = fs.realpathSync(tmpDir);
        if (real !== tmpDir) roots.push(real);
    } catch { /* keep the written form */ }
    return roots.map(root => root.replace(/[\\/]+$/, ''));
}

/**
 * Paths in `content` that name a file directly inside one of this server's
 * `coc-attach-*` upload folders, in order of first appearance, without duplicates.
 */
export function findLocalAttachmentPaths(content: string, roots: string[] = attachmentTempRoots()): string[] {
    const found: string[] = [];
    for (const root of roots) {
        if (!root) continue;
        const pattern = new RegExp(`${escapeRegExp(root)}[\\\\/]coc-attach-[A-Za-z0-9_-]+[\\\\/][^\\s'"\`<>()\\[\\]{}\\\\/]+`, 'g');
        for (const match of content.matchAll(pattern)) {
            // A folder inside the upload folder is not an upload.
            if (/[\\/]/.test(content.charAt(match.index + match[0].length))) continue;
            // Prose punctuation right after a path is not part of the file name.
            const candidate = match[0].replace(/[.,;:!?]+$/, '');
            if (!found.includes(candidate)) found.push(candidate);
        }
    }
    return found;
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
    const counts = Object.entries(omissions).map(([reason, count]) => `${reason}: ${count}`);
    return counts.length ? `Optional attachments omitted (${counts.join(', ')}).` : undefined;
}

/** Callers resolve required chat-owned image ids before preparing optional file delivery. */
export function prepareFirstMessageAttachments(
    content: string,
    sources: { paths?: readonly string[]; images: readonly AttachmentPayload[]; attachments?: readonly AttachmentPayload[] },
): ForwardedAttachments {
    const forwarded = forwardLocalAttachments(content, sources.paths ?? []);
    return { ...forwarded, attachments: [...forwarded.attachments, ...sources.images, ...(sources.attachments ?? [])] };
}

function mimeTypeFor(name: string): string {
    const ext = name.split('.').pop()?.toLowerCase() ?? '';
    if (IMAGE_MIME[ext]) return IMAGE_MIME[ext];
    return getFileCategoryByName(name) === 'text' ? 'text/plain' : 'application/octet-stream';
}

/**
 * Read the given local attachment files and rewrite `content` to name them.
 * Files that are gone, too large or unreadable are skipped and their paths
 * left as written.
 */
export function forwardLocalAttachments(content: string, paths: readonly string[]): ForwardedAttachments {
    const attachments: AttachmentPayload[] = [];
    const omissions: AttachmentOmissions = {};
    const omit = (reason: keyof AttachmentOmissions) => { omissions[reason] = (omissions[reason] ?? 0) + 1; };
    let rewritten = content;
    for (const [index, filePath] of paths.entries()) {
        if (index >= MAX_FORWARDED) {omit('limit'); continue;}
        let buffer: Buffer;
        try {
            const stat = fs.statSync(filePath);
            if (!stat.isFile()) {omit('not-file'); continue;}
            if (stat.size > MAX_ATTACHMENT_SIZE) {omit('too-large'); continue;}
            buffer = fs.readFileSync(filePath);
        } catch (error) {
            omit((error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unreadable');
            continue;
        }
        const name = path.basename(filePath);
        const mimeType = mimeTypeFor(name);
        attachments.push({ name, mimeType, size: buffer.length, dataUrl: `data:${mimeType};base64,${buffer.toString('base64')}` });
        rewritten = rewritten.split(filePath).join(`${name} (attached to this message)`);
    }
    return { content: rewritten, attachments, omissions };
}
