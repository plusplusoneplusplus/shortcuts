import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createCocClient, createCocTransport, FileService, RootKind } from '@plusplusoneplusplus/coc-api';
import { test, expect, safeRmSync } from './fixtures/server-fixture';
import { createMultiCommitRepo } from './fixtures/git-fixtures';
import { seedWorkspace, updateServerSettings } from './fixtures/seed';
import { repoGroupRequest } from '../helpers/repo-group-rpc-request';

test('project panel opens Git and Explorer from Threads with documents already open', async ({ page, serverUrl, mockAI }) => {
    test.setTimeout(90_000);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-panel-open-'));
    try {
        await page.setViewportSize({ width: 1280, height: 900 });
        expect((await updateServerSettings(serverUrl, { 'features.projectsShell': true })).status).toBe(200);
        const repoA = createMultiCommitRepo(path.join(dir, 'a'));
        const repoB = createMultiCommitRepo(path.join(dir, 'b'));
        await seedWorkspace(serverUrl, 'panel-focus-repo-a', 'Panel focus repo A', repoA);
        await seedWorkspace(serverUrl, 'panel-focus-repo-b', 'Panel focus repo B', repoB);
        const created = await repoGroupRequest(`${serverUrl}/api/repo-groups`, {
            method: 'POST', body: { name: 'Panel focus project', members: ['panel-focus-repo-a', 'panel-focus-repo-b'] },
        });
        expect(created.status).toBe(201);
        const project = JSON.parse(created.body).workspace;
        const files = createCocClient(FileService, createCocTransport({ baseUrl: serverUrl }));
        const root = { kind: RootKind.PROJECT_FILES, id: project.id };
        for (const name of ['one.md', 'two.md', 'three.md', 'four.md']) {
            await files.createFile({ root, path: name, content: `# ${name}` });
        }
        mockAI.mockSendMessage.mockResolvedValueOnce({
            success: true, sessionId: 'panel-focus-session', response: 'Panel focus chat ready.',
        });
        await page.goto(`${serverUrl}/#repos/${project.id}/project`);
        await expect(page.getByTestId('projects-shell')).toBeVisible();
        await page.getByRole('textbox', { name: 'Message', exact: true }).fill('Start the panel focus chat');
        await page.getByRole('textbox', { name: 'Message', exact: true }).press('Enter');
        await expect(page.getByText('Panel focus chat ready.')).toBeVisible({ timeout: 30_000 });
        await expect(page.getByTestId('activity-chat-input')).toBeVisible();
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
