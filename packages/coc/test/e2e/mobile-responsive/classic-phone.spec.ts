/** The classic look on a phone: links open right-panel pages, a chat is never left behind the panel, and fields suit touch. */
import { test, expect } from '../fixtures/server-fixture';
import { seedProcess, seedWorkspace, updateServerSettings } from '../fixtures/seed';
import { createDirtyWorkingTreeRepo } from '../fixtures/git-fixtures';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

test.use({ viewport: { width: 375, height: 740 }, hasTouch: true, isMobile: true });

let tmp: string;
test.beforeEach(async ({ serverUrl }) => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'classic-phone-'));
    await seedWorkspace(serverUrl, 'phone-repo', 'phone-repo', createDirtyWorkingTreeRepo(tmp));
    await seedProcess(serverUrl, 'queue_phone_chat', {
        workspaceId: 'phone-repo', type: 'chat', status: 'completed', promptPreview: 'Phone chat',
        metadata: { type: 'chat', workspaceId: 'phone-repo' },
        conversationTurns: [
            { role: 'user', content: 'Hello', timestamp: new Date().toISOString(), turnIndex: 0, timeline: [] },
            { role: 'assistant', content: 'An answer to read', timestamp: new Date().toISOString(), turnIndex: 1, timeline: [] },
        ],
    });
    await updateServerSettings(serverUrl, { 'features.projectsShell': false });
});
test.afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

for (const [link, target] of Object.entries({
    git: 'split-workspace-git',
    notes: 'notes-content',
    terminal: 'terminal-new-btn',
    'settings/preferences': 'panel-settings-host',
})) {
    test(`a ${link} link opens that page`, async ({ page, serverUrl }) => {
        await page.goto(`${serverUrl}/#repos/phone-repo/${link}`);
        await expect(page.getByTestId(target)).toBeVisible();
        await expect(page).toHaveURL(/#repos\/phone-repo\/activity$/);
    });
}

test('opening a chat link shows the chat, not the panel left open over it', async ({ page, serverUrl }) => {
    await page.goto(`${serverUrl}/#repos/phone-repo/notes`);
    await expect(page.getByTestId('notes-content')).toBeVisible();
    await page.goto('about:blank');
    await page.goto(`${serverUrl}/#repos/phone-repo/chats/queue_phone_chat`);
    await expect(page.getByText('An answer to read')).toBeVisible();
    await expect(page.getByTestId('notes-content')).toBeHidden();
});

test('Git file actions can be seen and tapped without a mouse', async ({ page, serverUrl }) => {
    await page.goto(`${serverUrl}/#repos/phone-repo/git`);
    const stage = page.locator('[data-testid^="stage-btn-"][data-testid$="src/index.ts"]');
    await expect(stage).toBeVisible();
    await expect(stage.locator('..')).toHaveCSS('opacity', '1');
    expect((await stage.boundingBox())!.height).toBeGreaterThanOrEqual(36);
    await stage.tap();
    await expect(page.locator('[data-testid^="unstage-btn-"][data-testid$="src/index.ts"]')).toBeVisible({ timeout: 15_000 });
});

test('settings fields are finger-sized and do not make an iPhone zoom in', async ({ page, serverUrl }) => {
    await page.goto(`${serverUrl}/#admin/phones`);
    for (const id of ['admin-settings-search-input-mobile', 'phone-pairing-mode', 'phone-pairing-host', 'phone-pairing-start']) {
        const control = page.getByTestId(id);
        expect((await control.boundingBox())!.height, id).toBeGreaterThanOrEqual(36);
        if (id !== 'phone-pairing-start') await expect(control, id).toHaveCSS('font-size', '16px');
    }
});
