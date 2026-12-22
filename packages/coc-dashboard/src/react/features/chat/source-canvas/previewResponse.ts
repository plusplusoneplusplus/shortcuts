/**
 * How a FileService preview (`GetFile` with `view: PREVIEW`) becomes the shared viewer's blob, keeping its file type.
 */
import { PreviewKind, type FilePreview } from '@plusplusoneplusplus/coc-api';
import type { FileBlob } from '../../../shared/file-viewer/types';
import { tr } from '../../../../i18n';

/** Bytes as base64, in chunks so large images don't overflow the argument list. */
export function base64Of(bytes: Uint8Array): string {
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    return btoa(binary);
}

/** Adapt text/image previews to the shared viewer's blob contract. */
export function toFileBlob(res: FilePreview): FileBlob {
    if (res.kind === PreviewKind.IMAGE_TOO_LARGE) {
        throw new Error(tr('chat.imageTooLargeToPreviewMax'));
    }
    if (res.kind === PreviewKind.IMAGE) {
        if (res.data.length === 0 || !res.mimeType.startsWith('image/')) {
            throw new Error(tr('chat.invalidImagePreview'));
        }
        return { content: base64Of(res.data), encoding: 'base64', mimeType: res.mimeType };
    }
    return {
        content: extractContent(res),
        encoding: 'utf-8',
        mimeType: 'text/plain',
        language: res.language,
    };
}

/** The full text of a preview: its whole content when read with lines 0, else its lines. */
export function extractContent(res: FilePreview): string {
    return res.content ?? res.lines.join('\n');
}
