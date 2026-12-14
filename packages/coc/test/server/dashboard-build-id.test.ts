/**
 * Dashboard build id — the identity an open tab compares with /api/health to
 * tell whether the server now serves different dashboard code.
 *
 * It must stay the same across a server restart with the same bundle (unlike
 * the SPA ETag, which has a per-process nonce) and across config revisions,
 * and change when the bundle content changes.
 */

import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const distDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-dashboard-build-'));

vi.mock('../../src/server/spa/dashboard-dist', () => ({ DASHBOARD_DIST_DIR: distDir }));

type TemplateModule = typeof import('../../src/server/spa/html-template');

function writeBundle(js: string, css: string, mtimeSeconds: number): void {
    const jsPath = path.join(distDir, 'bundle.js');
    const cssPath = path.join(distDir, 'bundle.css');
    fs.writeFileSync(jsPath, js);
    fs.writeFileSync(cssPath, css);
    // Explicit mtimes so the template's mtime cache sees every rewrite.
    fs.utimesSync(jsPath, mtimeSeconds, mtimeSeconds);
    fs.utimesSync(cssPath, mtimeSeconds, mtimeSeconds);
}

/** A fresh module import stands in for a restarted server process. */
async function startServerProcess(): Promise<TemplateModule> {
    vi.resetModules();
    return import('../../src/server/spa/html-template');
}

function embeddedBuildId(html: string): string | undefined {
    return html.match(/buildId: '([0-9a-f]{16})'/)?.[1];
}

describe('getDashboardBuildId', () => {
    beforeEach(() => {
        writeBundle('console.log("v1");', 'body{color:red}', 1_000);
    });

    afterAll(() => {
        fs.rmSync(distDir, { recursive: true, force: true });
    });

    it('embeds the build id in the page config', async () => {
        const mod = await startServerProcess();
        const buildId = mod.getDashboardBuildId();
        expect(buildId).toMatch(/^[0-9a-f]{16}$/);
        expect(embeddedBuildId(mod.generateDashboardHtml())).toBe(buildId);
        expect(embeddedBuildId(mod.generateDashboardHtml({ inlineAssets: true }))).toBe(buildId);
    });

    it('stays the same across a restart with the same bundle, while the ETag changes', async () => {
        const first = await startServerProcess();
        const firstBuild = first.getDashboardBuildId();
        const firstETag = first.getBundleETag();
        const restarted = await startServerProcess();
        expect(restarted.getDashboardBuildId()).toBe(firstBuild);
        expect(restarted.getBundleETag()).not.toBe(firstETag);
    });

    it('ignores config revisions', async () => {
        const mod = await startServerProcess();
        const before = mod.getDashboardBuildId();
        mod.getBundleETag(7);
        expect(mod.getDashboardBuildId()).toBe(before);
    });

    it('changes when the bundle is rebuilt with different code, even without a restart', async () => {
        const mod = await startServerProcess();
        const before = mod.getDashboardBuildId();
        writeBundle('console.log("v2");', 'body{color:red}', 2_000);
        const afterJs = mod.getDashboardBuildId();
        expect(afterJs).not.toBe(before);
        writeBundle('console.log("v2");', 'body{color:blue}', 3_000);
        expect(mod.getDashboardBuildId()).not.toBe(afterJs);
    });
});
