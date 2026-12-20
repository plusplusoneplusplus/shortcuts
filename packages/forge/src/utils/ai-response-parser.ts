/**
 * AI Response Parser: extracts JSON or `field: value` data from free-form AI
 * replies (code fences, inline JSON, near-JSON, natural language). Used by
 * yaml-pipeline and map-reduce jobs; implemented in coc-native.
 */
export { extractJSON, parseAIResponse } from '@plusplusoneplusplus/coc-native';
