import { vi } from 'vitest';

// File previews go over FileService PreviewFile / ResolveFile, but component tests
// fake them as `client.tasks.previewWorkspaceFile` / `resolveWorkspaceHtml`, or answer
// the old `/workspaces/:id/files/preview` (and `/files/html/resolve`) REST paths
// through `client.request` / fetch. Route `filePreviews(client)` to those fakes.
// Tests of api/filePreviews itself call `vi.unmock` on it.
type FakeClient = {
    tasks?: Record<string, unknown>;
    request?: (path: string, options?: Record<string, unknown>) => Promise<unknown>;
};

const fileUrl = (ws: string, suffix: string) => `/workspaces/${encodeURIComponent(ws)}${suffix}`;

function fakeOrRequest(client: FakeClient, method: string, fallback: () => Promise<unknown>, ...args: unknown[]): Promise<unknown> {
    const faked = client.tasks?.[method];
    if (typeof faked === 'function') return Promise.resolve(faked.apply(client.tasks, args));
    if (typeof client.request !== 'function') return Promise.reject(new Error(`filePreviews.${method} is not faked in this test`));
    return fallback();
}

vi.mock('../../src/react/api/filePreviews', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/react/api/filePreviews')>();
    return {
        ...actual,
        filePreviews: ((client: FakeClient) => ({
            previewWorkspaceFile: (ws: string, path: string, options?: { lines?: number; signal?: AbortSignal }) => {
                const lines = options?.lines;
                return fakeOrRequest(client, 'previewWorkspaceFile', () => client.request!(fileUrl(ws, '/files/preview'), {
                    query: lines === undefined ? { path } : { path, lines },
                    ...(options?.signal ? { signal: options.signal } : {}),
                }), ...(lines === undefined ? [ws, path] : [ws, path, { lines }]));
            },
            resolveWorkspaceFile: (ws: string, path: string, options?: { signal?: AbortSignal }) =>
                fakeOrRequest(client, 'resolveWorkspaceFile', () => client.request!(fileUrl(ws, '/files/preview'), {
                    query: { path, resolve: true },
                    ...(options?.signal ? { signal: options.signal } : {}),
                }), ws, path),
            resolveWorkspaceHtml: (ws: string, path: string, options?: { signal?: AbortSignal }) =>
                fakeOrRequest(client, 'resolveWorkspaceHtml', () => client.request!(fileUrl(ws, '/files/html/resolve'), {
                    query: { path },
                    ...(options?.signal ? { signal: options.signal } : {}),
                }), ws, path),
        })) as unknown as typeof actual.filePreviews,
    };
});
