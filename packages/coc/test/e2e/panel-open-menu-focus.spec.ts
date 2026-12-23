import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createCocClient, createCocTransport, FileService, RootKind } from '@plusplusoneplusplus/coc-api';
import { test, expect, safeRmSync } from './fixtures/server-fixture';
import { createMultiCommitRepo } from './fixtures/git-fixtures';
import { seedWorkspace, updateServerSettings } from './fixtures/seed';
import { repoGroupRequest } from '../helpers/repo-group-rpc-request';

test('project panel opens Git and Explorer from Threads with documents already open', async ({ page, serverUrl }) => {
    test.setTimeout(60_000);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-panel-open-'));
    try {
        await page.setViewportSize({ width: 1280, height: 900 });
        expect((await updateServerSettings(serverUrl, { 'features.projectsShell': true })).status).toBe(200);
        const repo = createMultiCommitRepo(dir);
        await seedWorkspace(serverUrl, 'panel-focus-repo', 'Panel focus repo', repo);
        const created = await repoGroupRequest(`${serverUrl}/api/repo-groups`, {
            method: 'POST', body: { name: 'Panel focus project', members: ['panel-focus-repo'] },
        });
        expect(created.status).toBe(201);
        const project = JSON.parse(created.body).workspace;
        const files = createCocClient(FileService, createCocTransport({ baseUrl: serverUrl }));
        const root = { kind: RootKind.PROJECT_FILES, id: project.id };
        for (const name of ['one.md', 'two.md', 'three.md', 'four.md']) {
            await files.createFile({ root, path: name, content: `# ${name}` });
        }
        await page.goto(`${serverUrl}/#repos/${project.id}/project`);
        await expect(page.getByTestId('projects-shell')).toBeVisible();
        for (const name of ['one.md', 'two.md', 'three.md', 'four.md']) {
            await page.getByRole('tab', { name: 'Context', exact: true }).click();
            await page.getByTestId('projects-file-row').getByRole('button', { name: new RegExp(`^${name}`) }).click();
            await expect(page.getByRole('tab', { name: new RegExp(name) })).toHaveCount(1);
        }
        const open = async (item: string) => {
            await page.getByRole('tab', { name: 'Threads', exact: true }).click();
            await page.getByTestId('unified-panel-open-menu').click();
            await page.getByTestId(`unified-panel-open-${item}`).click();
        };
        await open('git');
        const git = page.getByRole('tab', { name: /Git/ });
        await expect(git).toHaveCount(1);
        await expect(git).toHaveAttribute('aria-selected', 'true');
        await open('git');
        await expect(git).toHaveCount(1);
        await expect(git).toHaveAttribute('aria-selected', 'true');
        await open('explorer');
        await expect(page.getByTestId('unified-panel-tree')).toBeVisible();
        await open('explorer');
        await expect(page.getByTestId('unified-panel-tree')).toBeVisible();

        const handle = (await page.getByTestId('unified-panel-resize-handle').boundingBox())!;
        const panel = (await page.getByTestId('unified-right-panel').boundingBox())!;
        await page.mouse.move(handle.x + handle.width / 2, handle.y + 10);
        await page.mouse.down();
        await page.mouse.move(panel.x + panel.width - 300, handle.y + 10, { steps: 5 });
        await page.mouse.up();
        expect((await page.getByTestId('unified-right-panel').boundingBox())!.width).toBeLessThan(360);
        await open('explorer');
        await expect(page.getByTestId('unified-panel-tree')).toBeVisible();
        await expect(page.getByTestId('unified-panel-tree-resize-handle')).toBeHidden();
    } finally {
        safeRmSync(dir);
    }
});
