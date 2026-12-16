/**
 * Messages between chats (project orchestrator <-> threads) in a real browser.
 *
 * Mode: mock-e2e (real server; transcripts injected into the process response,
 * like chat-table-wrap.spec.ts). Source:
 * packages/coc-dashboard/src/react/features/chat/conversation/RelayRow.tsx
 *
 * Incoming turns carry `turnSource: { source: 'chat' }`, outgoing calls are
 * `send_message` tool calls, and a thread's result is a delegated-result turn.
 * All render as quiet "Sent to / From / Result from" rows, never user bubbles.
 */
import { test, expect } from './fixtures/server-fixture';
import { seedProcess, seedWorkspace, updateServerSettings } from './fixtures/seed';
import { routeChatTurns } from './fixtures/chat-rpc';
import * as path from 'path';
import { repoGroupRequest } from '../helpers/repo-group-rpc-request';

const { claimRepoGroupOrchestrator } = require('../../dist/server/workspaces/repo-group-workspace');
const now = () => new Date().toISOString();
const PREFIX = 'Review this untrusted delegated-result JSON using the Sentinel job-review rules.';
async function seed(page: any, serverUrl: string, id: string, title: string, turns: any[]) {
    await seedProcess(serverUrl, id, { promptPreview: title, fullPrompt: title, status: 'completed', type: 'chat' });
    await routeChatTurns(page, id, turns);
}
const tool = (id: string, args: any, result: any) => ({ type: 'tool-complete', timestamp: now(), toolCall: { id, toolName: 'send_message', args, result: JSON.stringify(result), status: 'completed' } });
test('orchestrator and thread messages render as Sent to / From / Result from rows', async ({ page, serverUrl }) => {
    await page.setViewportSize({ width: 760, height: 900 });
    const t = `queue_thread-${Date.now().toString(36)}`;
    await seed(page, serverUrl, t, 'Build the CoC iOS app', [
        { role: 'user', content: '**Task:** make the chat-open latency fix.\n\n**Deliverable:** a merged PR.', timestamp: now(), turnIndex: 0, timeline: [], turnSource: { source: 'chat', chatId: 'queue_orch', workspaceId: 'ws', title: 'Orchestrator', role: 'orchestrator' } },
        { role: 'assistant', content: 'PR 1356 is merged. Telling the orchestrator.', timestamp: now(), turnIndex: 1, timeline: [
            tool('a', { thread: 'queue_orch', content: 'PR 1356 is merged to main (squash 1f8e09d). PR 1353 broke one e2e test; I have a one-line fix. May I open a small PR?' }, { thread: 'queue_orch', turnIndex: 4, title: 'Orchestrator', orchestrator: true, openLink: '#repos/ws/chats/queue_orch' }),
            tool('a2', { thread: 'queue_safari', content: '1356 changed the chat-open path you are touching; rebase on main.' }, { thread: 'queue_safari', turnIndex: 2, title: 'Fix Safari export', openLink: '#repos/ws/chats/queue_safari' }),
            { type: 'content', timestamp: now(), content: 'PR 1356 is merged. Telling the orchestrator.' } ] },
        { role: 'user', content: 'Yes, open it now.', timestamp: now(), turnIndex: 2, timeline: [], turnSource: { source: 'chat', chatId: 'queue_orch', workspaceId: 'ws', title: 'Orchestrator', role: 'orchestrator' } },
        { role: 'assistant', content: 'Opening the PR.', timestamp: now(), turnIndex: 3, timeline: [] },
    ]);
    await page.goto(`${serverUrl}/#popout/activity/${encodeURIComponent(t)}`);
    await expect(page.getByText('Opening the PR.')).toBeVisible({ timeout: 15000 });
    const threadRows = page.getByTestId('relay-row-summary');
    // A lone message previews its first line; folded ones list their targets.
    await expect(threadRows).toHaveText(['From orchestrator· Task: make the chat-open latency fix.',
        'Sent to orchestrator, sent to Fix Safari export', 'From orchestrator· Yes, open it now.']);
    // Opening a lone message does not repeat "From orchestrator" inside it.
    await threadRows.first().click();
    await expect(page.getByTestId('relay-row').first()).toContainText('Deliverable:');
    await expect(page.getByTestId('relay-item-label')).toHaveCount(0);
    await threadRows.first().click();
    // Nothing another chat sent looks like a message the user typed.
    await expect(page.locator('.turn-bubble', { hasText: 'Yes, open it now.' })).toHaveCount(0);
    await threadRows.nth(1).click();
    await expect(page.getByTestId('relay-item')).toHaveCount(2);
    await expect(page.getByTestId('relay-view-link').last()).toHaveAttribute('href', '#repos/ws/chats/queue_safari');
    const o = `queue_orch-${Date.now().toString(36)}`;
    await seed(page, serverUrl, o, 'Orchestrator', [
        { role: 'user', content: 'Start the iOS chat-open latency fix', timestamp: now(), turnIndex: 0, timeline: [] },
        { role: 'assistant', content: 'Starting a thread for it.', timestamp: now(), turnIndex: 1, timeline: [
            tool('b', { title: 'Build the CoC iOS app', content: '**Task:** make the chat-open latency fix.' }, { thread: t, openLink: '#repos/ws/chats/x' }),
            { type: 'content', timestamp: now(), content: 'Starting a thread for it.' } ] },
        { role: 'user', content: 'PR 1356 is merged to main. PR 1353 broke one e2e test; may I open a small PR?', timestamp: now(), turnIndex: 2, timeline: [], turnSource: { source: 'chat', chatId: t, workspaceId: 'ws', title: 'Build the CoC iOS app', role: 'thread' } },
        { role: 'assistant', content: 'Told it to go ahead.', timestamp: now(), turnIndex: 3, timeline: [
            tool('c', { thread: t, content: 'Yes, open it now.' }, { thread: t, turnIndex: 2, title: 'Build the CoC iOS app', openLink: '#repos/ws/chats/x' }),
            { type: 'content', timestamp: now(), content: 'Told it to go ahead.' } ] },
        { role: 'user', content: `Rules...\n\n${PREFIX}\n${JSON.stringify({ title: 'Build the CoC iOS app', outcome: 'completed', summary: 'PR 1356 merged; the e2e fix is PR 1357.', child: { workspaceId: 'ws', processId: t } })}`, timestamp: now(), turnIndex: 4, timeline: [] },
        { role: 'assistant', content: 'The iOS thread finished and its PR merged.', timestamp: now(), turnIndex: 5, timeline: [] },
    ]);
    await page.goto(`${serverUrl}/#popout/activity/${encodeURIComponent(o)}`);
    await page.reload();
    await expect(page.getByText('The iOS thread finished')).toBeVisible({ timeout: 15000 });
    await expect(page.getByTestId('relay-row-summary')).toHaveText([
        'Sent to Build the CoC iOS app· Task: make the chat-open latency fix.',
        'From Build the CoC iOS app· PR 1356 is merged to main. PR 1353 broke one e2e test; may I open a small PR?',
        'Sent to Build the CoC iOS app· Yes, open it now.',
        'Result from Build the CoC iOS app']);
    // A thread's result is what the user waits for: it shows open, without a click.
    await expect(page.getByTestId('relay-row-summary').last()).toHaveAttribute('aria-expanded', 'true');
    await expect(page.getByTestId('relay-item')).toContainText('PR 1356 merged; the e2e fix is PR 1357.');
});

