/**
 * AI Response Parser: extracts JSON or `field: value` data from free-form AI
 * replies (code fences, inline JSON, near-JSON, natural language). Used by
 * yaml-pipeline and map-reduce jobs; implemented in coc-native.
 */
import {
    extractJSON as nativeExtractJSON,
    parseAIResponse as nativeParseAIResponse,
} from '@plusplusoneplusplus/coc-native';

export function extractJSON(response: string): string | null {
    return nativeExtractJSON(response);
}

export function parseAIResponse(response: string, outputFields: string[]): Record<string, unknown> {
    return nativeParseAIResponse(response, outputFields);
}
