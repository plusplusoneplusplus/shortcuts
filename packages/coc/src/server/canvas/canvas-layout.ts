/**
 * The single place that knows where a canvas's files live. Every persistence
 * service takes a `CanvasLayout` instead of joining paths itself, so the
 * directory shape is stated once:
 *
 *   `<dataDir>/repos/<workspaceId>/canvases/`
 *     `.locks/<canvasId>.lock`   — per-canvas write lock (see canvas-write-queue)
 *     `<canvasId>/`
 *       `canvas.json`            — descriptor
 *       `artifact.md`            — content
 *       `versions/<rev>.json`    — per-revision snapshots
 *       `comments.json`          — anchored comments
 *
 * Static records (Markdown, code, SVG, Excalidraw) are Artifacts and live in
 * the same shape under `<dataDir>/repos/<workspaceId>/artifacts/`; a layout is
 * built for one of the two roots. Locks always live under `canvases/.locks`, so
 * one write queue covers a record wherever it is stored.
 *
 * The lock directory sits beside the canvases rather than inside one, and its
 * name starts with a dot, so `isValidCanvasId` filters it out of every listing.
 */

import * as path from 'path';
import { getRepoDataPath } from '../paths';

export const CANVASES_DIR_NAME = 'canvases';
export const ARTIFACTS_DIR_NAME = 'artifacts';
export const DESCRIPTOR_FILE = 'canvas.json';
export const ARTIFACT_FILE = 'artifact.md';
export const VERSIONS_DIR = 'versions';
export const COMMENTS_FILE = 'comments.json';
/** Subdirectory of a canvas's own directory holding the files it may read. */
export const LOCKS_DIR_NAME = '.locks';

export class CanvasLayout {
    constructor(readonly dataDir: string, readonly rootName: typeof CANVASES_DIR_NAME | typeof ARTIFACTS_DIR_NAME = CANVASES_DIR_NAME) {}

    workspaceRoot(workspaceId: string): string {
        return getRepoDataPath(this.dataDir, workspaceId, this.rootName);
    }

    locksDir(workspaceId: string): string {
        return path.join(getRepoDataPath(this.dataDir, workspaceId, CANVASES_DIR_NAME), LOCKS_DIR_NAME);
    }

    canvasDir(workspaceId: string, canvasId: string): string {
        return path.join(this.workspaceRoot(workspaceId), canvasId);
    }

    descriptorPath(workspaceId: string, canvasId: string): string {
        return path.join(this.canvasDir(workspaceId, canvasId), DESCRIPTOR_FILE);
    }

    artifactPath(workspaceId: string, canvasId: string): string {
        return path.join(this.canvasDir(workspaceId, canvasId), ARTIFACT_FILE);
    }

    versionsDir(workspaceId: string, canvasId: string): string {
        return path.join(this.canvasDir(workspaceId, canvasId), VERSIONS_DIR);
    }

    versionPath(workspaceId: string, canvasId: string, revision: number): string {
        return path.join(this.versionsDir(workspaceId, canvasId), `${revision}.json`);
    }

    commentsPath(workspaceId: string, canvasId: string): string {
        return path.join(this.canvasDir(workspaceId, canvasId), COMMENTS_FILE);
    }

}
