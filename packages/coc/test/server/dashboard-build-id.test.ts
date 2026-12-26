/**
 * Dashboard build id — the identity an open tab compares with /api/health to
 * tell whether the server now serves different dashboard code.
 *
 * It must stay the same across a server restart with the same bundle,
 * and change when the bundle content changes.
 */

import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const distDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-dashboard-build-'));

type DistModule = typeof import('../../src/server/spa/dashboard-dist');

function writeBundle(js: string, css: string, mtimeSeconds: number): void {
    const jsPath = path.join(distDir, 'bundle.js');
    const cssPath = path.join(distDir, 'bundle.css');
    fs.writeFileSync(jsPath, js);
    fs.writeFileSync(cssPath, css);
    // Explicit mtimes so the mtime cache sees every rewrite.
    fs.utimesSync(jsPath, mtimeSeconds, mtimeSeconds);
    fs.utimesSync(cssPath, mtimeSeconds, mtimeSeconds);
}

/** A fresh module import stands in for a restarted server process. */
async function startServerProcess(): Promise<DistModule> {
    vi.resetModules();
    return import('../../src/server/spa/dashboard-dist');
}

describe('getDashboardBuildId', () => {
    beforeEach(() => {
        writeBundle('console.log("v1");', 'body{color:red}', 1_000);
    });

    afterAll(() => {
        fs.rmSync(distDir, { recursive: true, force: true });
    });

    it('stays the same across a restart with the same bundle', async () => {
        const first = (await startServerProcess()).getDashboardBuildId(distDir);
        expect(first).toMatch(/^[0-9a-f]{16}$/);
        expect((await startServerProcess()).getDashboardBuildId(distDir)).toBe(first);
    });

    it('changes when the bundle is rebuilt with different code, even without a restart', async () => {
        const mod = await startServerProcess();
        const before = mod.getDashboardBuildId(distDir);
        writeBundle('console.log("v2");', 'body{color:red}', 2_000);
        const afterJs = mod.getDashboardBuildId(distDir);
        expect(afterJs).not.toBe(before);
        writeBundle('console.log("v2");', 'body{color:blue}', 3_000);
        expect(mod.getDashboardBuildId(distDir)).not.toBe(afterJs);
    });
});
