/**
 * Page-level fakes for task file reads, which go over FileService's TASKS root
 * (`POST /rpc/coc.v1.FileService/GetFile`) instead of the old
 * `/api/workspaces/:id/tasks/content` route. Other FileService calls fall
 * through to the real server.
 */

import type { Page, Route } from '@playwright/test';

export interface FakeTaskContent {
    content: string;
    mtime?: number;
    /** Answer with this HTTP status (Connect error) instead. */
    status?: number;
}

/** Calls `answer(path)` for every task file read and fulfils it as a GetFile reply. */
export async function routeTaskContent(page: Page, answer: (path: string, route: Route) => FakeTaskContent): Promise<void> {
    await page.route('**/rpc/coc.v1.FileService/GetFile', (route) => {
        let req: { root?: { kind?: string }; path?: string } = {};
        try { req = JSON.parse(route.request().postData() ?? '{}'); } catch { /* not JSON */ }
        if (req.root?.kind !== 'ROOT_KIND_TASKS') {return route.fallback();}
        const path = req.path ?? '';
        const reply = answer(path, route);
        if (reply.status && reply.status >= 400) {
            return route.fulfill({ status: reply.status, contentType: 'application/json', body: JSON.stringify({ code: 'not_found', message: 'Not found' }) });
        }
        const mtime = reply.mtime ?? 1_700_000_000_000;
        return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
                file: { path, name: path.slice(path.lastIndexOf('/') + 1), revision: String(mtime) },
                content: reply.content,
                mimeType: 'text/markdown',
            }),
        });
    });
}