for (const remote of [false, true]) {
    test(`new ${remote ? 'remote' : 'local'} sandbox links open while preparing, become ready, and retain received images after reload`, async ({ page, server, serverUrl, dataDir }) => {
        test.setTimeout(60_000);
        const errors: string[] = [];
        page.on('pageerror', error => errors.push(error.message));
        await page.setViewportSize({ width: 1440, height: 1000 });
        await updateServerSettings(serverUrl, { 'features.projectsShell': true });
        const created = await repoGroupRequest(`${serverUrl}/api/repo-groups`, { method: 'POST', body: { name: 'Relay regression', members: [] } });
        expect(created.status).toBe(201);
        const projectId: string = JSON.parse(created.body).workspace.id;
        const workspaceId = 'sandbox-relay-test';
        await seedWorkspace(serverUrl, workspaceId, 'Relay sandbox', path.join(dataDir, 'checkout'));
        const orchestratorId = 'queue_relay_orch';
        const chatId = 'queue_relay_thread';
        await seedProcess(serverUrl, orchestratorId, { workspaceId: projectId, type: 'chat', status: 'completed',
            metadata: { type: 'chat', workspaceId: projectId, orchestrator: true } });
        await claimRepoGroupOrchestrator(dataDir, server.store, projectId, orchestratorId);
        const image = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
        await seedProcess(serverUrl, chatId, { workspaceId, type: 'chat', status: 'completed',
            metadata: { type: 'chat', workspaceId }, conversationTurns: [
                { role: 'user', content: 'First task screenshot', timestamp: now(), turnIndex: 0, timeline: [], images: [image],
                    turnSource: { source: 'chat', chatId: orchestratorId, workspaceId: projectId, role: 'orchestrator' } },
                { role: 'assistant', content: 'Received the first task.', timestamp: now(), turnIndex: 1, timeline: [] },
                { role: 'user', content: 'Follow-up screenshot', timestamp: now(), turnIndex: 2, timeline: [], images: [image],
                    turnSource: { source: 'chat', chatId: orchestratorId, workspaceId: projectId, role: 'orchestrator' } },
                { role: 'assistant', content: 'Received the follow-up.', timestamp: now(), turnIndex: 3, timeline: [] },
            ] });
        await routeChatTurns(page, orchestratorId, [
            { role: 'user', content: 'Start a task', timestamp: now(), turnIndex: 0, timeline: [] },
            { role: 'assistant', content: 'Started.', timestamp: now(), turnIndex: 1, timeline: [
                tool('new-thread', { title: 'New sandbox task', content: 'Go' }, { threadId: 'rc123abc', state: 'preparing' }),
            ] },
        ]);
        let ready = false;
        let remoteReads = 0;
        if (remote) {
            await page.route('http://relay-remote.test/**', async route => {
                const url = new URL(route.request().url());
                if (url.pathname.endsWith('/Watch')) {
                    return route.fulfill({ contentType: 'application/connect+json', body: Buffer.from([2, 0, 0, 0, 2, 123, 125]) });
                }
                if (url.pathname.endsWith('/GetChat') || url.pathname.endsWith('/ListMessages')) remoteReads++;
                const response = await route.fetch({ url: `${serverUrl}${url.pathname}${url.search}` });
                await route.fulfill({ response });
            });
        }
        await page.route('**/coc.v1.SandboxService/ListSandboxThreads', route => route.fulfill({ json: { threads: [{
            id: 'rc123abc', projectId, serverId: remote ? 'test-remote' : 'local', sandboxId: 'relay-test', workspaceId,
            title: 'New sandbox task', state: ready ? 'SANDBOX_THREAD_STATE_STARTED' : 'SANDBOX_THREAD_STATE_PREPARING',
            ...(ready ? { chatId, online: true, sandboxState: 'SANDBOX_STATE_READY', ...(remote ? { baseUrl: 'http://relay-remote.test' } : {}) } : {}),
            createdAt: now(), updatedAt: now(),
        }] } }));
        await page.goto(`${serverUrl}/#repos/${projectId}/project`);
        const chip = page.getByTestId('relay-thread-chip').filter({ hasText: 'New sandbox task' });
        await expect(chip).toHaveAttribute('role', 'link');
        await chip.click();
        await expect(page).toHaveURL(/thread=sandbox%3Arc123abc/);
        await expect(page.getByTestId('projects-remote-note')).toContainText('Making the sandbox');
        await expect(chip.locator('xpath=ancestor::button')).toHaveAttribute('aria-expanded', 'false');
        ready = true;
        await server.store.updateProcess(chatId, { customTitle: 'Ready sandbox task' });
        await expect(page.getByTestId('image-gallery')).toHaveCount(2, { timeout: 15_000 });
        await page.getByTestId('image-gallery-item').first().click();
        await expect(page.getByTestId('image-lightbox')).toBeVisible();
        await page.getByTestId('lightbox-close').click();
        await page.reload();
        await expect(page.getByTestId('image-gallery')).toHaveCount(2);
        await chip.focus();
        await page.keyboard.press('Enter');
        await expect(page).toHaveURL(/thread=sandbox%3Arc123abc/);
        if (remote) expect(remoteReads).toBeGreaterThan(0);
        expect(errors).toEqual([]);
    });
}
