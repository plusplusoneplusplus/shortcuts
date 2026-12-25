import { test, expect, type Locator, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

let script: string;
let css: string;
test.beforeAll(async () => {
    script = await readFile(path.resolve('../coc-dashboard/dist/bundle.js'), 'utf8');
    css = await readFile(path.resolve('../coc-dashboard/dist/bundle.css'), 'utf8');
});

declare global {
    interface Window {
        composerOverflows: { width: number; right: number; sendRight: number; buttons: (string | null)[] }[];
        captureComposerOverflow(html: string): Promise<void>;
    }
}

// Use the full dashboard and real CSS/layout. Only server replies are faked;
// ResizeObserver, the composer, Plugins and Dictate are not mocked.
async function open(page: Page, hash: string, width: number) {
    await page.setViewportSize({ width, height: 768 });
    await page.addInitScript(() => {
        Object.assign(window, {
            __COC_RPC_BATCH__: false,
            __COC_RPC_WS__: false,
            __DASHBOARD_CONFIG__: { apiBasePath: '/api', wsPath: '/ws', features: {
                projectsShellEnabled: true, effortLevelsEnabled: true, voiceDictationEnabled: true,
            } },
        });
        localStorage.setItem('coc-projects-shell-panel-open', 'true');
        window.composerOverflows = [];
        const sample = () => {
            for (const card of document.querySelectorAll('[data-testid="chat-input-bar"]')) {
                const send = card.querySelector('[data-testid="activity-chat-send-btn"]');
                if (!send) continue;
                const box = card.getBoundingClientRect();
                const button = send.getBoundingClientRect();
                if (box.width > 0 && button.right > box.right + 0.5) {
                    if (window.composerOverflows.length === 0) {
                        const snapshot = document.documentElement.cloneNode(true) as HTMLElement;
                        snapshot.querySelectorAll('script, link[rel="stylesheet"]').forEach(el => el.remove());
                        void window.captureComposerOverflow(snapshot.outerHTML);
                    }
                    window.composerOverflows.push({
                        width: box.width, right: box.right, sendRight: button.right,
                        buttons: [...card.querySelectorAll('button')].map(b => b.ariaLabel),
                    });
                }
            }
            requestAnimationFrame(sample);
        };
        requestAnimationFrame(sample);
    });
    const features = { projectsShellEnabled: true, effortLevelsEnabled: true, voiceDictationEnabled: true };
    const project = { id: 'group-test', name: 'Toolbar layout', projectChatId: 'queue_project', repos: [] };
    const chats = ['queue_project', 'queue_thread'].map(id => ({
        id, title: id === 'queue_project' ? 'Toolbar layout' : 'Fix the composer',
        projectId: project.id, kind: id === 'queue_project' ? 'CHAT_KIND_PROJECT_CHAT' : 'CHAT_KIND_THREAD',
        state: 'CHAT_STATE_IDLE', mode: 'CHAT_MODE_AUTOPILOT',
        model: { provider: 'copilot', model: 'gpt-5', effort: 'medium' },
        createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z',
        metadata: { workspaceId: project.id, provider: 'copilot', mode: 'autopilot', chatStyle: 'direct' },
        detail: { workspaceId: project.id, type: 'chat', status: 'completed', sdkSessionId: `session-${id}`,
            promptPreview: 'Keep Send inside the message box', mode: 'autopilot',
            extra: { config: { mode: 'autopilot' } } },
    }));
    let sent = false;
    await page.route('http://coc.test/**', async route => {
        const method = route.request().url().split('/').pop();
        if (route.request().resourceType() === 'document') return route.fulfill({
            contentType: 'text/html',
            body: '<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/bundle.css"><div id="app-root"></div><script defer src="/bundle.js"></script>',
        });
        if (method === 'bundle.js') return route.fulfill({ contentType: 'text/javascript', body: script });
        if (method === 'bundle.css') return route.fulfill({ contentType: 'text/css', body: css });
        let body: unknown = {};
        if (method === 'GetServer') body = { server: { id: 'local', name: 'Test', features } };
        if (method === 'ListRepos') body = { repos: [
            { id: 'global-workspace-00', name: 'Global', virtual: true },
            { id: project.id, name: project.name, virtual: true, group: true, project },
        ] };
        if (method === 'ListProjects') body = { projects: [project] };
        if (method === 'GetProject') body = { project };
        if (method === 'GetSettings') body = { values: { hasSeenWelcome: true, onboardingProgress: { hasCompletedTour: true, dismissed: true } } };
        if (method === 'ListChats') body = { chats };
        if (method === 'GetChat') body = { chat: chats.find(chat => chat.id === route.request().postDataJSON().id) };
        if (method === 'ListMessages') body = { messages: sent ? [{
            id: 'reply', chatId: route.request().postDataJSON().chatId, role: 'ROLE_ASSISTANT',
            turn: { role: 'assistant', content: 'Message received.', turnIndex: 0, timestamp: '2026-12-01T00:00:00Z' },
        }] : [], totalTurns: sent ? 1 : 0 };
        if (method === 'SendMessage') {
            sent = true;
            body = { chat: chats.find(chat => chat.id === route.request().postDataJSON().chatId), delivery: { delivery: 'queued' } };
        }
        if (method === 'ListExtensions') body = { extensions: route.request().postData()?.includes('EXTENSION_KIND_PLUGIN')
            ? [{ id: 'plugin:layout', name: 'Layout tools', kind: 'EXTENSION_KIND_PLUGIN', installed: true, providers: ['copilot'], globalSetting: 'EXTENSION_SETTING_ON' }]
            : [{ id: 'provider:copilot', kind: 'EXTENSION_KIND_PROVIDER', name: 'Copilot', enabled: true, agentProvider: { available: true } }] };
        if (method === 'GetExtension') body = { extension: { id: 'provider:copilot', kind: 'EXTENSION_KIND_PROVIDER', name: 'Copilot', enabled: true, agentProvider: {
            available: true, models: [], effortTiers: {
                low: { model: 'gpt-5', effort: 'low' },
                medium: { model: 'gpt-5', effort: 'medium' },
                high: { model: 'gpt-5', effort: 'high' },
            },
        } } };
        return route.fulfill({ contentType: 'application/json', body: JSON.stringify(body) });
    });
    await page.goto(`http://coc.test/${hash}`);
}

async function expectSendInside(card: Locator) {
    await expect(card.getByRole('button', { name: 'Send', exact: true })).toBeVisible();
    await expect.poll(() => card.evaluate(el => {
        const send = el.querySelector<HTMLButtonElement>('[data-testid="activity-chat-send-btn"]');
        // Stop takes its place while a reply runs.
        if (!send) return null;
        const button = send.getBoundingClientRect();
        const box = el.getBoundingClientRect();
        const hit = document.elementFromPoint(button.right - 2, button.top + button.height / 2);
        let clipped = false;
        for (let parent: Element | null = el; parent; parent = parent.parentElement) {
            if (getComputedStyle(parent).overflowX === 'visible') continue;
            const bounds = parent.getBoundingClientRect();
            clipped ||= button.left < bounds.left - 0.5 || button.right > bounds.right + 0.5;
        }
        return {
            insideBox: button.left >= box.left && button.right <= box.right,
            clipped,
            hittable: hit === send || send.contains(hit),
        };
    })).toEqual({ insideBox: true, clipped: false, hittable: true });
}

test('restored two-line draft has no placeholder', async ({ page }) => {
    await page.exposeFunction('captureComposerOverflow', async () => {});
    await open(page, '#repos/group-test/chats/queue_thread', 1024);
    const input = page.getByTestId('activity-chat-input');
    await expect(input).toBeVisible();
    await expect.poll(() => input.evaluate(el => getComputedStyle(el, '::before').content)).toContain('Reply');
    await input.click();
    await page.keyboard.type('one');
    await page.keyboard.press('Shift+Enter');
    await page.keyboard.type('two');
    await expect(input).toHaveJSProperty('innerText', 'one\ntwo');
    await page.reload();
    await expect(input).toHaveJSProperty('innerText', 'one\ntwo');
    await expect(input).toHaveJSProperty('innerHTML', 'one<br>two');
    expect(await input.evaluate(el => el.matches(':has(> br:only-child)'))).toBe(true);
    await expect.poll(() => input.evaluate(el => getComputedStyle(el, '::before').content)).toBe('none');
    await page.screenshot({ path: test.info().outputPath('restored-draft.png') });
});

for (const scenario of [
    { name: 'idle thread with sidebar and right panel', hash: '#repos/group-test/chats/queue_thread', width: 1024 },
    { name: 'project chat with sidebar and right panel', hash: '#repos/group-test', width: 1024 },
    { name: 'thread opened in the right panel', hash: '#repos/group-test?thread=queue_thread', width: 1024, panel: true },
    { name: 'desktop chat resized with every control enabled', hash: '#repos/group-test/chats/queue_thread', width: 1600, resize: true },
    { name: 'phone chat', hash: '#repos/group-test/chats/queue_thread', width: 375 },
    { name: 'small phone chat', hash: '#repos/group-test/chats/queue_thread', width: 320 },
]) {
    test(`Send stays inside the box: ${scenario.name}`, async ({ page }) => {
        const errors: string[] = [];
        page.on('pageerror', error => errors.push(error.message));
        await page.exposeFunction('captureComposerOverflow', async (html: string) => {
            // Freeze the failing DOM: screenshot() itself can otherwise wait
            // long enough for the delayed ResizeObserver update to hide it.
            const snapshot = await page.context().newPage();
            await snapshot.setViewportSize(page.viewportSize()!);
            await snapshot.setContent(html);
            await snapshot.addStyleTag({ content: css });
            await snapshot.screenshot({ path: test.info().outputPath('overflow.png') });
            await snapshot.close();
        });
        await open(page, scenario.hash, scenario.width);
        const host = scenario.panel ? page.getByTestId('projects-panel-thread') : page;
        const card = host.locator('[data-testid="chat-input-bar"]:visible').first();
        await expect(card).toBeVisible({ timeout: 15_000 });
        await expect(card.getByTestId('agent-selector-chip-btn')).toHaveAttribute('aria-label', /Agent: Copilot/);
        await expect(card.getByTestId('chat-plugins-btn')).toBeVisible();
        await expect(card.getByRole('button', { name: 'Dictate', exact: true })).toBeVisible();
        const toolbar = card.getByTestId('chat-input-toolbar');
        if (!scenario.panel && scenario.width === 1024) {
            const bounds = (await card.boundingBox())!;
            expect(bounds.width).toBeGreaterThan(300);
            expect(bounds.width).toBeLessThan(350);
        }
        await expectSendInside(card);
        await page.screenshot({ path: test.info().outputPath('loaded.png') });

        const checkSelectors = async (capture = false) => {
            const narrow = await toolbar.evaluate(el => {
                const style = getComputedStyle(el);
                return el.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) < 400;
            });
            const more = card.getByRole('button', { name: 'More actions', exact: true });
            if (narrow) await more.click();
            const settings = narrow ? card.getByTestId('chat-toolbar-overflow-selectors') : card;
            await expect(settings.getByRole('button', { name: 'Effort tier: Medium', exact: true })).toBeVisible();
            await expect(settings.getByRole('button', { name: 'Style: Direct', exact: true })).toBeVisible();
            if (narrow) {
                await expect(toolbar.locator(':scope > [data-testid="follow-up-effort-tier-selector"]')).toBeHidden();
                await expect(toolbar.locator(':scope > [data-testid="follow-up-chat-style-selector"]')).toBeHidden();
                if (capture) await page.screenshot({ path: test.info().outputPath('more-actions.png') });
                await more.click();
            }
        };
        await checkSelectors(true);
        if (scenario.resize) {
            await expect(toolbar.locator(':scope > [data-testid="follow-up-chat-style-selector"]')).toBeVisible();
            for (const width of [500, 420, 399, 335, 300, 500]) {
                await card.evaluate((el, next) => { el.style.width = `${next}px`; }, width);
                await expectSendInside(card);
                await checkSelectors();
            }
        }

        const input = card.getByRole('textbox', { name: 'Message' });
        await input.fill('Check the toolbar after sending.');
        const sent = page.waitForResponse(response => response.url().endsWith('.ChatService/SendMessage'));
        await card.getByRole('button', { name: 'Send', exact: true }).click();
        await sent;
        await expect(input).toHaveText('');
        await expectSendInside(card);
        await checkSelectors();
        expect(await page.evaluate(() => window.composerOverflows)).toEqual([]);
        expect(errors).toEqual([]);
        await page.screenshot({ path: test.info().outputPath('after-send.png') });

        await page.reload();
        await expect(card.getByTestId('chat-plugins-btn')).toBeVisible();
        await checkSelectors();
        await expectSendInside(card);
        expect(await page.evaluate(() => window.composerOverflows)).toEqual([]);
    });
}
