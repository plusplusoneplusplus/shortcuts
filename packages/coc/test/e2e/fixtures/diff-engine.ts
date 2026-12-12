import type { Page } from '@playwright/test';

/**
 * Render file diffs with the classic patch viewer on this page. The editor
 * (Monaco) is used whenever both file versions load, so every file-content
 * request fails here and the diff falls back to the classic viewer. The shared
 * e2e server is untouched; only this page's requests are routed.
 */
export async function useClassicDiffEngine(page: Page): Promise<void> {
    await page.route(/\/files\/.+\/(diff-)?content(\?|$)/, route => route.fulfill({
        status: 500,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ error: 'Editor content disabled for this test' }),
    }));
}
