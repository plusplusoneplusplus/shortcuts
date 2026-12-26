/** The Projects look on a phone: the right panel, project settings and chat headers all stay reachable. */
import type { Page } from '@playwright/test';
import { test, expect } from '../fixtures/server-fixture';
import { seedProcess, seedWorkspace, updateServerSettings } from '../fixtures/seed';
import { createDirtyWorkingTreeRepo } from '../fixtures/git-fixtures';
import { repoGroupRequest } from '../../helpers/repo-group-rpc-request';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/** Every visible control inside `root` sits within the screen, unless a scrolling row holds it. */
async function expectControlsOnScreen(page: Page, root: string) {
    const off = await page.locator(root).first().evaluate(element => {
        const scrolls = (node: Element) => {
            for (let parent = node.parentElement; parent; parent = parent.parentElement) {
                if (/auto|scroll/.test(getComputedStyle(parent).overflowX) && parent.scrollWidth > parent.clientWidth + 1) return true;
            }
            return false;
        };
        return [...element.querySelectorAll('button, input, textarea, select')]
            .filter(node => {
                const box = node.getBoundingClientRect();
                return box.width > 1 && node.checkVisibility() && (box.left < -1 || box.right > innerWidth + 1) && !scrolls(node);
            })
            .map(node => node.getAttribute('data-testid') ?? node.textContent);
    });
    expect(off).toEqual([]);
}

for (const [name, viewport] of Object.entries({
    'small phone': { width: 320, height: 568 },
    phone: { width: 375, height: 740 },
})) {
    test.describe(`Projects look on a ${name}`, () => {
        test.use({ viewport, hasTouch: true, isMobile: true });

        let tmp: string;
        let projectId: string;
        test.beforeEach(async ({ serverUrl }) => {
            tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'projects-phone-'));
            await seedWorkspace(serverUrl, 'phone-repo-a', 'phone-repo-a', createDirtyWorkingTreeRepo(tmp));
            await seedWorkspace(serverUrl, 'phone-repo-b', 'phone-repo-b', fs.mkdtempSync(path.join(tmp, 'b-')));
            const created = await repoGroupRequest(`${serverUrl}/api/repo-groups`, {
                method: 'POST', body: { name: 'A project with a rather long name', members: ['phone-repo-a', 'phone-repo-b'] },
            });
            projectId = JSON.parse(created.body).workspace.id;
            await seedProcess(serverUrl, 'queue_phone_thread', {
                workspaceId: projectId, type: 'chat', status: 'completed', promptPreview: 'Phone thread',
                customTitle: 'A thread with a title that is too long for a phone',
                metadata: { type: 'chat', workspaceId: projectId },
                conversationTurns: [
                    { role: 'user', content: 'Show me the file', timestamp: new Date().toISOString(), turnIndex: 0, timeline: [] },
                    { role: 'assistant', content: '[Open the file](src/index.ts)', timestamp: new Date().toISOString(), turnIndex: 1, timeline: [] },
                ],
            });
            await updateServerSettings(serverUrl, { 'features.projectsShell': true });
        });
        test.afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

        test('a file link covers the thread, Explorer fills the panel, and Hide panel returns', async ({ page, serverUrl }) => {
            await page.goto(`${serverUrl}/#repos/${projectId}/chats/queue_phone_thread`);
            await expect(page.getByTestId('projects-menu-btn')).toHaveCount(1);
            await expect(page.getByTestId('projects-side-panel')).toBeHidden();
            await expectControlsOnScreen(page, '[data-testid="projects-view"]');
            // One header row, not a second one for the actions.
            expect((await page.getByTestId('chat-header').boundingBox())!.height).toBeLessThan(56);

            await page.getByRole('link', { name: 'Open the file' }).tap();
            const panel = page.getByTestId('projects-side-panel');
            await expect(panel).toBeVisible();
            await expect(panel.getByRole('tab', { name: /index\.ts/ })).toBeVisible();
            expect((await panel.boundingBox())!.width).toBe(viewport.width);
            await expectControlsOnScreen(page, '[data-testid="projects-side-panel"]');

            await panel.getByTestId('unified-panel-tree-toggle').tap();
            await expect(panel.getByTestId('unified-panel-explorer-mode')).toBeVisible();
            expect((await panel.getByTestId('unified-panel-explorer-mode').boundingBox())!.width).toBeGreaterThan(viewport.width - 10);

            await panel.getByTestId('unified-panel-hide').tap();
            await expect(panel).toBeHidden();
            await expect(page.getByText('Open the file')).toBeVisible();
        });

        test('Threads opens from the project page and closes again', async ({ page, serverUrl }) => {
            await page.goto(`${serverUrl}/#repos/${projectId}/project`);
            await page.getByTestId('projects-narrow-threads-open').tap();
            await expect(page.getByTestId('projects-side-panel')).toBeVisible();
            await expectControlsOnScreen(page, '[data-testid="projects-side-panel"]');
            await page.getByTestId('unified-panel-hide').tap();
            await expect(page.getByTestId('projects-side-panel')).toBeHidden();
        });

        test('project settings fit the screen in every section', async ({ page, serverUrl }) => {
            await page.goto(`${serverUrl}/#repos/${projectId}/project`);
            await page.getByTestId('projects-orchestrator-settings').tap();
            const settings = page.getByTestId('project-settings');
            await expect(settings).toBeVisible();
            const sections = settings.locator('nav button');
            for (let index = 0; index < await sections.count(); index++) {
                await sections.nth(index).tap();
                await expectControlsOnScreen(page, '[data-testid="project-settings"]');
            }
        });
    });
}
