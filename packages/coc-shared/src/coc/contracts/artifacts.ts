/**
 * Artifacts: the static outputs a chat produces (Markdown, code, SVG,
 * Excalidraw, HTML, images). HTML may run its own scripts, but only in a
 * sandbox without network or CoC access; anything that runs CoC-connected code
 * or a live query is a Canvas. Artifacts share the canvas revision,
 * version and comment model, so those types are reused here.
 */

import type { CanvasEditor } from './canvases';

export type ArtifactKind = 'markdown' | 'code' | 'svg' | 'excalidraw' | 'html' | 'image';

export interface ArtifactSummary {
  id: string;
  workspaceId: string;
  title: string;
  kind: ArtifactKind;
  /** Language hint for code artifacts (e.g. "typescript"); "svg" for SVG. */
  language?: string;
  /** MIME type of an image artifact (e.g. "image/png"); its content is base64. */
  mimeType?: string;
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

/** Path (under the API base) of an artifact's raw bytes, served with sandboxing headers. */
export function artifactRawPath(workspaceId: string, artifactId: string, download = false): string {
  const path = `/workspaces/${encodeURIComponent(workspaceId)}/artifacts/${encodeURIComponent(artifactId)}/raw`;
  return download ? `${path}?download=1` : path;
}

export interface ListArtifactsResponse {
  artifacts: ArtifactSummary[];
}

export interface ArtifactResponse {
  artifact: Artifact;
}
