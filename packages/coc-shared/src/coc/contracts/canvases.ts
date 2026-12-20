import type { TaskCommentReply } from './tasks';
/**
 * Canvases — artifacts the AI and the user co-edit in a side panel next to a
 * chat conversation. Records travel as FileService ARTIFACTS-root files; this
 * keeps the vocabulary both sides share (record types, Kusto canvas state,
 * comments).
 */

export type CanvasEditor = 'ai' | 'user';

export type CanvasType = 'markdown' | 'code' | 'excalidraw' | 'html' | 'image' | 'kusto' | 'copilot-extension';

// ---------------------------------------------------------------------------
// Kusto query canvases (type 'kusto')
//
// A Kusto canvas is an interactive Kusto query surface: an editable KQL query
// run server-side against a cluster/database, the resulting typed columns +
// rows (capped), a chart config, and the last-run status. The whole state is
// serialized as JSON into the canvas `content` field so it rides the existing
// canvas persistence/versioning/revision machinery unchanged.
// ---------------------------------------------------------------------------

/** Hard cap on the number of result rows stored/rendered per Kusto canvas. */
export { MAX_KUSTO_ROWS } from '../generated-reference-types';

/** A result column: name plus the Kusto column type (e.g. "string", "long", "real"). */
export interface KustoColumn {
  name: string;
  type: string;
}

/** Native chart kinds a Kusto canvas can render from its stored rows. */
export type KustoChartType = 'line' | 'bar' | 'scatter' | 'pie' | 'stackedArea';

/** Which columns map to the chart axes; `y` may list several numeric columns. */
export interface KustoChartConfig {
  type: KustoChartType;
  /** Column name for the x-axis / category. */
  x?: string;
  /** Numeric column name(s) for the y-axis / value series. */
  y?: string[];
  /** Optional column to split into a series / group-by. */
  series?: string;
}

export type KustoRunStatus = 'idle' | 'loading' | 'success' | 'error';

/** Outcome of the most recent query execution. */
export interface KustoRunInfo {
  /** ISO timestamp of when the run finished (or was attempted). */
  timestamp: string;
  status: KustoRunStatus;
  /** SDK/auth error message when `status === 'error'`. */
  error?: string;
  /** Number of rows returned before truncation, when known. */
  rowCount?: number;
}

/**
 * Full persisted state of a Kusto query canvas. Stored as JSON in the canvas
 * `content` string. `rows` is row-major (each row an array of cell values
 * aligned to `columns`) and never exceeds {@link MAX_KUSTO_ROWS}.
 */
export interface KustoCanvasState {
  /** KQL query text. */
  query: string;
  /** Target cluster URL, e.g. "https://help.kusto.windows.net". */
  clusterUrl: string;
  /** Target database name. */
  database: string;
  /** Result column schema (empty until the first successful run). */
  columns: KustoColumn[];
  /** Result rows, row-major, capped at {@link MAX_KUSTO_ROWS}. */
  rows: KustoCellValue[][];
  /** True when the result set was truncated to the row cap. */
  truncated: boolean;
  /** Optional chart configuration; absent until the user/AI sets one. */
  chartConfig?: KustoChartConfig;
  /** Most recent run outcome; absent before the first run. */
  lastRun?: KustoRunInfo;
}

/** A single result cell value. Kusto values reduce to these JSON-safe shapes. */
export type KustoCellValue = string | number | boolean | null;

/** `sent`: delivered to the owning chat, waiting for the AI to act on it. */
export type CanvasCommentStatus = 'open' | 'sent' | 'resolved';

/** A comment on an artifact or canvas record (`kind=artifact` on the shared comment route). */
export interface CanvasComment {
  id: string;
  /** Excerpt of the record text the comment is anchored to. */
  selectedText: string;
  comment: string;
  status: CanvasCommentStatus;
  aiResponse?: string;
  replies?: TaskCommentReply[];
  createdAt: string;
  updatedAt: string;
}

export interface CreateCanvasCommentRequest {
  selectedText: string;
  comment: string;
}

export interface UpdateCanvasCommentRequest {
  comment?: string;
  status?: CanvasCommentStatus;
}
