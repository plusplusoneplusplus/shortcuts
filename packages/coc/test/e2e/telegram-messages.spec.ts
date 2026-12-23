/** Telegram in the Messages view, from the sign-in in Admin to a live message, against the SDK's mock Telegram server. */
import { test as base, expect } from './fixtures/server-fixture';
import { updateServerSettings } from './fixtures/seed';

const { startMockTelegramServer } = require('@plusplusoneplusplus/coc-native');

const test = base.extend<{ telegram: any }>({
    telegram: async ({}, use) => {
        const telegram = await startMockTelegramServer();
        telegram.revoke();
        telegram.setPassword('correct horse');
        telegram.addUser(7, 'Sam Lee');
        telegram.postAs(7, 'u7', 'Train is late.');
        await use(telegram);
        telegram.close();
    },
    telegramMockAddress: async ({ telegram }, use) => { await use(telegram.address); },
});

test('signs in to Telegram in Admin, then reads and answers it in Messages', async ({ page, serverUrl, telegram }) => {
    test.setTimeout(60_000);
    expect((await updateServerSettings(serverUrl, { 'features.projectsShell': true })).status).toBe(200);
    await page.goto(`${serverUrl}/#admin/telegram`);
    const card = page.getByTestId('telegram-connection-card');
    await card.getByLabel('API ID').fill(String(telegram.apiId));
    await card.getByLabel('API hash').fill(telegram.apiHash);
    await card.getByLabel('Phone number').fill(telegram.phone);
    await card.getByRole('button', { name: 'Send code' }).click();
    await card.getByLabel('Sign-in code').fill('1');
    await card.getByRole('button', { name: 'Connect' }).click();
    await expect(card.getByRole('alert')).toContainText('not right');
    await card.getByLabel('Sign-in code').fill(telegram.code);
    await card.getByRole('button', { name: 'Connect' }).click();
    await expect(card.getByText('Your hint: the usual')).toBeVisible();
    await card.getByLabel('Two-step verification password').fill('correct horse');
    await card.getByRole('button', { name: 'Connect' }).click();
    await expect(card.getByText('Mock Me')).toBeVisible();

    await page.goto(`${serverUrl}/#messages`);
    await page.getByTestId('messages-conversation').filter({ hasText: 'Sam Lee' }).click();
    await expect(page.getByTestId('messages-message').filter({ hasText: 'Train is late.' })).toBeVisible();
    await page.getByTestId('messages-composer').fill('No rush');
    await page.getByTestId('messages-composer').press('Enter');
    await expect.poll(() => telegram.messages('u7').map((m: any) => m.text)).toEqual(['Train is late.', 'No rush']);
    telegram.typeAs(7, 'u7');
    await expect(page.getByTestId('messages-typing')).toContainText('Sam Lee');
    telegram.postAs(7, 'u7', 'On my way');
    await expect(page.getByTestId('messages-message').filter({ hasText: 'On my way' })).toBeVisible();

    await page.goto(`${serverUrl}/#admin/telegram`);
    await card.getByRole('button', { name: 'Disconnect' }).click();
    await expect(card.getByLabel('API ID')).toBeVisible();
    expect(telegram.signedIn).toBe(false);
});
