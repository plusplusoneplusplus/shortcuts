import { expect, type Locator, type Page } from '@playwright/test';

/**
 * Open a chat message's hover-bar ⋯ menu and return its timestamp, which
 * only shows inside that menu. Asserts the timestamp is visible, then closes the menu.
 */
export async function openMoreMenuTimestamp(page: Page, message: Locator): Promise<Locator> {
    // Hover the element that owns the hover bar (the user bubble sits right-aligned
    // inside a full-width row, so the row's centre may miss it).
    await message.getByTestId('turn-action-bar').locator('xpath=..').hover();
    await message.getByTestId('bubble-more-btn').click();
    const menu = message.getByTestId('turn-more-menu');
    const timestamp = menu.locator('.timestamp');
    await expect(timestamp).toBeVisible();
    // Close it again so the open menu can't cover the next message.
    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();
    return timestamp;
}
