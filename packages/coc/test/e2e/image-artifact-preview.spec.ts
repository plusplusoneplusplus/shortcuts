import { test, expect, type Page } from '@playwright/test';
import { build } from 'esbuild';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

let script: string;
let css: string;

test.beforeAll(async () => {
    css = await readFile(path.resolve('../coc-dashboard/dist/bundle.css'), 'utf8');
    const result = await build({
        stdin: {
            resolveDir: process.cwd(), loader: 'tsx', contents: `
                import React from 'react';
                import { createRoot } from 'react-dom/client';
                import { TurnArtifactCards, ChatArtifactOpenerProvider } from '../coc-dashboard/src/react/shared/ArtifactCard';
                import { UnifiedPanelHostProvider } from '../coc-dashboard/src/react/features/repo-detail/unified-right-panel/unifiedPanelHost';
                import { registerCloneBaseUrls } from '../coc-dashboard/src/react/repos/cloneRegistry';
                import { WorkspaceOwnerContext } from '../coc-dashboard/src/react/repos/workspaceOwnerContext';
                const remote = location.search.includes('remote');
                const projects = location.search.includes('projects');
                const workspaceId = remote ? 'remote:arm:sandbox-fixture' : 'sandbox-fixture';
                if (remote) registerCloneBaseUrls([{ workspaceId: 'project', serverId: 'arm', baseUrl: 'https://remote.test' }]);
                function Fixture() {
                    const [artifacts, setArtifacts] = React.useState([
                        { artifactId: 'image-1', title: 'Preview one', kind: 'image', revision: 1 },
                        { artifactId: 'image-2', title: 'Preview two', kind: 'image', revision: 1 },
                        { artifactId: 'doc-1', title: 'Document', kind: 'markdown', revision: 1 },
                    ]);
                    return <WorkspaceOwnerContext.Provider value={{
                        workspaceId: 'sandbox-fixture', selectionId: workspaceId,
                        baseUrl: remote ? 'https://remote.test' : undefined,
                    }}>
                        <UnifiedPanelHostProvider host={projects ? null : { workspaceId, chatId: 'chat' }}>
                            <ChatArtifactOpenerProvider value={projects ? ref => { window.opened = ref.artifactId; return true; } : null}>
                                <button id="before">Before cards</button>
                                <main style={{ width: 'min(384px, calc(100vw - 32px))', margin: '24px 16px' }}>
                                    <TurnArtifactCards artifacts={artifacts} content="" workspaceId={workspaceId} chatId="chat" />
                                </main>
                                <button id="replace" onClick={() => setArtifacts([{ artifactId: 'image-3', title: 'Preview three', kind: 'image', revision: 1 }])}>Replace</button>
                                <div style={{ height: 1000 }} />
                            </ChatArtifactOpenerProvider>
                        </UnifiedPanelHostProvider>
                    </WorkspaceOwnerContext.Provider>;
                }
                createRoot(document.getElementById('fixture')).render(<Fixture />);
            `,
        },
        bundle: true, write: false, format: 'iife', platform: 'browser', jsx: 'automatic',
        loader: { '.css': 'empty' },
    });
    script = result.outputFiles[0].text;
});

async function mount(page: Page, options: { projects?: boolean; dark?: boolean; remote?: boolean; origin?: string } = {}) {
    const origin = options.origin ?? 'http://fixture.test';
    const requests: { url: string; path: string }[] = [];
    const images = await page.evaluate(() => [[640, 360], [360, 640]].map(([width, height]) => {
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const context = canvas.getContext('2d')!;
        context.fillStyle = '#eeecfc';
        context.fillRect(0, 0, width, height);
        context.fillStyle = '#5b4bdb';
        context.fillRect(0, 0, width, 64);
        context.font = '24px sans-serif';
        context.fillStyle = 'white';
        context.fillText('Image artifact', 24, 42);
        context.fillStyle = '#252526';
        context.fillText(`${width} x ${height}`, 24, 112);
        context.fillStyle = '#8577f5';
        context.fillRect(24, 144, width - 48, height - 168);
        return canvas.toDataURL('image/png').split(',')[1];
    }));
    await page.route('**/rpc/coc.v1.FileService/GetFile', async route => {
        const requestPath = route.request().postDataJSON().path;
        requests.push({ url: route.request().url(), path: requestPath });
        const artifactId = JSON.parse(Buffer.from(requestPath, 'base64url').toString())[2];
        await route.fulfill({
            contentType: 'application/json',
            headers: { 'Access-Control-Allow-Origin': '*' },
            body: JSON.stringify({ file: { name: 'Preview', document: { format: 'image', mimeType: 'image/png' } }, content: images[artifactId === 'image-2' ? 1 : 0] }),
        });
    });
    await page.route(`${origin}/**`, route => route.request().resourceType() === 'document'
        ? route.fulfill({ contentType: 'text/html', body: '<meta name="viewport" content="width=device-width, initial-scale=1"><div id="fixture"></div>' })
        : route.fallback());
    await page.goto(`${origin}/?${options.projects ? 'projects' : 'classic'}${options.remote ? '&remote' : ''}`);
    await page.evaluate(dark => document.documentElement.classList.toggle('dark', dark), !!options.dark);
    await page.evaluate(dark => {
        document.body.style.background = dark ? '#1e1e1e' : '#fff';
        document.body.style.color = dark ? '#ccc' : '#1e1e1e';
    }, !!options.dark);
    await page.addStyleTag({ content: css });
    await page.addScriptTag({ content: script });
    await expect(page.getByTestId('artifact-card')).toHaveCount(3);
    return requests;
}

