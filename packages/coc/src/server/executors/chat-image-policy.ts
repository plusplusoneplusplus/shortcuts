/**
 * The chat image checks that stay in coc: the WSL transport check and the
 * revalidation of connector image files (they stream through
 * `downloadInboundImage`), plus the logging around the temp-folder cleanup.
 * The failure texts, the image filter, the Copilot vision check and the
 * cleanup itself run natively (coc-native `executor-policies`).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
    CHAT_IMAGE_FAILURE_TEXT,
    cleanupChatImageTempDir,
    downloadInboundImage,
    getChatImageAttachments,
    MAX_ATTACHMENT_SIZE,
    parseDataUrl,
    resolveWorkspaceExecutionContext,
    translatePathForExecution,
} from '@plusplusoneplusplus/coc-native';
import { getRepoDataPath } from '../paths';
import type { Attachment } from '../../agents';
import { getLogger, LogCategory } from '@plusplusoneplusplus/coc-core';
import type { ChatProvider } from '../tasks/task-types';

/**
 * Keep admitted image paths readable by local children after their owning turn
 * settles; the rest of the temp folder is removed natively.
 */
export function cleanupChatAttachmentTempDir(
    tempDir: string | undefined,
    attachments?: readonly Attachment[],
    images?: readonly unknown[],
): void {
    if (cleanupChatImageTempDir(tempDir, attachments, images)) {
        getLogger().warn(LogCategory.AI, '[ChatImages] Could not list temporary attachments for non-image cleanup');
    }
}

/** Check adapter transport support before calling the SDK, including resumed turns. */
export function assertChatImageTransport(
    provider: ChatProvider,
    attachments: readonly Attachment[] | undefined,
    workingDirectory?: string,
): void {
    const images = getChatImageAttachments(attachments);
    if (!images.length) return;


    const context = resolveWorkspaceExecutionContext(workingDirectory);
    if (context.kind !== 'wsl') return;
    // Native provider adapters consume host files (or inline bytes for Claude).
    // Managed uploads need not live in the repo. Still reject a foreign distro
    // before admitting a turn; adapters validate host readability before sending.
    try {
        for (const image of images) translatePathForExecution(image.path, context);
    } catch {
        throw new Error(CHAT_IMAGE_FAILURE_TEXT.wsl);
    }
}

/**
 * Revalidate admitted connector files after queue persistence or restart.
 * Without a Node server coc-server does it, with `intact` in coc-native's
 * `rust/core/src/messaging/incoming_images.rs`: change both.
 */
export async function assertIncomingImageFiles(
    attachments: unknown,
    images: unknown,
    tempDir: string | undefined,
    dataDir: string,
    workspaceId: string | undefined,
    signal?: AbortSignal,
): Promise<void> {
    // Connector preparation owns incoming-* directories. Other attachment flows
    // retain their existing document/image policy and limits.
    if (!tempDir || !path.basename(tempDir).startsWith('incoming-')) return;
    try {
        if (!workspaceId || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(workspaceId)
            || !Array.isArray(images) || !images.length || images.length > 5
            || !Array.isArray(attachments) || attachments.length !== images.length) throw new Error();
        const resolvedDataDir = path.resolve(dataDir);
        const root = getRepoDataPath(resolvedDataDir, workspaceId, 'attachments');
        // Ancestors of dataDir may be symlinks (e.g. macOS /var); nothing below it may be.
        const realTempDir = path.join(fs.realpathSync(resolvedDataDir),
            path.relative(resolvedDataDir, root), path.basename(tempDir));
        if (path.dirname(path.resolve(tempDir)) !== root
            || fs.realpathSync(tempDir) !== realTempDir) throw new Error();
        let remainingBytes = MAX_ATTACHMENT_SIZE;
        const deadline = Date.now() + 30_000;
        for (let index = 0; index < images.length; index++) {
            const image = images[index];
            // Bound base64 before decoding; the history and SDK file must agree.
            if (typeof image !== 'string' || image.length > Math.ceil(remainingBytes / 3) * 4 + 64) throw new Error();
            const parsed = parseDataUrl(image);
            const attachment = attachments[index];
            if (!parsed || !parsed.buffer.length || parsed.buffer.length > remainingBytes
                || !attachment || attachment.type !== 'file' || typeof attachment.path !== 'string'
                || path.dirname(path.resolve(attachment.path)) !== path.resolve(tempDir)
                || fs.realpathSync(attachment.path) !== path.join(realTempDir, path.basename(attachment.path))) throw new Error();
            const expectedExtension = path.extname(attachment.path).toLowerCase();
            if (expectedExtension !== `.${parsed.extension}`
                && !(parsed.extension === 'jpg' && expectedExtension === '.jpeg')) throw new Error();
            const bytes = await downloadInboundImage(parsed.mimeType,
                async () => fs.createReadStream(attachment.path),
                { maxBytes: remainingBytes, timeoutMs: deadline - Date.now(), signal });
            if (!bytes.equals(parsed.buffer)) throw new Error();
            remainingBytes -= bytes.length;
        }
    } catch {
        throw new Error(CHAT_IMAGE_FAILURE_TEXT.storage);
    }
}
