/**
 * A project's thread opened as its own page (#repos/<project>/remote-chats/<id>)
 * sits under a 36 px thread bar. The chat view used to be full height below it,
 * so the composer's lower row (model picker, Send) fell off the bottom of the
 * window. The whole composer must stay inside the window.
 * Source: packages/coc-dashboard/src/react/features/projects-shell/RemoteProjectChats.tsx
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { create, toJson } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import {
    ListSandboxThreadsResponseSchema, SandboxState, SandboxThreadSchema, SandboxThreadState,
} from '@plusplusoneplusplus/coc-api';
import { test, expect, safeRmSync } from './fixtures/server-fixture';
import { seedQueueTask, seedWorkspace, updateServerSettings } from './fixtures/seed';
import { repoGroupRequest } from '../helpers/repo-group-rpc-request';
import { VIEWPORTS } from './helpers/viewports';

const SIZES = [{ width: 900, height: 700 }, VIEWPORTS.desktop, VIEWPORTS.mobile];
const SANDBOXES = [
    { name: 'open', state: SandboxState.READY },
    { name: 'closed', state: SandboxState.PARKED },
];

for (const size of SIZES) {
    for (const sandbox of SANDBOXES) {
        test(`composer stays inside the window at ${size.width}x${size.height} with a ${sandbox.name} sandbox`, async ({ page, serverUrl, mockAI }) => {
            test.setTimeout(60_000);
            const rootPath = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-thread-page-'));
            try {
                const wsId = `thread-page-${Date.now().toString(36)}`;
                await seedWorkspace(serverUrl, wsId, 'thread-page', rootPath);
                // A long reply: a short transcript hides the bug because the chat view then shrinks to fit.
                mockAI.mockSendMessage.mockResolvedValueOnce({
                    success: true, sessionId: 'sess-thread-page',
                    response: Array.from({ length: 40 }, (_, i) => `Paragraph ${i} of the reply.`).join('\n\n'),
                });
                const task = await seedQueueTask(serverUrl, { repoId: wsId, payload: { workspaceId: wsId, prompt: 'Hello from the sandbox' } });
                expect((await updateServerSettings(serverUrl, { 'features.projectsShell': true })).status).toBe(200);
                const created = await repoGroupRequest(`${serverUrl}/api/repo-groups`, { method: 'POST', body: { name: 'Thread page project', members: [] } });
                expect(created.status).toBe(201);
                const projectId: string = JSON.parse(created.body).workspace.id;

                const thread = create(SandboxThreadSchema, {
                    id: 'rc-thread-page', projectId, serverId: 'local', sandboxId: 'sb-thread-page', workspaceId: wsId,
                    title: 'Sandbox thread', state: SandboxThreadState.STARTED, sandboxState: sandbox.state,
                    chatId: `queue_${task.id as string}`, online: true, branch: 'work/thread-page',
                    createdAt: timestampFromDate(new Date()), updatedAt: timestampFromDate(new Date()),
                });
                await page.route('**/coc.v1.SandboxService/ListSandboxThreads', route => route.fulfill({
                    contentType: 'application/json',
                    body: JSON.stringify(toJson(ListSandboxThreadsResponseSchema, create(ListSandboxThreadsResponseSchema, { threads: [thread] }))),
                }));

                await page.setViewportSize(size);
                await page.goto(`${serverUrl}/#repos/${projectId}/remote-chats/rc-thread-page`);
                const view = page.getByTestId('projects-remote-chat-view');
                await expect(view).toBeVisible({ timeout: 15_000 });
                const toolbar = page.getByTestId('chat-input-toolbar');
                await expect(toolbar).toBeVisible({ timeout: 15_000 });
                await expect(page.getByTestId('projects-thread-bar')).toBeVisible();
                await expect(page.locator('.chat-message').last()).toBeVisible({ timeout: 15_000 });

                await expect.poll(async () => {
                    const box = (await toolbar.boundingBox())!;
                    return Math.round(box.y + box.height);
                }).toBeLessThanOrEqual(size.height);
                const viewBox = (await view.boundingBox())!;
                expect(Math.round(viewBox.y + viewBox.height)).toBeLessThanOrEqual(size.height);
            } finally {
                safeRmSync(rootPath);
            }
        });
    }
}
