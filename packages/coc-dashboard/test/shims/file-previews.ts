import { vi } from 'vitest';

// File previews go over FileService.GetFile with a view (fetchFilePreview), but
// component tests fake them the REST-era way: as `client.tasks.previewWorkspaceFile`
// / `resolveWorkspaceFile` / `resolveWorkspaceHtml` on the client they hand in, or
// by answering the old `/workspaces/:id/files/preview` (and `/files/html/resolve`)
// paths through `client.request`. Route `fetchFilePreview` to those fakes and turn
// their JSON into the proto FilePreview; a client with neither uses the real RPC.
// Tests of fetchFilePreview itself call `vi.unmock` on it.
type FakeClient = {
    tasks?: Record<string, unknown>;
    request?: (path: string, options?: Record<string, unknown>) => Promise<unknown>;
};

vi.mock('../../src/react/shared/file-viewer/fetchFilePreview', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/react/shared/file-viewer/fetchFilePreview')>();
    const { create } = await import('@bufbuild/protobuf');
    const { FilePreviewSchema, FileView, PreviewKind } = await import('@plusplusoneplusplus/coc-api');
    const KINDS: Record<string, number> = {
        file: PreviewKind.FILE, directory: PreviewKind.DIRECTORY, image: PreviewKind.IMAGE, 'image-too-large': PreviewKind.IMAGE_TOO_LARGE,
    };
    const bytes = (b64: unknown) => typeof b64 === 'string' ? Uint8Array.from(atob(b64), c => c.charCodeAt(0)) : new Uint8Array();
    /** A REST-era preview answer as a FilePreview. */
    const toProto = (json: unknown) => {
        const j = (json ?? {}) as Record<string, any>;
        const image = j.type === 'image';
        return create(FilePreviewSchema, {
            kind: KINDS[j.type as string] ?? PreviewKind.FILE,
            path: j.path ?? '', resolvedRepoId: j.resolvedWorkspaceId ?? '', name: j.fileName ?? j.dirName ?? '',
            size: BigInt(j.size ?? 0), lines: Array.isArray(j.lines) ? j.lines : [], totalLines: j.totalLines ?? 0,
            truncated: j.truncated === true, language: j.language ?? '', mtimeMs: j.mtime ?? 0,
            ...(!image && typeof j.content === 'string' ? { content: j.content } : {}),
            mimeType: j.mimeType ?? '', data: image ? bytes(j.content) : new Uint8Array(),
            entries: Array.isArray(j.entries) ? j.entries.map((e: any) => ({ name: e.name, isDir: e.isDirectory === true })) : [],
            totalEntries: j.totalEntries ?? 0,
        });
    };
    const url = (ws: string, suffix: string) => `/workspaces/${encodeURIComponent(ws)}${suffix}`;
    return {
        ...actual,
        fetchFilePreview: (async (client: FakeClient, ws: string, path: string, options: { view?: number; lines?: number; signal?: AbortSignal } = {}) => {
            const view = options.view ?? FileView.PREVIEW;
            const method = view === FileView.STAT ? 'resolveWorkspaceFile' : view === FileView.HTML ? 'resolveWorkspaceHtml' : 'previewWorkspaceFile';
            const faked = client.tasks?.[method];
            const signal = options.signal ? { signal: options.signal } : {};
            if (typeof faked === 'function') {
                const args = method === 'previewWorkspaceFile' && options.lines !== undefined ? [ws, path, { lines: options.lines }] : [ws, path];
                return toProto(await faked.apply(client.tasks, args));
            }
            if (typeof client.request !== 'function') {
                if ('options' in (client as object)) {return actual.fetchFilePreview(client as never, ws, path, options as never);}
                throw new Error(`fetchFilePreview (${method}) is not faked in this test`);
            }
            if (view === FileView.HTML) {return toProto(await client.request(url(ws, '/files/html/resolve'), { query: { path }, ...signal }));}
            const query = view === FileView.STAT ? { path, resolve: true } : options.lines === undefined ? { path } : { path, lines: options.lines };
            return toProto(await client.request(url(ws, '/files/preview'), { query, ...signal }));
        }) as typeof actual.fetchFilePreview,
    };
});
