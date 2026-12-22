/** The diff parsing behind `add_diff_comment` (native `diffs.*` operations), called directly. */
import { callNativeToolSync } from '../../../src/server/llm-tools/native-tool';

export interface ParsedDiffLine {
    index: number;
    type: 'hunk-header' | 'context' | 'added' | 'removed';
    content: string;
    oldLine?: number;
    newLine?: number;
}

export interface DiffLineMapping {
    diffLineStart: number;
    diffLineEnd: number;
    side: 'added' | 'removed' | 'context';
    oldLineStart?: number;
    oldLineEnd?: number;
    newLineStart?: number;
    newLineEnd?: number;
}

export const parseUnifiedDiff = (diff: string): ParsedDiffLine[] => callNativeToolSync('diffs.parse', { diff });

export const mapLinesToDiffIndices = (diff: string, side: DiffLineMapping['side'], lineStart: number, lineEnd?: number): DiffLineMapping =>
    callNativeToolSync('diffs.locate', { diff, side, lineStart, lineEnd });

export const extractTextFromDiffLines = (diff: string, diffLineStart: number, diffLineEnd: number): string =>
    callNativeToolSync('diffs.text', { diff, diffLineStart, diffLineEnd });
