/**
 * Image files handed to agent providers. The logic lives in coc-native
 * (`core::image_file`); this module keeps the import path.
 */

export {
    evaluateClaudeImageFile,
    isImageFilePath,
    isSupportedCodexImagePath,
    MAX_CLAUDE_IMAGE_BYTES,
    sniffClaudeImageMediaType,
    sniffUnsupportedImageFormat,
    tryConvertImageFileToDataUrl,
    tryReadImageAsBase64,
} from '@plusplusoneplusplus/coc-native';
export type {
    ClaudeImageEvaluation,
    ClaudeImageSkip,
    ClaudeImageSkipReason,
    ClaudeImageSource,
} from '@plusplusoneplusplus/coc-native';
