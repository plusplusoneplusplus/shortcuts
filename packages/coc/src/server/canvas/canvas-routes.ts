import { sendError } from '../core/api-handler';
import type { Route } from '../types';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import type { ProcessWebSocketServer } from '../streaming/websocket';
import { CanvasStore, isValidCanvasId } from './canvas-store';
import { artifactRawResponse } from '../artifacts/artifact-raw';
import { createCanvasUpdateNotifier } from './canvas-update-notifier';
import { CanvasMutationService } from './canvas-mutation-service';
import type { OwnerScriptRunner } from '../executors/owner-script-runner';

/**
 * Artifact and canvas records are read and written over DocumentService
 * (`rpc/document-service.ts`) through the mutation service built here; the
 * only REST route left serves an artifact's content as a file by URL.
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

    // One notifier, one mutation service: every canvas write (DocumentService, AI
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
    routes.push({
        method: 'GET',
        pattern: /^\/api\/workspaces\/([^/]+)\/artifacts\/([^/]+)\/raw$/,
        handler: async (req, res, match) => {
            const wsId = decodeURIComponent(match![1]);
            const artifactId = decodeURIComponent(match![2]);
            if (!isValidCanvasId(artifactId)) return sendError(res, 400, 'Invalid canvas ID');
            const record = store.getCanvas(wsId, artifactId);
            const download = new URL(req.url!, 'http://x').searchParams.get('download') === '1';
            const raw = record ? artifactRawResponse(record, download) : null;
            if (!raw) return sendError(res, 404, 'Artifact not found');
            res.writeHead(200, raw.headers);
            res.end(raw.body);
        },
    });

    return mutations;
}
