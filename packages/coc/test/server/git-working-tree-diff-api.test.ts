/**
 * Tests for:
 * - GET /api/workspaces/:id/git/changes/files/{path}/diff?stage=staged|unstaged
 *
 * Mocks the patch transport boundary to verify HTTP contracts.
 */

import { describe, it, expect, beforeAll, afterAll, vi, beforeEach } from 'vitest';
import * as http from 'http';
import { NativeAddonLoadError } from '@plusplusoneplusplus/coc-native';
import { createRouter } from '../../src/server/shared/router';
import { registerApiRoutes } from '../../src/server/core/api-handler';
import { registerGitRestRoutes } from './helpers/git-rest-routes';
import type { Route } from '../../src/server/types';
import { createMockProcessStore } from './helpers/mock-process-store';
import type { MockProcessStore } from './helpers/mock-process-store';

// ============================================================================
// Mock patch transport and WorkingTreeService
// ============================================================================

const mockLoadPatch = vi.fn();
const mockGetAllChanges = vi.fn();

vi.mock('@plusplusoneplusplus/forge', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@plusplusoneplusplus/forge')>();
    return {
        ...actual,
        loadWorkingTreePatch: (...args: unknown[]) => mockLoadPatch(...args),
        WorkingTreeService: vi.fn().mockImplementation(function () { return ({
            getAllChanges: mockGetAllChanges,
            stageFile: vi.fn().mockResolvedValue({ success: true }),
            unstageFile: vi.fn().mockResolvedValue({ success: true }),
            discardChanges: vi.fn().mockResolvedValue({ success: true }),
            deleteUntrackedFile: vi.fn().mockResolvedValue({ success: true }),
        }); }),
    };
});

// ============================================================================
// Test Helpers
// ============================================================================

function request(
    url: string,
    options: { method?: string; body?: string; headers?: Record<string, string> } = {},
): Promise<{ status: number; body: string; json: () => any }> {
    return new Promise((resolve, reject) => {
        const parsed = new URL(url);
        const req = http.request(
            {
                hostname: parsed.hostname,
                port: parsed.port,
                path: parsed.pathname + parsed.search,
                method: options.method || 'GET',
                headers: { 'Content-Type': 'application/json', ...options.headers },
            },
            (res) => {
                const chunks: Buffer[] = [];
                res.on('data', (chunk) => chunks.push(chunk));
                res.on('end', () => {
                    const bodyStr = Buffer.concat(chunks).toString('utf-8');
                    resolve({
                        status: res.statusCode || 0,
                        body: bodyStr,
                        json: () => JSON.parse(bodyStr),
                    });
                });
            },
        );
        req.on('error', reject);
        if (options.body) { req.write(options.body); }
        req.end();
    });
}

// ============================================================================
// Fixtures
// ============================================================================

const WORKSPACE_ID = 'ws-changes-diff-test';
const WORKSPACE_ROOT = '/test/repo';
const UNKNOWN_WORKSPACE = 'ws-nonexistent';

const STAGED_DIFF = `diff --git a/src/foo.ts b/src/foo.ts
index abc1234..def5678 100644
--- a/src/foo.ts
+++ b/src/foo.ts
@@ -1,3 +1,4 @@
+import { bar } from './bar';
 export function foo() {}`;

const UNSTAGED_DIFF = `diff --git a/src/foo.ts b/src/foo.ts
index def5678..aaa1111 100644
--- a/src/foo.ts
+++ b/src/foo.ts
@@ -1,4 +1,5 @@
+// work in progress
 import { bar } from './bar';
 export function foo() {}`;

// ============================================================================
// Test Suite
// ============================================================================

