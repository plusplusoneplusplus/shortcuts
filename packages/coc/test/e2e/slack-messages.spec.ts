/** Slack in the Messages view, from the Admin card to a live message, against the SDK's mock Slack server. */
import { test as base, expect } from './fixtures/server-fixture';
import { updateServerSettings } from './fixtures/seed';

const { startMockSlackServer } = require('@plusplusoneplusplus/coc-native');

const test = base.extend<{ slack: any }>({
    slack: async ({}, use) => {
        const slack = await startMockSlackServer();
        slack.addUser('U0ANA', 'Ana');
        slack.addDirectMessage('D0ANA', 'U0ANA');
        slack.addChannel('C0LAUNCH', 'launch', ['U0ANA']);
        slack.postAs('U0ANA', 'D0ANA', 'Lunch at noon?');
        slack.postAs('U0ANA', 'C0LAUNCH', 'Launch is on Thursday.');
        await use(slack);
        slack.close();
    },
    slackApiUrl: async ({ slack }, use) => { await use(slack.baseUrl); },
});

test('connects Slack in Admin, then reads and answers it in Messages', async ({ page, serverUrl, slack }) => {
    test.setTimeout(60_000);
    expect((await updateServerSettings(serverUrl, { 'features.projectsShell': true })).status).toBe(200);
    await page.goto(`${serverUrl}/#admin/slack`);
    const card = page.getByTestId('slack-connection-card');
    await card.getByLabel('User token').fill(slack.token);
    await card.getByLabel('App-level token').fill('xapp-wrong');
    await card.getByRole('button', { name: 'Connect' }).click();
    await expect(card.getByRole('alert')).toContainText('refused');
    await card.getByLabel('App-level token').fill(slack.appToken);
    await card.getByRole('button', { name: 'Connect' }).click();
    await expect(card.getByText('Mock workspace')).toBeVisible();

    await page.goto(`${serverUrl}/#messages`);
    await page.getByTestId('messages-conversation').filter({ hasText: 'Ana' }).click();
    await expect(page.getByText('Lunch at noon?').last()).toBeVisible();
    await page.getByTestId('messages-composer').fill('See you there');
    await page.getByTestId('messages-composer').press('Enter');
    await expect.poll(() => slack.messages('D0ANA').map((m: any) => m.text)).toEqual(['Lunch at noon?', 'See you there']);
    slack.postAs('U0ANA', 'D0ANA', 'Great');
    await expect(page.getByTestId('messages-message').filter({ hasText: 'Great' })).toBeVisible();

    await page.getByTestId('messages-channel').filter({ hasText: 'launch' }).click();
    await expect(page.getByText('Launch is on Thursday.')).toBeVisible();
    slack.postAs('U0ANA', 'C0LAUNCH', 'Moved to Friday.');
    await expect(page.getByText('Moved to Friday.')).toBeVisible();

    await page.goto(`${serverUrl}/#admin/slack`);
    await card.getByRole('button', { name: 'Disconnect' }).click();
    await expect(card.getByLabel('User token')).toBeVisible();
});
