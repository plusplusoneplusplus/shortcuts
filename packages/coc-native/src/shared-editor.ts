import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import type { NativeAddonStatus } from './types';
export type {
    AnchorMatchConfig, BaseAnchorData, BaseMatchAnchor, CommentAnchor, AnchorRelocationResult,
    AnchorRelocationStrategy, CommentSelection, CommentStatus, CommentType, MermaidContext,
    MarkdownComment, DiffCommentSelection, DiffCommentContext, DiffCommentReply, DiffComment,
    CommentsSettings, CommentsConfig, CodeBlock, ParsedTable, MarkdownHighlightResult, MarkdownLineType,
} from './generated-editor-types';
export { DEFAULT_ANCHOR_MATCH_CONFIG } from './generated-editor-types';
import type { AnchorMatchConfig, BaseAnchorData, AnchorRelocationResult } from './generated-editor-types';

const FUNCTIONS = [
    'extractTextFromSelection', 'createAnchorData', 'relocateAnchorPosition', 'needsRelocationCheck',
    'batchRelocateAnchorPositions', 'defaultAnchorMatchConfig', 'hashText', 'levenshteinDistance',
    'calculateSimilarity', 'normalizeText', 'splitIntoLines', 'getCharOffset', 'offsetToLineColumn',
    'findAllOccurrences', 'scoreMatch', 'findFuzzyMatch', 'extractContext', 'isUserComment',
    'parseCodeBlocks', 'hasMermaidBlocks', 'parseMermaidBlocks', 'detectHeadingLevel', 'isBlockquote',
    'isUnorderedListItem', 'isOrderedListItem', 'isHorizontalRule', 'isTaskListItem', 'isCodeFenceStart',
    'isCodeFenceEnd', 'detectLineType', 'detectEmphasis', 'extractLinks', 'extractInlineCode', 'extractImages',
    'parseTableRow', 'parseTableAlignments', 'isTableSeparator', 'isTableRow', 'parseTable', 'parseTables',
    'isExternalImageUrl', 'isDataUrl', 'getLanguageDisplayName',
] as const;

export type NativeEditorAddon = Pick<typeof Bindings, typeof FUNCTIONS[number]>;

function isEditorAddon(addon: unknown): addon is NativeEditorAddon {
    const candidate = addon as NativeEditorAddon | null;
    return !!candidate && FUNCTIONS.every(name => typeof candidate[name] === 'function');
}