const imageCard = (page: Page, n = 1) => page.locator(`[data-artifact-id="image-${n}"]`);
const preview = (page: Page) => page.getByTestId('image-artifact-preview');

async function bounded(page: Page) {
    await expect(preview(page)).toBeVisible();
    const box = await preview(page).boundingBox();
    const viewport = page.viewportSize()!;
    expect(box).not.toBeNull();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.y).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(viewport.width);
    expect(box!.y + box!.height).toBeLessThanOrEqual(viewport.height);
    const img = preview(page).locator('img');
    await expect(img).toBeVisible();
    expect(await img.evaluate(el => getComputedStyle(el).objectFit)).toBe('contain');
}

for (const projects of [false, true]) {
    for (const dark of [false, true]) {
        test(`${projects ? 'Projects' : 'classic'}, ${dark ? 'dark' : 'light'}: hover, focus, Escape and Open`, async ({ page }) => {
            const requests = await mount(page, { projects, dark });
            expect(requests).toEqual([]);
            const before = await imageCard(page).boundingBox();
            await imageCard(page).hover();
            await bounded(page);
            expect(await preview(page).locator('img').evaluate(img => img.naturalWidth / img.naturalHeight)).toBe(640 / 360);
            expect(await imageCard(page).boundingBox()).toEqual(before);
            expect(requests).toHaveLength(1);
            await page.screenshot({ path: test.info().outputPath('hover.png') });
            const box = await preview(page).boundingBox();
            await page.mouse.move(box!.x + 20, box!.y + 20);
            await expect(preview(page)).toBeVisible();
            await page.mouse.move(900, 20);
            await expect(preview(page)).toHaveCount(0);
            await page.locator('#before').focus();
            await page.keyboard.press('Tab');
            await bounded(page);
            await page.keyboard.press('Escape');
            await expect(preview(page)).toHaveCount(0);
            await page.waitForTimeout(350);
            await expect(preview(page)).toHaveCount(0);
            await page.keyboard.press('Enter');
            if (projects) expect(await page.evaluate(() => Reflect.get(window, 'opened'))).toBe('image-1');
            else expect(await page.evaluate(() => Object.values(localStorage).some(value => value.includes('coc://artifact/image-1')))).toBe(true);
        });
    }
}

test('narrow viewport: stays bounded near the bottom and closes on scroll', async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 667 });
    await mount(page, { projects: true, dark: true });
    await page.locator('main').evaluate(el => { el.style.marginTop = '400px'; });
    await imageCard(page).focus();
    await bounded(page);
    const cardBox = await imageCard(page).boundingBox();
    const previewBox = await preview(page).boundingBox();
    expect(previewBox!.y + previewBox!.height).toBeLessThan(cardBox!.y);
    await page.screenshot({ path: test.info().outputPath('narrow.png') });
    await page.mouse.wheel(0, 100);
    await expect(preview(page)).toHaveCount(0);
});

test('touch: tap still opens the image without a hover request', async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 375, height: 667 }, hasTouch: true, isMobile: true });
    try {
        const page = await context.newPage();
        const requests = await mount(page, { projects: true });
        await imageCard(page).tap();
        expect(await page.evaluate(() => Reflect.get(window, 'opened'))).toBe('image-1');
        await page.waitForTimeout(350);
        expect(requests).toEqual([]);
        await expect(preview(page)).toHaveCount(0);
    } finally { await context.close(); }
});

for (const { name, origin, transport } of [
    { name: 'loopback', origin: 'http://127.0.0.1', transport: 'https://remote.test' },
    { name: 'hostname', origin: 'http://fixture.test', transport: 'http://fixture.test/remote/https%3A%2F%2Fremote.test' },
    { name: 'LAN', origin: 'http://192.168.1.2', transport: 'http://192.168.1.2/remote/https%3A%2F%2Fremote.test' },
    { name: 'Tailscale', origin: 'http://100.64.0.2', transport: 'http://100.64.0.2/remote/https%3A%2F%2Fremote.test' },
]) {
    test(`connected-server sandbox (${name}): lazy request keeps server and raw workspace identity`, async ({ page }) => {
        const requests = await mount(page, { projects: true, remote: true, origin });
        expect(requests).toEqual([]);
        await imageCard(page).focus();
        await bounded(page);
        expect(requests).toHaveLength(1);
        expect(requests[0].url).toBe(`${transport}/rpc/coc.v1.FileService/GetFile`);
        expect(JSON.parse(Buffer.from(requests[0].path, 'base64url').toString())).toEqual(['a', 'sandbox-fixture', 'image-1']);
    });
}

test('switching cards never shows a previous image, and a failed image shows an error', async ({ page }) => {
    await mount(page, { projects: true });
    await imageCard(page).focus();
    await bounded(page);
    await imageCard(page, 2).focus();
    await expect(preview(page).locator('img[alt="Preview two"]')).toBeVisible();
    expect(await preview(page).locator('img[alt="Preview two"]').evaluate(img => img.naturalWidth / img.naturalHeight)).toBe(360 / 640);
    await expect(preview(page).locator('img[alt="Preview one"]')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await page.route('**/rpc/coc.v1.FileService/GetFile', route => route.fulfill({
        status: 503, contentType: 'application/json', body: JSON.stringify({ code: 'unavailable', message: 'Image unavailable' }),
    }));
    await page.locator('#replace').click();
    await imageCard(page, 3).focus();
    await expect(preview(page).getByRole('alert')).toContainText('Image unavailable');
    await expect(preview(page).locator('img')).toHaveCount(0);
});
