/**
 * Single-line, markdown-stripped previews of chat messages for sidebar rows;
 * implemented in coc-native.
 */
import {
    computeMessagePreview as nativeMessagePreview,
    computeReplyPreview as nativeReplyPreview,
} from '@plusplusoneplusplus/coc-native';

export function computeMessagePreview(content: string | undefined | null, maxLength: number = 120): string | undefined {
    return nativeMessagePreview(content, maxLength);
}

export function computeReplyPreview(content: string | undefined | null): string | undefined {
    return nativeReplyPreview(content);
}
