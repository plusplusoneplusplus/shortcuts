/**
 * Runs a request written against the old `/api/workspaces/:ws/files/preview`
 * JSON wire (previews and `resolve=true`) and `/files/html/resolve` through
 * FileService.GetFile with a view on the same server, and answers in that
 * wire's shape: the HTTP status the route used to
 * send and its JSON body. Downloads (`download=true` without `resolve`) are
 * `GET /api/raw` bytes: `rawDownloadUrl` rewrites those URLs.
 */

import { Code, ConnectError } from '@connectrpc/connect';
import { FileService, FileView, PreviewKind, RootKind, createCocClient, createCocTransport, type FilePreview } from '@plusplusoneplusplus/coc-api';

/** A FilePreview in the old preview JSON shape. */
function previewJson(p: FilePreview) {
    const base = { path: p.path, resolvedWorkspaceId: p.resolvedRepoId };
    switch (p.kind) {
        case PreviewKind.DIRECTORY:
            return { type: 'directory', ...base, dirName: p.name, entries: p.entries.map(e => ({ name: e.name, isDirectory: e.isDir })), totalEntries: p.totalEntries, truncated: p.truncated };
        case PreviewKind.IMAGE:
            return { type: 'image', ...base, fileName: p.name, mimeType: p.mimeType, content: Buffer.from(p.data).toString('base64'), size: Number(p.size) };
        case PreviewKind.IMAGE_TOO_LARGE:
            return { type: 'image-too-large', ...base, fileName: p.name, size: Number(p.size) };
        default:
            return {
                type: 'file', ...base, fileName: p.name, lines: p.lines, totalLines: p.totalLines, truncated: p.truncated,
                language: p.language, mtime: p.mtimeMs, ...(p.content !== undefined ? { content: p.content } : {}),
            };
    }
}

export interface FilePreviewWireResponse {
    status: number;
    body: string;
}

const PREVIEW = /^\/api\/workspaces\/([^/]+)\/files\/(preview|html\/resolve)$/;

/** Whether a URL names the old preview / resolve JSON routes (a download that also asks to resolve resolved). */
export function isFilePreviewUrl(url: string): boolean {
    const parsed = new URL(url);
    return PREVIEW.test(parsed.pathname)
        && (parsed.searchParams.get('download') !== 'true' || parsed.searchParams.get('resolve') === 'true');
}

/**
 * The `GET /api/raw` URL for an old `files/preview?download=true` URL, or
 * undefined when the URL is not such a download.
 */
export function rawDownloadUrl(url: string): string | undefined {
    const parsed = new URL(url);
    const m = PREVIEW.exec(parsed.pathname);
    if (!m || m[2] !== 'preview' || parsed.searchParams.get('download') !== 'true' || parsed.searchParams.get('resolve') === 'true') {return undefined;}
    const raw = new URLSearchParams({ root: 'repo', id: decodeURIComponent(m[1]), download: '1' });
    const filePath = parsed.searchParams.get('path');
    if (filePath !== null) {raw.set('path', filePath);}
    return `${parsed.origin}/api/raw?${raw}`;
}

const STATUS: Partial<Record<Code, number>> = {
    [Code.InvalidArgument]: 400,
    [Code.PermissionDenied]: 403,
    [Code.NotFound]: 404,
    [Code.Internal]: 500,
};

const json = (status: number, body: unknown): FilePreviewWireResponse => ({ status, body: JSON.stringify(body) });

export async function filePreviewRequest(url: string): Promise<FilePreviewWireResponse> {
    const parsed = new URL(url);
    const m = PREVIEW.exec(parsed.pathname);
    if (!m) {throw new Error(`not a file preview URL: ${url}`);}
    const ws = decodeURIComponent(m[1]);
    const filePath = parsed.searchParams.get('path') ?? '';
    if (!filePath) {return json(400, { error: 'Missing required query parameter: path' });}
    const files = createCocClient(FileService, createCocTransport({ baseUrl: parsed.origin }));
    const view = async (v: FileView, lines?: number) =>
        (await files.getFile({ root: { kind: RootKind.REPO, id: ws }, path: filePath, view: v, lines })).preview!;
    try {
        if (m[2] === 'html/resolve') {return json(200, { path: (await view(FileView.HTML)).path });}
        if (parsed.searchParams.get('resolve') === 'true') {
            const r = await view(FileView.STAT);
            return json(200, { type: r.kind === PreviewKind.DIRECTORY ? 'directory' : 'file', path: r.path, resolvedWorkspaceId: r.resolvedRepoId, fileName: r.name, size: Number(r.size) });
        }
        const lines = parsed.searchParams.get('lines');
        const parsedLines = lines === null || lines === '' ? undefined : Number.parseInt(lines, 10);
        return json(200, previewJson(await view(FileView.PREVIEW, Number.isNaN(parsedLines) ? undefined : parsedLines)));
    } catch (err) {
        if (err instanceof ConnectError) {return json(STATUS[err.code] ?? 500, { error: err.rawMessage });}
        throw err;
    }
}
