/**
 * Types for the docked, read-only source-file canvas panel.
 *
 * A `SourceCanvasFileRef` is what the chat-link click handler hands to the
 * panel: the *bare* path to resolve/fetch plus the optional `:line`/`:start-end`
 * info that travels separately for scroll + highlight (never folded into the
 * fetched path).
 */
import type { FileBlob } from '../../../shared/file-viewer/types';

export interface SourceCanvasFileRef {
    /**
     * The bare file path to resolve + fetch — never includes a `:line` suffix.
     * May be absolute (matched against a workspace `rootPath`) or relative
     * (resolved against `sourceFilePath` or the workspace root).
     */
    fullPath: string;
    /** Optional path to show in the header (defaults to `fullPath`). */
    displayPath?: string;
    /** Target (start) line to scroll to + highlight, when the ref carried one. */
    line?: number;
    /** End line of a highlighted range, when the ref carried `:start-end`. */
    endLine?: number;
    /** The file the (possibly relative) reference appeared in — for resolution. */
    sourceFilePath?: string;
    /** Workspace-id hint from the clicked container, if known. */
    wsId?: string;
    /**
     * Exact owner route (clone key) for a file already resolved to `wsId` on
     * another server, such as a remote project file. With it, `fullPath` is
     * read as-is from that owner; an unresolved route fails, never local.
     */
    routingRef?: string;
    /**
     * Body mode for the docked panel: `'note'` renders the editable markdown
     * NoteEditor; `'dir'` renders the read-only folder explorer (entries loaded
     * via the workspace-routed `explorer.tree` API); `'code'` (or omitted)
     * renders the read-only source viewer.
     */
    kind?: 'note' | 'code' | 'dir';
}

/** What the canvas body is doing: fetching, loaded, or failed. */
export type SourceCanvasContentStatus = 'loading' | 'success' | 'error';

/**
 * Everything the docked panel needs to render one file. Public: both
 * `SourceCanvasPanel` and `SourceCanvasDock` take it as a prop, so the shape —
 * including the empty-string (never `undefined`) defaults — is fixed.
 */
export interface SourceCanvasContentState extends FileBlob {
    status: SourceCanvasContentStatus;
    /** Server-reported language hint, for syntax highlighting (success). */
    language: string;
    /** The path actually fetched/attempted — for the header + error message. */
    resolvedPath: string;
    /** Workspace that owns the server-resolved path. */
    resolvedWorkspaceId?: string;
    /** Root of the owning workspace, used for repo-relative display paths. */
    workspaceRootPath?: string;
    /** Failure reason (error). */
    error: string;
}

/**
 * The neutral starting state, and the base every other state spreads from —
 * so the empty-string defaults above are written exactly once.
 */
export const SOURCE_CANVAS_LOADING: SourceCanvasContentState = {
    status: 'loading',
    content: '',
    encoding: 'utf-8',
    mimeType: 'text/plain',
    language: '',
    resolvedPath: '',
    error: '',
};
