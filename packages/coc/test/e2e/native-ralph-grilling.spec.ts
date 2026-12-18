import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Tool } from '@plusplusoneplusplus/coc-agent-sdk';
import { test, expect, safeRmSync } from './fixtures/server-fixture';
import { request, seedWorkspace, seedQueueTask, updateServerSettings } from './fixtures/seed';

test('delegated native questions and goal review survive refresh, with no execution before confirmation', async ({ serverUrl, mockAI, page }) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-grill-browser-'));
    const workspaceId = `native-grill-${Date.now().toString(36)}`;
    try {
        await seedWorkspace(serverUrl, workspaceId, 'Native grill', root);
        const config = await updateServerSettings(serverUrl, { 'ralph.enabled': true });
        expect(config.status).toBe(200);
        let child: { thread: string; sessionId: string } | undefined;
        mockAI.mockSendMessage.mockImplementation(async (opts: { prompt?: string; tools?: Tool<unknown>[] }) => {
            if (opts.prompt?.includes('Delegate this native interview')) {
                const send = opts.tools?.find(tool => tool.name === 'send_message');
                if (!send?.handler) throw new Error('Delegation tool missing');
                child = await send.handler({ content: 'Build a native interview', title: 'Native interview', workspaceId,
                    mode: 'ralph', entryPoint: 'grill', provider: 'copilot', model: 'gpt-5.4' },
                { sessionId: 'parent', toolCallId: 'native-delegate', toolName: 'send_message', arguments: {} }) as typeof child;
                return { success: true, response: 'Interview created', sessionId: 'parent' };
            }
            // ask_user posts the question and returns; the answer comes back as the interview's next turn.
            const answered = opts.prompt?.match(/Answer: (\S+)/)?.[1];
            if (opts.prompt?.includes('<coc-ask-user-resume>') && answered) {
                return { success: true, sessionId: 'interview', response: `## Goal\nBuild the feature in ${answered}.\n\n## Acceptance Criteria\n- Tests pass.` };
            }
            const ask = opts.tools?.find(tool => tool.name === 'ask_user');
            if (!ask?.handler) throw new Error('Native Ask User missing');
            await ask.handler({ questions: [{ question: 'Which language should the feature use?', type: 'text' }] },
                { sessionId: 'interview', toolCallId: 'native-question', toolName: 'ask_user', arguments: {} });
            return { success: true, sessionId: 'interview', response: 'Asked which language to use.' };
        });
        await seedQueueTask(serverUrl, { type: 'chat', repoId: workspaceId,
            payload: { kind: 'chat', workspaceId, mode: 'ask', prompt: 'Delegate this native interview' } });
        await expect.poll(() => child?.thread, { timeout: 15_000 }).toBeTruthy();
        const url = `${serverUrl}/#repos/${encodeURIComponent(workspaceId)}/activity/${child!.thread}`;
        await page.goto(url);
        const question = page.getByTestId('ask-user-inline');
        await expect(question).toBeVisible({ timeout: 15_000 });
        await expect(page.getByTestId('ralph-start-btn')).toHaveCount(0);
        await page.reload();
        await expect(question).toContainText('Which language', { timeout: 15_000 });
        await page.getByTestId('ask-user-text-input').fill('TypeScript');
        await page.getByTestId('ask-user-submit-all-btn').click();
        await expect.poll(async () => {
            const res = await request(`${serverUrl}/api/processes/${child!.thread}`);
            return JSON.parse(res.body).process?.metadata?.ralphGoal?.revision;
        }, { timeout: 15_000 }).toBeTruthy();
        const before = await request(`${serverUrl}/api/queue/history?repoId=${encodeURIComponent(workspaceId)}`);
        expect(before.body).not.toContain('"phase":"executing"');
        await page.reload();
        await expect(page.getByTestId('ralph-start-btn')).toBeVisible({ timeout: 15_000 });
        await page.getByTestId('ralph-start-btn').click();
        await expect(page.getByTestId('ralph-goal-spec-input')).toHaveValue(/TypeScript/);
        // Exercise the native review payload; admit no execution in this browser fixture.
        let approval: any;
        await page.route('**/rpc/coc.v1.AutomationService/CreateAutomation', async route => {
            const req = route.request().postDataJSON();
            if (!req?.ralph?.interview) { await route.continue(); return; }
            approval = req.ralph.interview;
            await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ralph: { chatId: 'queue_mock-approved' } }) });
        });
        await page.getByTestId('ralph-confirm-start-btn').click();
        await expect.poll(() => approval).toBeTruthy();
        expect(approval.repoId).toBe(workspaceId);
        expect(approval.goalRevision).toMatch(/^[a-f0-9]{64}$/);
        expect(approval.goalSpec).toContain('## Goal');
    } finally { safeRmSync(root); }
});
