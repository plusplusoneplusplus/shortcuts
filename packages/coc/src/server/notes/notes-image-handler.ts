/**
 * Notes attachments (images and PDFs a note embeds), served as
 * `GET /api/raw?root=notes`. Uploads are FileService.CreateFile with binary
 * content on a NOTES root. Where attachments live and which paths may be read
 * is decided in coc-native (`noteAttachmentFile`, `saveNoteAttachment`).
 */

import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { noteAttachmentFile, NoteRequestError } from '@plusplusoneplusplus/coc-native';
import { sendError } from '../core/api-handler';
import { handleAPIError, notFound } from '../errors';
import { serveStaticFile } from '../shared/router';
import type { Route } from '../types';
import { registerRawRoot } from '../raw/raw-route';
import { noteRootRequest } from './notes-root-request';

/**
 * Serve `root=notes` on `/api/raw`: `id` is the workspace, `name` the notes
 * root ("" = default), `path` an attachment under the root's attachment folder.
 * Mutates the `routes` array in-place.
 */
export function registerNotesImageRoutes(
    routes: Route[],
    store: ProcessStore,
    dataDir: string,
): void {
    registerRawRoot(routes, 'notes', async (_req, res, query) => {
        const id = query.get('id') ?? '';
        const ws = (await store.getWorkspaces()).find(w => w.id === id);
        if (!ws) return void handleAPIError(res, notFound('Workspace'));
        const attachmentPath = query.get('path');
        if (!attachmentPath) return sendError(res, 400, 'Missing "path" query parameter');

        let file: string;
        try {
            file = await noteAttachmentFile(noteRootRequest(dataDir, ws, query.get('name')), attachmentPath);
        } catch (err) {
            if (err instanceof NoteRequestError) return sendError(res, err.statusCode, err.message);
            throw err;
        }
        if (!serveStaticFile(file, res)) return sendError(res, 404, 'Image not found');
    });
}
