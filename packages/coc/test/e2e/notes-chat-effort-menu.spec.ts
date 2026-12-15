import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { test, expect, safeRmSync } from './fixtures/server-fixture';
import { seedWorkspace, updateServerSettings } from './fixtures/seed';
import { createRepoFixture } from './fixtures/repo-fixtures';
import { createNotesStore, mockNotesApi, type NoteTreeNode } from './fixtures/notes-fixtures';
import { gotoWorkspace, openWorkspacePanel } from './fixtures/remote-shell';

const WORKSPACE_ID = 'ws-notes-chat-effort';

function seedTree(): NoteTreeNode[] {
    return [
        {
            name: 'Journal',
            path: 'Journal',
            type: 'notebook',
            children: [
                { name: 'effort-menu.md', path: 'Journal/effort-menu.md', type: 'page' },
            ],
        },
    ];
}

async function enableNotesChatLensWithEffortTiers(serverUrl: string): Promise<void> {
    const response = await updateServerSettings(serverUrl, {
        'features.commitChatLens': true,
        'effortLevels.enabled': true,
    });
    expect(response.status).toBe(200);
}

test('Notes Chat shows every effort tier outside the anchored settings popover', async ({
    page,
    serverUrl,
}, testInfo) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-notes-chat-effort-'));
    try {
        const repoDir = createRepoFixture(tmpDir);
        await seedWorkspace(serverUrl, WORKSPACE_ID, 'Notes Chat Effort', repoDir);
        await enableNotesChatLensWithEffortTiers(serverUrl);

        const store = createNotesStore({
            tree: seedTree(),
            content: {
                'Journal/effort-menu.md': '# Effort menu\n\nBrowser regression fixture.',
            },
        });
        await mockNotesApi(page, store);
        // Agent providers are ExtensionService extensions ("provider:<id>"); other kinds go to the server.
        await page.route('**/rpc/coc.v1.ExtensionService/ListExtensions', route =>
            !route.request().postData()?.includes('EXTENSION_KIND_PROVIDER') ? route.continue() : route.fulfill({
                status: 200,
                contentType: 'application/json',
                body: JSON.stringify({
                    extensions: [
                        { id: 'provider:copilot', kind: 'EXTENSION_KIND_PROVIDER', name: 'Copilot', enabled: true, agentProvider: { available: true } },
                    ],
                }),
            }),
        );
        await page.route('**/rpc/coc.v1.ExtensionService/GetExtension', route =>
            !route.request().postData()?.includes('"provider:') ? route.continue() : route.fulfill({
                status: 200,
                contentType: 'application/json',
                body: JSON.stringify({
                    extension: { id: 'provider:copilot', kind: 'EXTENSION_KIND_PROVIDER', name: 'Copilot', enabled: true, agentProvider: {
                        available: true, models: [], modelEfforts: {},
                        effortTiers: {
                            'very-low': { model: 'gpt-5.4-mini', effort: 'low', source: 'default' },
                            low: { model: 'gpt-5-mini', effort: 'low', source: 'default' },
                            medium: { model: 'gpt-5.4', effort: 'medium', source: 'default' },
                            high: { model: 'gpt-5.4', effort: 'high', source: 'default' },
                        },
                        effortTierDefaults: {},
                    } },
                }),
            }),
        );

        const runtimeErrors: string[] = [];
        page.on('pageerror', error => runtimeErrors.push(error.message));
        page.on('console', message => {
            if (message.type() === 'error' && !message.text().startsWith('Failed to load resource:')) {
                runtimeErrors.push(message.text());
            }
        });

        await gotoWorkspace(page, serverUrl, WORKSPACE_ID);
        await openWorkspacePanel(page, 'notes');
        await expect(page.getByTestId('notes-sidebar')).toBeVisible({ timeout: 15_000 });

        await page.getByTestId('notes-tree-item-Journal').click();
        await page.getByTestId('notes-tree-item-effort-menu.md').click();
        await expect(page.locator('.ProseMirror')).toContainText('Browser regression fixture', { timeout: 10_000 });

        await page.getByTestId('chat-panel-toggle').click();
        const noteChat = page.getByTestId('note-chat-panel');
        await expect(noteChat).toBeVisible();
        await noteChat.getByTestId('compact-ai-settings-chip').click();

        const settingsEditor = noteChat.getByTestId('compact-ai-settings-editor');
        await expect(settingsEditor).toBeVisible();
        await expect(settingsEditor).toHaveAttribute('data-placement', 'popover');
        await settingsEditor.getByTestId('effort-tier-trigger-btn').click();

        // The menu is portaled to the page so the chat lens cannot clip it.
        const menu = page.getByTestId('effort-tier-menu');
        await expect(menu).toBeVisible();
        // Each option also shows its model and effort under the tier name.
        await expect(menu.getByRole('option')).toHaveText([
            /^Very Low/,
            /^Low/,
            /^Medium/,
            /^High/,
        ]);

        const veryLow = menu.getByTestId('effort-tier-option-very-low');
        await expect(veryLow).toBeVisible();
        expect(await veryLow.evaluate(element => {
            const rect = element.getBoundingClientRect();
            const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
            return hit === element || element.contains(hit);
        })).toBe(true);

        await page.screenshot({ path: testInfo.outputPath('notes-chat-effort-menu.png') });
        expect(runtimeErrors).toEqual([]);
    } finally {
        safeRmSync(tmpDir);
    }
});
