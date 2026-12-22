/**
 * Notes attachments (images and PDFs a note embeds).
 *
 * Default root: stored under `<notesRoot>/.attachments/<uuid>.<ext>`.
 * Repo-folder roots: stored co-located at `<repoRoot>/.images/<uuid>.<ext>`.
 * Markdown references use relative paths: `.attachments/<uuid>.<ext>` or `.images/<uuid>.<ext>`.
 *
 * Uploads are FileService.CreateFile with binary content on a NOTES root
 * ({@link saveNoteAttachment}); the bytes are `GET /api/raw?root=notes`.
 */

import * as path from 'path';
import * as fs from 'fs';
import * as crypto from 'crypto';
import type { ProcessStore, WorkspaceInfo } from '@plusplusoneplusplus/forge';
import { isWithinDirectory } from '@plusplusoneplusplus/coc-native';
import { sendError } from '../core/api-handler';
import { handleAPIError, notFound } from '../errors';
import { serveStaticFile } from '../shared/router';
import type { Route } from '../types';
import { registerRawRoot } from '../raw/raw-route';
import { resolveNotesRoot, isRootResolveError } from '@plusplusoneplusplus/coc-native';
import type { ResolvedNotesRoot } from '@plusplusoneplusplus/coc-native';
import { loadNativeNotesFs, isNativeNotesPathError } from '@plusplusoneplusplus/coc-native';
import { readRepoPreferences } from '../preferences-handler';

// ============================================================================
// Constants
// ============================================================================

const ALLOWED_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.svg', '.webp', '.pdf']);
const MAX_IMAGE_SIZE_BYTES = 10 * 1024 * 1024; // 10 MB
/** Higher size cap applied to PDF attachments (they are larger than images). */
const MAX_PDF_SIZE_BYTES = 50 * 1024 * 1024; // 50 MB
/** Image directory for the default managed root. */
const ATTACHMENTS_DIR = '.attachments';
/** Image directory for repo-folder roots (co-located in the repo). */
const IMAGES_DIR = '.images';

/** An attachment refused, with the HTTP-style status of the reason. */
export class NoteAttachmentError extends Error {
    constructor(message: string, readonly statusCode: number) {
        super(message);
        this.name = 'NoteAttachmentError';
    }
}

/**
 * Return the image storage directory name for the given root.
 * Default root uses `.attachments`; repo-folder roots use `.images`.
 */
function getImageDirName(resolved: ResolvedNotesRoot): string {
    return resolved.isDefault ? ATTACHMENTS_DIR : IMAGES_DIR;
}

/**
 * Store an attachment in a notes root under a fresh name. Only the extension of
 * `fileName` is used (it must be an image or PDF type); the answer is the
 * root-relative path the note references.
 */
export async function saveNoteAttachment(
    dataDir: string,
    ws: WorkspaceInfo,
    root: string | undefined,
    fileName: string,
    data: Buffer,
): Promise<{ path: string; rootId: string }> {
    const rawExt = path.extname(fileName).toLowerCase();
    const ext = rawExt === '.jpeg' ? '.jpg' : rawExt;
    if (!ALLOWED_EXTENSIONS.has(ext)) {
        throw new NoteAttachmentError(`File type "${rawExt || fileName}" is not allowed. Allowed: ${[...ALLOWED_EXTENSIONS].join(', ')}`, 400);
    }
    // PDFs get a larger cap than images.
    const isPdf = ext === '.pdf';
    const maxSize = isPdf ? MAX_PDF_SIZE_BYTES : MAX_IMAGE_SIZE_BYTES;
    if (data.length > maxSize) {
        const label = isPdf ? 'PDF' : 'Image';
        throw new NoteAttachmentError(`${label} too large (${Math.round(data.length / 1024 / 1024)}MB). Maximum: ${maxSize / 1024 / 1024}MB`, 400);
    }

    const prefs = readRepoPreferences(dataDir, ws.id);
    const resolved = resolveNotesRoot(dataDir, ws.id, ws.rootPath, root, prefs.additionalNotesRoots);
    if (isRootResolveError(resolved)) {throw new NoteAttachmentError(resolved.error, resolved.statusCode);}

    const imgDirName = getImageDirName(resolved);
    const safeImageDir = resolved.isDefault
        ? undefined
        : await loadNativeNotesFs().resolveSafeNotesPath(resolved.absolutePath, imgDirName);
    if (safeImageDir && isNativeNotesPathError(safeImageDir)) {
        throw new NoteAttachmentError(safeImageDir.error, safeImageDir.statusCode);
    }
    const attachmentsDir = safeImageDir?.absolutePath ?? path.join(resolved.absolutePath, imgDirName);

    await fs.promises.mkdir(attachmentsDir, { recursive: true });
    const storedName = `${crypto.randomUUID()}${ext}`;
    await fs.promises.writeFile(path.join(attachmentsDir, storedName), data);
    return { path: `${imgDirName}/${storedName}`, rootId: resolved.rootId };
}

// ============================================================================
// Route Registration
// ============================================================================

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
        const imagePath = query.get('path') ?? '';
        const rootParam = query.get('name') || undefined;

        if (!imagePath) {
            return sendError(res, 400, 'Missing "path" query parameter');
        }

        // Resolve notes root (default or repo-folder)
        const prefs = readRepoPreferences(dataDir, ws.id);
        const resolved = resolveNotesRoot(dataDir, ws.id, ws.rootPath, rootParam, prefs.additionalNotesRoots);
        if (isRootResolveError(resolved)) {
            return sendError(res, resolved.statusCode, resolved.error);
        }

        const notesRoot = resolved.absolutePath;
        const imgDirName = getImageDirName(resolved);
        const imgDir = path.join(notesRoot, imgDirName);
        let resolvedPath: string;
        if (resolved.isDefault) {
            resolvedPath = path.resolve(notesRoot, imagePath);
            if (!isWithinDirectory(resolvedPath, notesRoot)) {
                return sendError(res, 403, 'Access denied: path is outside notes directory');
            }
            if (!isWithinDirectory(resolvedPath, imgDir)) {
                return sendError(res, 403, `Access denied: path must be within ${imgDirName} directory`);
            }
        } else {
            const safePath = await loadNativeNotesFs().resolveSafeNotesPath(notesRoot, imagePath);
            if (isNativeNotesPathError(safePath)) {
                return sendError(res, safePath.statusCode, safePath.error);
            }
            const imagePrefix = `${imgDirName}/`;
            if (!safePath.relativePath.startsWith(imagePrefix)) {
                return sendError(res, 403, `Access denied: path must be within ${imgDirName} directory`);
            }
            const safeImagePath = await loadNativeNotesFs().resolveSafeNotesPath(
                imgDir,
                safePath.relativePath.slice(imagePrefix.length),
            );
            if (isNativeNotesPathError(safeImagePath)) {
                return sendError(res, safeImagePath.statusCode, safeImagePath.error);
            }
            resolvedPath = safeImagePath.absolutePath;
        }

        const served = serveStaticFile(resolvedPath, res);
        if (!served) {
            return sendError(res, 404, 'Image not found');
        }
    });
}
