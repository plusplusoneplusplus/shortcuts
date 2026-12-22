import { afterEach, describe, expect, it, vi } from 'vitest';
import { render } from '@testing-library/react';

afterEach(() => {
    vi.resetModules();
    delete (window as { __DASHBOARD_CONFIG__?: unknown }).__DASHBOARD_CONFIG__;
});

async function load(language?: string) {
    vi.resetModules();
    (window as { __DASHBOARD_CONFIG__?: unknown }).__DASHBOARD_CONFIG__ = { language };
    const i18n = await import('../../src/i18n');
    const { Tr } = await import('../../src/i18n/Tr');
    return { ...i18n, Tr };
}

describe('dashboard messages', () => {
    it('reads the language the server put in the page', async () => {
        const en = await load();
        expect(en.tr('common.cancel')).toBe('Cancel');
        expect(en.locale).toBe('en-US');
        expect(en.tr('admin.countPlugins', { count: 1 })).toBe('1 plugin');

        const zh = await load('zh-Hans');
        expect(zh.tr('common.cancel')).toBe('取消');
        expect(zh.tr('admin.countPlugins', { count: 1 })).toBe('1 个插件');
        expect(zh.locale).toBe('zh-Hans');
        expect(document.documentElement.lang).toBe('zh-Hans');
    });

    it('tells the desktop app which language the page shows', async () => {
        const setLanguage = vi.fn();
        (window as { cocDesktop?: unknown }).cocDesktop = { setLanguage };
        try {
            await load('zh-Hans');
            await load('auto');
        } finally {
            delete (window as { cocDesktop?: unknown }).cocDesktop;
        }
        expect(setLanguage.mock.calls).toEqual([['zh-Hans'], ['en']]);
    });

    it('shows fixed server text in the page language and leaves other text alone', async () => {
        const zh = await load('zh-Hans');
        expect(zh.serverText('Approve once')).toBe('批准一次');
        expect(zh.serverText('Fix the login page')).toBe('Fix the login page');
        expect(zh.notificationBody('Decision: Merge now?')).toBe('决策：Merge now?');
        const en = await load();
        expect(en.notificationBody('Decision: Merge now?')).toBe('Decision: Merge now?');
    });

    it('puts elements and values inside a sentence', async () => {
        const { Tr } = await load();
        const { container } = render(<Tr k="admin.labelCannotBeConfiguredRightNow" vars={{ label: <i>Mac</i> }} tags={{ b: <strong className="x" /> }} />);
        expect(container.innerHTML).toBe('<strong class="x"><i>Mac</i></strong> cannot be configured right now.');
    });

    it('keeps angle brackets that are not a known tag', async () => {
        const { Tr } = await load();
        const { container } = render(<Tr k="admin.thisBridgeReadsATeamChannel" tags={{ code: <code /> }} />);
        expect([...container.querySelectorAll('code')].map(c => c.textContent)).toEqual(['/list repos', '/select repo <name>']);
    });

    it('translates registry settings and falls back to the registry English', async () => {
        await load('zh-Hans');
        const { translateSetting } = await import('../../src/react/admin/settingText');
        const def = { key: 'terminal.enabled', ui: { label: 'Terminal', hint: 'Hint' } } as never;
        expect(translateSetting(def).ui!.label).toBe('终端');
        expect(translateSetting({ key: 'new.setting', ui: { label: 'New', hint: 'Hint' } } as never).ui!.label).toBe('New');
    });
});