export function loadNativeEditor(): NativeEditorAddon {
    const addon = loadNativeAddon();
    if (isEditorAddon(addon)) return addon;
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} does not export editor parsing/anchors.\n` +
        'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

export function nativeEditorStatus(): NativeAddonStatus {
    const status = nativeAddonStatus();
    if (!status.loaded || isEditorAddon(loadNativeAddon())) return status;
    return { loaded: false, binaryPath: status.binaryPath, reason: 'Missing editor parsing/anchors capability' };
}

export function batchRelocateAnchors(content: string, anchors: Map<string, BaseAnchorData>, config?: AnchorMatchConfig): Map<string, AnchorRelocationResult> {
    const entries = [...anchors];
    const results = loadNativeEditor().batchRelocateAnchorPositions(content, entries.map(([, anchor]) => anchor), config);
    return new Map(entries.map(([key], index) => [key, results[index]]));
}

export function extractTextFromSelection(...args: Parameters<typeof Bindings.extractTextFromSelection>) { return loadNativeEditor().extractTextFromSelection(...args); }
export function createAnchorData(...args: Parameters<typeof Bindings.createAnchorData>) { return loadNativeEditor().createAnchorData(...args); }
export function relocateAnchorPosition(...args: Parameters<typeof Bindings.relocateAnchorPosition>) { return loadNativeEditor().relocateAnchorPosition(...args); }
export function needsRelocationCheck(...args: Parameters<typeof Bindings.needsRelocationCheck>) { return loadNativeEditor().needsRelocationCheck(...args); }
export function hashText(...args: Parameters<typeof Bindings.hashText>) { return loadNativeEditor().hashText(...args); }
export function levenshteinDistance(...args: Parameters<typeof Bindings.levenshteinDistance>) { return loadNativeEditor().levenshteinDistance(...args); }
export function calculateSimilarity(...args: Parameters<typeof Bindings.calculateSimilarity>) { return loadNativeEditor().calculateSimilarity(...args); }
export function normalizeText(...args: Parameters<typeof Bindings.normalizeText>) { return loadNativeEditor().normalizeText(...args); }
export function splitIntoLines(...args: Parameters<typeof Bindings.splitIntoLines>) { return loadNativeEditor().splitIntoLines(...args); }
export function getCharOffset(...args: Parameters<typeof Bindings.getCharOffset>) { return loadNativeEditor().getCharOffset(...args); }
export function offsetToLineColumn(...args: Parameters<typeof Bindings.offsetToLineColumn>) { return loadNativeEditor().offsetToLineColumn(...args); }
export function findAllOccurrences(...args: Parameters<typeof Bindings.findAllOccurrences>) { return loadNativeEditor().findAllOccurrences(...args); }
export function scoreMatch(...args: Parameters<typeof Bindings.scoreMatch>) { return loadNativeEditor().scoreMatch(...args); }
export function findFuzzyMatch(...args: Parameters<typeof Bindings.findFuzzyMatch>) { return loadNativeEditor().findFuzzyMatch(...args); }
export function extractContext(...args: Parameters<typeof Bindings.extractContext>) { return loadNativeEditor().extractContext(...args); }
export function isUserComment(...args: Parameters<typeof Bindings.isUserComment>) { return loadNativeEditor().isUserComment(...args); }
export function parseCodeBlocks(...args: Parameters<typeof Bindings.parseCodeBlocks>) { return loadNativeEditor().parseCodeBlocks(...args); }
export function hasMermaidBlocks(...args: Parameters<typeof Bindings.hasMermaidBlocks>) { return loadNativeEditor().hasMermaidBlocks(...args); }
export function parseMermaidBlocks(...args: Parameters<typeof Bindings.parseMermaidBlocks>) { return loadNativeEditor().parseMermaidBlocks(...args); }
export function detectHeadingLevel(...args: Parameters<typeof Bindings.detectHeadingLevel>) { return loadNativeEditor().detectHeadingLevel(...args); }
export function isBlockquote(...args: Parameters<typeof Bindings.isBlockquote>) { return loadNativeEditor().isBlockquote(...args); }
export function isUnorderedListItem(...args: Parameters<typeof Bindings.isUnorderedListItem>) { return loadNativeEditor().isUnorderedListItem(...args); }
export function isOrderedListItem(...args: Parameters<typeof Bindings.isOrderedListItem>) { return loadNativeEditor().isOrderedListItem(...args); }
export function isHorizontalRule(...args: Parameters<typeof Bindings.isHorizontalRule>) { return loadNativeEditor().isHorizontalRule(...args); }
export function isTaskListItem(...args: Parameters<typeof Bindings.isTaskListItem>) { return loadNativeEditor().isTaskListItem(...args); }
export function isCodeFenceStart(...args: Parameters<typeof Bindings.isCodeFenceStart>) { return loadNativeEditor().isCodeFenceStart(...args); }
export function isCodeFenceEnd(...args: Parameters<typeof Bindings.isCodeFenceEnd>) { return loadNativeEditor().isCodeFenceEnd(...args); }
export function detectLineType(...args: Parameters<typeof Bindings.detectLineType>) { return loadNativeEditor().detectLineType(...args); }
export function detectEmphasis(...args: Parameters<typeof Bindings.detectEmphasis>) { return loadNativeEditor().detectEmphasis(...args); }
export function extractLinks(...args: Parameters<typeof Bindings.extractLinks>) { return loadNativeEditor().extractLinks(...args); }
export function extractInlineCode(...args: Parameters<typeof Bindings.extractInlineCode>) { return loadNativeEditor().extractInlineCode(...args); }
export function extractImages(...args: Parameters<typeof Bindings.extractImages>) { return loadNativeEditor().extractImages(...args); }
export function parseTableRow(...args: Parameters<typeof Bindings.parseTableRow>) { return loadNativeEditor().parseTableRow(...args); }
export function parseTableAlignments(...args: Parameters<typeof Bindings.parseTableAlignments>) { return loadNativeEditor().parseTableAlignments(...args); }
export function isTableSeparator(...args: Parameters<typeof Bindings.isTableSeparator>) { return loadNativeEditor().isTableSeparator(...args); }
export function isTableRow(...args: Parameters<typeof Bindings.isTableRow>) { return loadNativeEditor().isTableRow(...args); }
export function parseTable(...args: Parameters<typeof Bindings.parseTable>) { return loadNativeEditor().parseTable(...args); }
export function parseTables(...args: Parameters<typeof Bindings.parseTables>) { return loadNativeEditor().parseTables(...args); }
export function isExternalImageUrl(...args: Parameters<typeof Bindings.isExternalImageUrl>) { return loadNativeEditor().isExternalImageUrl(...args); }
export function isDataUrl(...args: Parameters<typeof Bindings.isDataUrl>) { return loadNativeEditor().isDataUrl(...args); }
export function getLanguageDisplayName(...args: Parameters<typeof Bindings.getLanguageDisplayName>) { return loadNativeEditor().getLanguageDisplayName(...args); }
