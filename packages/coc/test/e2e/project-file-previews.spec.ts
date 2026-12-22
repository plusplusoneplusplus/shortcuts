import { createCocClient, createCocTransport, FileService, RootKind } from '@plusplusoneplusplus/coc-api';
import { test, expect } from './fixtures/server-fixture';
import { updateServerSettings } from './fixtures/seed';
import { repoGroupRequest } from '../helpers/repo-group-rpc-request';

for (const width of [1440, 375]) {
    test(`project files render inside CoC at ${width}px`, async ({ page, serverUrl }) => {
        test.setTimeout(60_000);
        await page.setViewportSize({ width, height: 900 });
        expect((await updateServerSettings(serverUrl, { 'features.projectsShell': true })).status).toBe(200);
        const created = await repoGroupRequest(`${serverUrl}/api/repo-groups`, { method: 'POST', body: { name: 'Preview project', members: [] } });
        expect(created.status).toBe(201);
        const project = JSON.parse(created.body).workspace;
        const files = createCocClient(FileService, createCocTransport({ baseUrl: serverUrl }));
        const root = { kind: RootKind.PROJECT_FILES, id: project.id };
        await files.createFile({ root, path: 'work-queue.md', content: '# Work queue\n\nRendered **project** content.\n' });
        await files.updateFile({ root, path: 'work-queue.md', file: { pinned: true }, updateMask: { paths: ['pinned'] } });

        await page.goto(`${serverUrl}/#repos/${project.id}/project`);
        await expect(page.getByTestId('projects-shell')).toBeVisible();
        if (width >= 1024) {
            await page.getByRole('tab', { name: 'Context', exact: true }).click();
            await page.getByTestId('projects-file-row').getByRole('button', { name: /^work-queue.md/ }).click();
            await expect(page.getByTestId('projects-side-panel').getByTestId('preview-markdown')).toContainText('Rendered project content.');
            await page.getByRole('button', { name: 'Raw', exact: true }).click();
            await expect(page.locator('.monaco-editor').first()).toBeVisible();
            await page.getByRole('button', { name: 'Rendered', exact: true }).click();
        }

        // Environment uses the same list, including its pinned-file opener.
        await page.getByTestId('projects-header-menu-btn').click();
        await page.getByTestId('projects-menu-settings').click();
        await page.getByTestId('project-settings-nav-environment').click();
        const environment = page.getByTestId('project-settings-environment');
        await environment.getByTestId('projects-pinned-file').getByRole('button', { name: 'work-queue.md' }).click();
        if (width < 1024) {
            const preview = page.getByTestId('project-file-full-width');
            await expect(preview.getByTestId('preview-markdown')).toContainText('Rendered project content.');
            const box = await preview.boundingBox();
            expect(box!.width).toBeGreaterThan(width - 40);
            await page.getByTestId('project-file-back').click();
            await expect(preview).toHaveCount(0);
            await expect(environment).toBeVisible();
            await expect(page.getByTestId('projects-pinned-file').getByRole('button', { name: 'work-queue.md' })).toBeFocused();
            const popupReady = page.waitForEvent('popup');
            await environment.getByTestId('projects-file-row').hover();
            await environment.getByTestId('projects-file-menu').click();
            await page.getByTestId('projects-file-menu-open-browser').click();
            const popup = await popupReady;
            await popup.waitForLoadState();
            expect(popup.url()).toContain('/api/raw?root=project-files');
            await popup.close();
        } else {
            await expect(page.getByTestId('project-settings')).toHaveCount(0);
            await expect(page.getByTestId('projects-side-panel').getByTestId('preview-markdown')).toContainText('Rendered project content.');
        }
        expect(new URL(page.url()).origin).toBe(serverUrl);
        expect(await page.context().pages()).toHaveLength(1);
    });
}
