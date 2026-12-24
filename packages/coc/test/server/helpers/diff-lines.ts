/** The diff parsing behind `add_diff_comment` (native `diffs.*` operations), called directly. */
import { callNativeToolSync } from '../../../src/server/llm-tools/native-tool';

export interface ParsedDiffLine {
    index: number;
    type: 'hunk-header' | 'context' | 'added' | 'removed';
    content: string;
    oldLine?: number;
    newLine?: number;
}

export const parseUnifiedDiff = (diff: string): ParsedDiffLine[] => callNativeToolSync('diffs.parse', { diff });
