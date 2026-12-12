import type * as http from 'http';
import { sendJSON, sendError, parseBody } from '../core/api-handler';
import type { Route } from '../types';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import type { ProcessWebSocketServer } from '../streaming/websocket';
import { CanvasStore, isValidCanvasId } from './canvas-store';
import type { CanvasEdit, CanvasCommentStatus, CanvasRecord } from './canvas-store';
import { toArtifactDescriptor, toArtifactRecord } from '../artifacts/artifact-types';
import { artifactRawResponse } from '../artifacts/artifact-raw';
import { createCanvasUpdateNotifier } from './canvas-update-notifier';
import { CanvasMutationService } from './canvas-mutation-service';
import type { OwnerScriptRunner } from '../executors/owner-script-runner';

const listPattern = /^\/api\/workspaces\/([^/]+)\/canvases$/;
const runPattern = /^\/api\/workspaces\/([^/]+)\/canvases\/([^/]+)\/run$/;

/**
 * The record routes are served twice. `/canvases` addresses every record
 * (artifacts included, for dashboards that predate the split) and answers
 * with `{ canvas }`. `/artifacts` addresses only static records, answers
 * with `{ artifact }` carrying its `kind`, and 404s for Canvas records.
 */
interface RecordScope {
    segment: 'canvases' | 'artifacts';
    /** The record as this scope returns it, or null when the scope does not serve it. */
    present(record: CanvasRecord): unknown;
    key: 'canvas' | 'artifact';
    notFound: string;
}

const RECORD_SCOPES: readonly RecordScope[] = [
    { segment: 'canvases', present: record => record, key: 'canvas', notFound: 'Canvas not found' },
    { segment: 'artifacts', present: toArtifactRecord, key: 'artifact', notFound: 'Artifact not found' },
];

function scopePattern(segment: string, suffix: string): RegExp {
    return new RegExp(`^/api/workspaces/([^/]+)/${segment}/([^/]+)${suffix}$`);
}

const COMMENT_STATUSES: readonly CanvasCommentStatus[] = ['open', 'sent', 'resolved'];

interface SaveCanvasBody {
    content?: string;
    edits?: CanvasEdit[];
    expectedRevision?: number;
    title?: string;
}

