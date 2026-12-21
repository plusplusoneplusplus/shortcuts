export interface CapturedToolExecutionResult {
    content?: string;
    binaryResultsForLlm?: unknown[];
    contents?: unknown[];
}

/** Only image-bearing results change representation; text-only callers keep their existing formatting. Runs natively (coc-native). */
export { serializeToolResultWithImages } from '@plusplusoneplusplus/coc-native';
