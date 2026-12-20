/** Generated from coc-native's Rust bindings by build:native:core. Do not edit. */

export interface AnchorMatchConfig {
  contextCharsBefore: number
  contextCharsAfter: number
  minSimilarityThreshold: number
  maxLineSearchDistance: number
}

export interface BaseAnchorData {
  selectedText: string
  contextBefore: string
  contextAfter: string
  originalLine: number
  textHash: string
}

export interface AnchorRelocationResult {
  found: boolean
  startLine?: number
  endLine?: number
  startColumn?: number
  endColumn?: number
  confidence: number
  reason: 'exact_match' | 'fuzzy_match' | 'context_match' | 'line_fallback' | 'not_found'
}

export interface CommentSelection {
  startLine: number
  startColumn: number
  endLine: number
  endColumn: number
}

export interface MermaidContext {
  diagramId: string
  nodeId?: string
  nodeLabel?: string
  edgeId?: string
  edgeLabel?: string
  edgeSourceNode?: string
  edgeTargetNode?: string
  diagramType?: string
  elementType?: 'node' | 'edge'
}

export interface MarkdownComment {
  id: string
  filePath: string
  selection: CommentSelection
  selectedText: string
  comment: string
  status: 'open' | 'resolved' | 'pending'
  type?: 'user' | 'ai-suggestion' | 'ai-clarification' | 'ai-critique' | 'ai-question'
  createdAt: string
  updatedAt: string
  author?: string
  tags?: Array<string>
  mermaidContext?: MermaidContext
  anchor?: BaseAnchorData
}

export interface DiffCommentSelection {
  diffLineStart: number
  diffLineEnd: number
  side: 'added' | 'removed' | 'context'
  oldLineStart?: number
  oldLineEnd?: number
  newLineStart?: number
  newLineEnd?: number
  startColumn: number
  endColumn: number
}

export interface DiffCommentContext {
  repositoryId: string
  filePath: string
  oldRef: string
  newRef: string
  commitHash?: string
}

export interface DiffCommentReply {
  id: string
  author: string
  text: string
  createdAt: string
  isAI?: boolean
}

export interface DiffComment {
  id: string
  context: DiffCommentContext
  scope?: 'file'
  selection?: DiffCommentSelection
  selectedText: string
  comment: string
  status: 'open' | 'resolved' | 'pending'
  createdAt: string
  updatedAt: string
  author?: string
  tags?: Array<string>
  replies?: Array<DiffCommentReply>
  aiResponse?: string
  ephemeral?: boolean
}

export interface CommentsSettings {
  showResolved: boolean
  highlightColor: string
  resolvedHighlightColor: string
  aiSuggestionHighlightColor: string
  aiClarificationHighlightColor: string
  aiCritiqueHighlightColor: string
  aiQuestionHighlightColor: string
}

export interface CommentsConfig {
  version: number
  comments: Array<MarkdownComment>
  settings?: CommentsSettings
}

export interface CodeBlock {
  language: string
  startLine: number
  endLine: number
  code: string
  id: string
  isMermaid: boolean
}

export interface ParsedTable {
  startLine: number
  endLine: number
  headers: Array<string>
  alignments: Array<'left' | 'center' | 'right'>
  rows: Array<Array<string>>
  id: string
}

export interface MarkdownHighlightResult {
  html: string
  inCodeBlock: boolean
  codeBlockLang: string | null
  isCodeFenceStart?: boolean
  isCodeFenceEnd?: boolean
}

export type CommentAnchor = BaseAnchorData;
export type BaseMatchAnchor = BaseAnchorData;
export type AnchorRelocationStrategy = AnchorRelocationResult['reason'];
export type CommentStatus = MarkdownComment['status'];
export type CommentType = NonNullable<MarkdownComment['type']>;
export type MarkdownLineType = 'heading' | 'blockquote' | 'unordered-list' | 'ordered-list' | 'task-list' | 'horizontal-rule' | 'code-fence-start' | 'code-fence-end' | 'table-row' | 'paragraph' | 'empty';

export const DEFAULT_ANCHOR_MATCH_CONFIG: AnchorMatchConfig = {
    "contextCharsBefore": 100,
    "contextCharsAfter": 100,
    "minSimilarityThreshold": 0.6,
    "maxLineSearchDistance": 50
};
