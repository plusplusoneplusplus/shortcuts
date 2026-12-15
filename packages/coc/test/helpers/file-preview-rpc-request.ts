/**
 * Runs a request written against the old `/api/workspaces/:ws/files/preview`
 * JSON wire (previews and `resolve=true`) and `/files/html/resolve` through
 * FileService PreviewFile / ResolveFile on the same server, via coc-api's
 * facade, and answers in that wire's shape: the HTTP status the route used to
 * send and its JSON body. Downloads (`download=true` without `resolve`) are
 * `GET /api/raw` bytes: `rawDownloadUrl` rewrites those URLs.
 */

import { Code, ConnectError } from '@connectrpc/connect';
import { FileService, createCocClient, createCocTransport, createFilePreviewFacade } from '@plusplusoneplusplus/coc-api';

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
    const files = createFilePreviewFacade(createCocClient(FileService, createCocTransport({ baseUrl: parsed.origin })));
    try {
        if (m[2] === 'html/resolve') {return json(200, await files.resolveWorkspaceHtml(ws, filePath));}
        if (parsed.searchParams.get('resolve') === 'true') {return json(200, await files.resolveWorkspaceFile(ws, filePath));}
        const lines = parsed.searchParams.get('lines');
        const parsedLines = lines === null || lines === '' ? undefined : Number.parseInt(lines, 10);
        return json(200, await files.previewWorkspaceFile(ws, filePath, { lines: Number.isNaN(parsedLines) ? undefined : parsedLines }));
    } catch (err) {
        if (err instanceof ConnectError) {return json(STATUS[err.code] ?? 500, { error: err.rawMessage });}
        throw err;
    }
}
