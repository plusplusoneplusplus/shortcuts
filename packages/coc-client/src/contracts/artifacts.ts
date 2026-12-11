/**
 * Artifacts: the static outputs a chat produces (Markdown, code, SVG,
 * Excalidraw). They render the same every time and run no code; anything that
 * runs code or a live query is a Canvas. Artifacts share the canvas revision,
 * version and comment model, so those types are reused here.
 */

import type { CanvasEditor } from './canvases';

export type ArtifactKind = 'markdown' | 'code' | 'svg' | 'excalidraw';

export interface ArtifactSummary {
  id: string;
  workspaceId: string;
  title: string;
  kind: ArtifactKind;
  /** Language hint for code artifacts (e.g. "typescript"); "svg" for SVG. */
  language?: string;
  /** Optional semantic role, e.g. "plan". */
  purpose?: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
  /** Chat (process) that produced the artifact. */
  processId?: string;
  lastEditor: CanvasEditor;
}

export interface Artifact extends ArtifactSummary {
  content: string;
}

export interface ListArtifactsResponse {
  artifacts: ArtifactSummary[];
}

export interface ArtifactResponse {
  artifact: Artifact;
}
