/** Editing one line of a workspace Markdown file opened from a chat link must leave the rest of the file alone. */
import * as fs from 'fs';
import * as path from 'path';
import { test, expect } from './fixtures/server-fixture';
import { request, seedQueueTask, seedWorkspace } from './fixtures/seed';

const SOURCE = `# Throwaway test

Edit this line

- first item
- second item with snake_case_name
  - nested item

> [!NOTE]
> A callout.

<!-- keep this comment -->

<details>
<summary>More</summary>

Hidden text.

</details>

A claim with a footnote.[^1]

[^1]: The footnote text.

* star item

Generic Promise<T> here.

AGENTS.md
`;

test('auto-save after a small rich edit changes only the edited line', async ({ page, serverUrl, dataDir, mockAI }) => {
    const workspaceId = 'ws-note-lossless-save';
    const rootPath = path.join(dataDir, 'workspace');
    fs.mkdirSync(rootPath);
    const file = path.join(rootPath, 'throwaway.md');
    fs.writeFileSync(file, SOURCE);
    await seedWorkspace(serverUrl, workspaceId, 'Lossless save', rootPath);

    mockAI.mockSendMessage.mockResolvedValueOnce({
        success: true,
        response: `Wrote [throwaway.md](<${file.replace(/\\/g, '/')}>).`,
        sessionId: 'note-lossless-save-session',
    });
    const task = await seedQueueTask(serverUrl, {
        repoId: workspaceId,
        payload: { workspaceId, prompt: 'Write the file.' },
    });
    await expect.poll(async () => {
        const body = JSON.parse((await request(`${serverUrl}/api/queue/${task.id}`)).body);
        return (body.task ?? body).status;
    }).toBe('completed');

    await page.goto(`${serverUrl}/#repos/${workspaceId}/activity/queue_${task.id}`);
    await page.locator('.chat-message.assistant').getByRole('link', { name: 'throwaway.md', exact: true }).click();
    await page.locator('.ProseMirror p', { hasText: 'Edit this line' }).click();
    await page.keyboard.press('End');
    await page.keyboard.type(' now');

    await expect.poll(() => fs.readFileSync(file, 'utf8')).toBe(SOURCE.replace('Edit this line', 'Edit this line now'));
});