describe('GET /api/workspaces/:id/git/changes/files/*/diff', () => {
    let server: http.Server;
    let port: number;
    let store: MockProcessStore;

    const base = () => `http://127.0.0.1:${port}`;

    beforeAll(async () => {
        store = createMockProcessStore();
        (store.getWorkspaces as any).mockResolvedValue([
            { id: WORKSPACE_ID, name: 'Test Repo', rootPath: WORKSPACE_ROOT },
        ]);

        const routes: Route[] = [];
        registerApiRoutes(routes, store);
        registerGitRestRoutes(routes, { store: store });
        const handleRequest = createRouter({ routes, spaHtml: '<html></html>' });
        server = http.createServer(handleRequest);
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        port = (server.address() as any).port;
    });

    afterAll(async () => {
        await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    beforeEach(() => {
        mockLoadPatch.mockReset();
        mockGetAllChanges.mockReset();
    });

    it('returns staged diff when stage=staged', async () => {
        mockLoadPatch.mockResolvedValue({ content: { raw: STAGED_DIFF } });

        const filePath = encodeURIComponent('src/foo.ts');
        const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/changes/files/${filePath}/diff?stage=staged`);

        expect(res.status).toBe(200);
        const data = res.json();
        expect(data.diff).toBe(STAGED_DIFF);
        expect(data.path).toBe('src/foo.ts');
        expect(mockLoadPatch).toHaveBeenCalledWith(WORKSPACE_ROOT, 'staged', 'src/foo.ts', { contextLines: 99999, maxLines: 100000, signal: expect.any(AbortSignal) });
    });

    it('returns unstaged diff when stage=unstaged', async () => {
        mockLoadPatch.mockResolvedValue({ content: { raw: UNSTAGED_DIFF } });

        const filePath = encodeURIComponent('src/foo.ts');
        const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/changes/files/${filePath}/diff?stage=unstaged`);

        expect(res.status).toBe(200);
        const data = res.json();
        expect(data.diff).toBe(UNSTAGED_DIFF);
        expect(mockLoadPatch).toHaveBeenCalledWith(WORKSPACE_ROOT, 'unstaged', 'src/foo.ts', { contextLines: 99999, maxLines: 100000, signal: expect.any(AbortSignal) });
    });

    it('uses unstaged patches when stage param is absent', async () => {
        mockLoadPatch.mockResolvedValue({ content: { raw: '' } });

        const filePath = encodeURIComponent('src/bar.ts');
        const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/changes/files/${filePath}/diff`);

        expect(res.status).toBe(200);
        expect(mockLoadPatch).toHaveBeenCalledWith(WORKSPACE_ROOT, 'unstaged', 'src/bar.ts', { contextLines: 99999, maxLines: 100000, signal: expect.any(AbortSignal) });
    });

    it('returns empty diff when service returns empty string', async () => {
        mockLoadPatch.mockResolvedValue({ content: { raw: '' } });

        const filePath = encodeURIComponent('src/new.ts');
        const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/changes/files/${filePath}/diff?stage=staged`);

        expect(res.status).toBe(200);
        const data = res.json();
        expect(data.diff).toBe('');
    });

    it('surfaces missing native capability instead of an empty patch', async () => {
        mockLoadPatch.mockRejectedValue(new NativeAddonLoadError('Rebuild: npm run build:native -w packages/coc-native'));
        const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/changes/files/foo/diff`);
        expect(res.status).toBe(500);
        expect(res.json().error).toContain('npm run build:native');
    });

    it('returns 404 for unknown workspace', async () => {
        const filePath = encodeURIComponent('src/foo.ts');
        const res = await request(`${base()}/api/workspaces/${UNKNOWN_WORKSPACE}/git/changes/files/${filePath}/diff?stage=staged`);
        expect(res.status).toBe(404);
    });

    it('handles nested file paths', async () => {
        mockLoadPatch.mockResolvedValue({ content: { raw: STAGED_DIFF } });

        const filePath = encodeURIComponent('packages/core/src/utils/helper.ts');
        const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/changes/files/${filePath}/diff?stage=staged`);

        expect(res.status).toBe(200);
        const data = res.json();
        expect(data.path).toBe('packages/core/src/utils/helper.ts');
        expect(mockLoadPatch).toHaveBeenCalledWith(WORKSPACE_ROOT, 'staged', 'packages/core/src/utils/helper.ts', { contextLines: 99999, maxLines: 100000, signal: expect.any(AbortSignal) });
    });

    it('returns empty diff gracefully for ordinary Git errors', async () => {
        mockLoadPatch.mockRejectedValue(new Error('git error'));

        const filePath = encodeURIComponent('src/broken.ts');
        const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/git/changes/files/${filePath}/diff?stage=staged`);

        expect(res.status).toBe(200);
        const data = res.json();
        expect(data.diff).toBe('');
    });
});