export function registerCanvasRoutes(
    routes: Route[],
    dataDir: string,
    getWsServer?: () => ProcessWebSocketServer | undefined,
    processStore?: ProcessStore,
    /** Live gate for the Kusto feature (AC-08). When it returns false the Run route 404s. */
    getKustoEnabled?: () => boolean,
    /** Internal owner runner for built-in Kusto Run; independent of optional canvas script flags. */
    getOwnerScriptRunner?: () => OwnerScriptRunner | undefined,
): CanvasMutationService {
    const store = new CanvasStore(dataDir);

    // One notifier, one mutation service: every canvas write in this file goes
    // through `mutations`, and every success it returns has already announced
    // itself on both realtime channels. No route emits an event on its own.
    const mutations = new CanvasMutationService({
        store,
        notifier: createCanvasUpdateNotifier({
            ...(getWsServer ? { getWsServer } : {}),
            ...(processStore ? { processStore } : {}),
        }),
        getOwnerScriptRunner, processStore, getKustoEnabled,
    });

    routes.push({
        method: 'GET',
        pattern: listPattern,
        handler: async (req, res, match) => {
            const wsId = decodeURIComponent(match![1]);
            const processId = new URL(req.url!, 'http://x').searchParams.get('processId') ?? undefined;
            try {
                const canvases = store.listCanvases(wsId, processId ? { processId } : undefined);
                sendJSON(res, 200, { canvases });
            } catch {
                sendError(res, 500, 'Failed to list canvases');
            }
        },
    });

    // Manual creates from the panel: an empty Markdown artifact ("+" > New
    // Artifact) and, behind the Kusto feature flag (AC-07/AC-08), a Kusto
    // canvas. The AI creates every other type via its tools.
    routes.push({
        method: 'POST',
        pattern: listPattern,
        handler: async (req, res, match) => {
            const wsId = decodeURIComponent(match![1]);
            let body: { type?: string; title?: string; content?: string; processId?: string };
            try {
                body = (await parseBody(req)) as typeof body;
            } catch {
                return sendError(res, 400, 'Invalid JSON body');
            }
            if (body.type === 'markdown') {
                const canvas = mutations.createMarkdownArtifact(wsId, {
                    title: typeof body.title === 'string' && body.title.trim() ? body.title : 'Untitled artifact',
                    content: typeof body.content === 'string' ? body.content : '',
                    ...(typeof body.processId === 'string' ? { processId: body.processId } : {}),
                });
                return sendJSON(res, 201, { canvas });
            }
            if (!getKustoEnabled?.()) {
                return sendError(res, 404, 'Not found');
            }
            if (body.type !== 'kusto') {
                return sendError(res, 400, 'Only Markdown artifacts and Kusto canvases can be created here');
            }
            if (typeof body.content !== 'string') {
                return sendError(res, 400, 'content is required');
            }
            const canvas = mutations.createKustoCanvas(wsId, {
                title: typeof body.title === 'string' && body.title.trim() ? body.title : 'Kusto Query',
                content: body.content,
                ...(typeof body.processId === 'string' ? { processId: body.processId } : {}),
            });
            sendJSON(res, 201, { canvas });
        },
    });

    routes.push({
        method: 'GET',
        pattern: /^\/api\/workspaces\/([^/]+)\/artifacts$/,
        handler: async (req, res, match) => {
            const wsId = decodeURIComponent(match![1]);
            const processId = new URL(req.url!, 'http://x').searchParams.get('processId') ?? undefined;
            try {
                const artifacts = store.listArtifacts(wsId, processId ? { processId } : undefined).map(toArtifactDescriptor);
                sendJSON(res, 200, { artifacts });
            } catch {
                sendError(res, 500, 'Failed to list artifacts');
            }
        },
    });

    // The artifact's content as a file: images decoded, HTML and SVG sandboxed.
    // `?download=1` adds an attachment disposition.
    routes.push({
        method: 'GET',
        pattern: scopePattern('artifacts', '/raw'),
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

    for (const scope of RECORD_SCOPES) registerRecordRoutes(routes, store, mutations, scope);

    routes.push({
        method: 'POST',
        pattern: runPattern,
        handler: async (req, res, match) => {
            if (!getKustoEnabled?.()) {
                return sendError(res, 404, 'Not found');
            }
            const wsId = decodeURIComponent(match![1]);
            const canvasId = decodeURIComponent(match![2]);
            if (!isValidCanvasId(canvasId)) {
                return sendError(res, 400, 'Invalid canvas ID');
            }

            let body: { query?: string; clusterUrl?: string; database?: string };
            try {
                body = (await parseBody(req)) as { query?: string; clusterUrl?: string; database?: string };
            } catch {
                return sendError(res, 400, 'Invalid JSON body');
            }

            const overrides: { query?: string; clusterUrl?: string; database?: string } = {};
            if (typeof body.query === 'string') overrides.query = body.query;
            if (typeof body.clusterUrl === 'string') overrides.clusterUrl = body.clusterUrl;
            if (typeof body.database === 'string') overrides.database = body.database;

            const controller = new AbortController();
            const cancel = () => controller.abort(new Error('Kusto run request disconnected'));
            res.once('close', cancel);
            let outcome;
            try {
                outcome = await mutations.runKusto(wsId, canvasId, overrides, controller.signal);
            } finally {
                res.off('close', cancel);
            }

            if (outcome.kind === 'not-found') {
                return sendError(res, 404, 'Kusto canvas not found');
            }
            if (outcome.kind === 'wrong-type') {
                return sendError(res, 400, 'Canvas is not a Kusto canvas');
            }
            if (outcome.kind === 'revision-conflict') {
                return sendJSON(res, 409, {
                    error: 'revision-conflict',
                    currentRevision: outcome.currentRevision,
                    canvas: outcome.canvas,
                });
            }
            if (outcome.kind === 'persist-failed') {
                return sendError(res, 500, `Failed to persist run: ${outcome.error}`);
            }

            sendJSON(res, 200, { canvas: outcome.canvas });
        },
    });
    return mutations;
}

/** Detail, save, versions and comments for one scope; see {@link RecordScope}. */
function registerRecordRoutes(routes: Route[], store: CanvasStore, mutations: CanvasMutationService, scope: RecordScope): void {
    const detailPattern = scopePattern(scope.segment, '');
    const versionsPattern = scopePattern(scope.segment, '/versions');
    const versionDetailPattern = scopePattern(scope.segment, '/versions/(\\d+)');
    const commentsPattern = scopePattern(scope.segment, '/comments');
    const commentDetailPattern = scopePattern(scope.segment, '/comments/([^/]+)');

    /** Parse the ids and check the scope serves the record; sends the error itself and returns null. */
    const resolve = (res: http.ServerResponse, match: RegExpMatchArray | undefined): { wsId: string; canvasId: string } | null => {
        const wsId = decodeURIComponent(match![1]);
        const canvasId = decodeURIComponent(match![2]);
        if (!isValidCanvasId(canvasId)) {
            sendError(res, 400, 'Invalid canvas ID');
            return null;
        }
        if (scope.segment === 'artifacts') {
            const record = store.getCanvas(wsId, canvasId);
            if (!record || !scope.present(record)) {
                sendError(res, 404, scope.notFound);
                return null;
            }
        }
        return { wsId, canvasId };
    };

    routes.push({
        method: 'GET',
        pattern: detailPattern,
        handler: async (_req, res, match) => {
            const ids = resolve(res, match);
            if (!ids) return;
            const canvas = store.getCanvas(ids.wsId, ids.canvasId);
            if (!canvas) {
                return sendError(res, 404, scope.notFound);
            }
            sendJSON(res, 200, { [scope.key]: scope.present(canvas) });
        },
    });

    routes.push({
        method: 'PUT',
        pattern: detailPattern,
        handler: async (req, res, match) => {
            const ids = resolve(res, match);
            if (!ids) return;

            let body: SaveCanvasBody;
            try {
                body = await parseBody(req) as SaveCanvasBody;
            } catch {
                return sendError(res, 400, 'Invalid JSON body');
            }
            if (body.content === undefined && (!Array.isArray(body.edits) || body.edits.length === 0) && body.title === undefined) {
                return sendError(res, 400, 'Provide content, edits, or title');
            }

            const outcome = mutations.saveCanvas(ids.wsId, ids.canvasId, {
                content: body.content,
                edits: body.edits,
                expectedRevision: body.expectedRevision,
                title: body.title,
            });

            if (outcome.kind === 'not-found') {
                return sendError(res, 404, scope.notFound);
            }
            if (outcome.kind === 'revision-conflict') {
                return sendJSON(res, 409, {
                    error: 'revision-conflict',
                    currentRevision: outcome.currentRevision,
                    [scope.key]: outcome.canvas ? scope.present(outcome.canvas) : null,
                });
            }
            if (outcome.kind === 'invalid') {
                return sendError(res, 400, outcome.error);
            }

            sendJSON(res, 200, { [scope.key]: scope.present(outcome.canvas) });
        },
    });

    routes.push({
        method: 'GET',
        pattern: versionsPattern,
        handler: async (_req, res, match) => {
            const ids = resolve(res, match);
            if (!ids) return;
            sendJSON(res, 200, { versions: store.listVersions(ids.wsId, ids.canvasId) });
        },
    });

    routes.push({
        method: 'GET',
        pattern: versionDetailPattern,
        handler: async (_req, res, match) => {
            const ids = resolve(res, match);
            if (!ids) return;
            const version = store.getVersion(ids.wsId, ids.canvasId, Number(match![3]));
            if (!version) {
                return sendError(res, 404, 'Canvas version not found');
            }
            sendJSON(res, 200, { version });
        },
    });

    routes.push({
        method: 'GET',
        pattern: commentsPattern,
        handler: async (req, res, match) => {
            const ids = resolve(res, match);
            if (!ids) return;
            const status = new URL(req.url!, 'http://x').searchParams.get('status');
            if (status && !COMMENT_STATUSES.includes(status as CanvasCommentStatus)) {
                return sendError(res, 400, 'Invalid comment status filter');
            }
            const comments = store.listComments(ids.wsId, ids.canvasId, status ? { status: status as CanvasCommentStatus } : undefined);
            sendJSON(res, 200, { comments });
        },
    });

    routes.push({
        method: 'POST',
        pattern: commentsPattern,
        handler: async (req, res, match) => {
            const ids = resolve(res, match);
            if (!ids) return;
            let body: { anchorText?: string; body?: string };
            try {
                body = await parseBody(req) as { anchorText?: string; body?: string };
            } catch {
                return sendError(res, 400, 'Invalid JSON body');
            }
            if (typeof body.anchorText !== 'string' || !body.anchorText.trim()) {
                return sendError(res, 400, 'anchorText is required');
            }
            if (typeof body.body !== 'string' || !body.body.trim()) {
                return sendError(res, 400, 'body is required');
            }
            const comment = store.addComment(ids.wsId, ids.canvasId, { anchorText: body.anchorText, body: body.body });
            if (!comment) {
                return sendError(res, 404, scope.notFound);
            }
            sendJSON(res, 201, { comment });
        },
    });

    routes.push({
        method: 'PATCH',
        pattern: commentDetailPattern,
        handler: async (req, res, match) => {
            const ids = resolve(res, match);
            if (!ids) return;
            let body: { status?: string };
            try {
                body = await parseBody(req) as { status?: string };
            } catch {
                return sendError(res, 400, 'Invalid JSON body');
            }
            if (!body.status || !COMMENT_STATUSES.includes(body.status as CanvasCommentStatus)) {
                return sendError(res, 400, 'status must be one of: open, sent, resolved');
            }
            const comment = store.setCommentStatus(ids.wsId, ids.canvasId, decodeURIComponent(match![3]), body.status as CanvasCommentStatus);
            if (!comment) {
                return sendError(res, 404, 'Comment not found');
            }
            sendJSON(res, 200, { comment });
        },
    });

    routes.push({
        method: 'DELETE',
        pattern: commentDetailPattern,
        handler: async (_req, res, match) => {
            const ids = resolve(res, match);
            if (!ids) return;
            if (!store.deleteComment(ids.wsId, ids.canvasId, decodeURIComponent(match![3]))) {
                return sendError(res, 404, 'Comment not found');
            }
            sendJSON(res, 200, { deleted: true });
        },
    });
}
