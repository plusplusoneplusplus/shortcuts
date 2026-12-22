/** Open a real on-disk note in the workspace's Notes panel, and drive its Run Skill dialog. */

import * as fs from 'fs';
import * as path from 'path';
import { expect, type Locator, type Page } from '@playwright/test';
import { gotoWorkspace, openWorkspacePanel } from './remote-shell';

/** Write `task-a.md` into the managed notes root of `workspaceId`. */
export function seedNote(dataDir: string, workspaceId: string, content = '# Task A\n\nRoot-level note.\n'): void {
    const root = path.join(dataDir, 'repos', workspaceId, 'notes');
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, 'task-a.md'), content);
}

/** Open the seeded note in the editor. */
export async function openNoteEditor(page: Page, serverUrl: string, workspaceId: string): Promise<void> {
    await gotoWorkspace(page, serverUrl, workspaceId);
    await openWorkspacePanel(page, 'notes');
    await page.locator('[data-node-path="task-a.md"]').click({ timeout: 10_000 });
    await expect(page.getByTestId('note-editor-toolbar')).toBeVisible({ timeout: 10_000 });
}

/** Click Run Skill in the note editor toolbar and return the dialog it opens. */
export async function openRunSkillDialog(page: Page): Promise<Locator> {
    await page.getByTestId('note-run-skills-btn').click();
    const dialog = page.getByTestId('floating-dialog-panel');
    await expect(dialog).toBeVisible({ timeout: 5000 });
    return dialog;
}
