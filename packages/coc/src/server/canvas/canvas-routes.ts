import { isArtifactsFolderMissing } from '@plusplusoneplusplus/coc-native';
import { sendError } from '../core/api-handler';
import type { Route } from '../types';
import { registerRawRoot } from '../raw/raw-route';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import type { ProcessWebSocketServer } from '../streaming/websocket';
import { CanvasStore, isValidCanvasId } from './canvas-store';
import { artifactRawResponse, artifactThumbnailResponse } from '../artifacts/artifact-raw';
import { createCanvasUpdateNotifier } from './canvas-update-notifier';
import { CanvasMutationService } from './canvas-mutation-service';
import type { OwnerScriptRunner } from '../executors/owner-script-runner';

/**
 * Artifact and canvas records are read and written over FileService artifacts roots
 * (`rpc/artifact-files.ts`) through the mutation service built here; the
 * only HTTP read left serves an artifact's content as a file by URL
 * (`/api/raw?root=artifact`).
 */
export function registerCanvasRoutes(
    routes: Route[],
    dataDir: string,
    getWsServer?: () => ProcessWebSocketServer | undefined,
    processStore?: ProcessStore,
    /** Live gate for the Kusto feature (AC-08). While it returns false Kusto creates and runs are refused. */
    getKustoEnabled?: () => boolean,
    /** Internal owner runner for built-in Kusto Run; independent of optional canvas script flags. */
    getOwnerScriptRunner?: () => OwnerScriptRunner | undefined,
): CanvasMutationService {
    const store = new CanvasStore(dataDir);

    // One notifier, one mutation service: every canvas write (FileService, AI
    // tools) goes through `mutations`, and every success it returns has already announced
    // itself on both realtime channels. No route emits an event on its own.
    const mutations = new CanvasMutationService({
        store,
        notifier: createCanvasUpdateNotifier({
            ...(getWsServer ? { getWsServer } : {}),
            ...(processStore ? { processStore } : {}),
        }),
        getOwnerScriptRunner, processStore, getKustoEnabled,
    });

    // The artifact's content as a file: images decoded, HTML and SVG sandboxed.
    // `?download=1` adds an attachment disposition.
    // `GET /api/raw?root=artifact&id=<workspace>&name=<artifact>`.
    // `&thumb=1` serves an image for a small tile: up to 2 MB, cached by revision.
    registerRawRoot(routes, 'artifact', (req, res, query) => {
        const wsId = query.get('id') ?? '';
        const artifactId = query.get('name') ?? '';
        if (!isValidCanvasId(artifactId)) { sendError(res, 400, 'Invalid canvas ID'); return; }
        let record;
        try {
            record = store.getCanvas(wsId, artifactId);
        } catch (error) {
            if (!isArtifactsFolderMissing(error)) {throw error;}
            sendError(res, 503, error.message);
            return;
        }
        if (record && query.get('thumb') === '1') {
            const thumb = artifactThumbnailResponse(record, req.headers['if-none-match']);
            if (thumb.status !== 200) {
                if (thumb.status === 304) { res.writeHead(304, thumb.headers); res.end(); return; }
                sendError(res, thumb.status, thumb.status === 413 ? 'Image too large for a thumbnail' : 'Artifact not found');
                return;
            }
            res.writeHead(200, thumb.headers);
            res.end(thumb.body);
            return;
        }
        const raw = record ? artifactRawResponse(record, query.get('download') === '1') : null;
        if (!raw) { sendError(res, 404, 'Artifact not found'); return; }
        res.writeHead(200, raw.headers);
        res.end(raw.body);
    });

    return mutations;
}
