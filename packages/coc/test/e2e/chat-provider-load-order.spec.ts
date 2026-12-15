/** Real Chromium and server; transcript and provider latency are mocked. */
import { writeFile } from 'node:fs/promises';
import { test, expect } from './fixtures/server-fixture';
import { routeChatTurns } from './fixtures/chat-rpc';
import { seedProcess } from './fixtures/seed';

test('shows messages while provider details are still pending', async ({ page, serverUrl }, testInfo) => {
    const id = 'queue_provider-load-order';
    await seedProcess(serverUrl, id, { promptPreview: 'Load order', fullPrompt: 'Load order', status: 'completed', type: 'chat' });
    await routeChatTurns(page, id, [
        { role: 'user', content: 'Load order', timestamp: new Date().toISOString(), turnIndex: 0, timeline: [] },
        { role: 'assistant', content: 'Messages are ready before provider details.', timestamp: new Date().toISOString(), turnIndex: 1, timeline: [] },
    ]);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let messagesAnswered = false;
    let providerRequests = 0;
    let providerFinished = 0;
    let earlyProviderRequests = 0;
    page.on('response', response => {
        if (response.url().endsWith('.ChatService/ListMessages')) messagesAnswered = true;
    });
    await page.route('**/rpc/coc.v1.ExtensionService/GetExtension', async route => {
        if (!String(route.request().postDataJSON()?.id ?? '').startsWith('provider:')) return route.fallback();
        providerRequests++;
        if (!messagesAnswered) earlyProviderRequests++;
        await gate;
        await route.continue();
        providerFinished++;
    });
    const started = Date.now();
    try {
        await page.goto(`${serverUrl}/#popout/activity/${id}`);
        await expect(page.getByText('Messages are ready before provider details.', { exact: true })).toBeVisible();
        const messagesVisibleMs = Date.now() - started;
        await expect.poll(() => providerRequests).toBeGreaterThan(0);
        expect(earlyProviderRequests).toBe(0);
        expect(providerFinished).toBe(0);
        await page.screenshot({ path: testInfo.outputPath('messages-before-provider.png') });
        const evidence = testInfo.outputPath('load-order.json');
        await writeFile(evidence, JSON.stringify({ messagesVisibleMs, providerRequests, earlyProviderRequests, providerFinished, mocked: 'Transcript and blocked provider details; real Chromium, SPA and server' }, null, 2));
        await testInfo.attach('load-order', { path: evidence, contentType: 'application/json' });
    } finally {
        release();
        await page.unrouteAll({ behavior: 'wait' });
    }
});
