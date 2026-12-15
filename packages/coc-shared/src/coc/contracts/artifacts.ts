/**
 * Artifacts: the static outputs a chat produces (Markdown, code, SVG,
 * Excalidraw, HTML, images). HTML may run its own scripts, but only in a
 * sandbox without network or CoC access; anything that runs CoC-connected code
 * or a live query is a Canvas. Listing and reading them is FileService on an
 * ARTIFACTS root (proto `File` with `DocumentInfo`).
 */

import { rawFilePath } from './raw';

/** Path (under the API base) of an artifact's raw bytes, served with sandboxing headers. */
export function artifactRawPath(workspaceId: string, artifactId: string, download = false): string {
  return rawFilePath({ root: 'artifact', id: workspaceId, name: artifactId, download });
}
