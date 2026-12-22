import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const handlers = new Map<string, (...args: unknown[]) => void>();
let deviceLanguages = ['en-US'];

vi.mock('electron', () => ({
    app: { getPreferredSystemLanguages: () => deviceLanguages },
    ipcMain: { on: (channel: string, listener: (...args: unknown[]) => void) => handlers.set(channel, listener) },
}));

import { LANGUAGE_FILENAME, SET_LANGUAGE_CHANNEL, setupDesktopLanguage } from '../src/desktop-language';
import { desktopLanguage, setDesktopLanguage, tr } from '../src/i18n';
import en from '../src/locales/en.json';
import zhHans from '../src/locales/zh-Hans.json';

describe('desktop language', () => {
    let dataDir: string;
    const send = (value: unknown) => handlers.get(SET_LANGUAGE_CHANNEL)!({}, value);

    beforeEach(() => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-language-'));
        deviceLanguages = ['en-US'];
        handlers.clear();
    });
    afterEach(() => {
        setDesktopLanguage('en');
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    it('starts in the device language when the dashboard has not reported one', () => {
        deviceLanguages = ['fr-FR', 'zh-CN'];
        setupDesktopLanguage(dataDir, vi.fn());
        expect(desktopLanguage()).toBe('zh-Hans');
        expect(tr('menu.quitApp')).toBe('退出 CoC');
    });

    it('follows the dashboard and starts in its language next time', () => {
        const onChange = vi.fn();
        setupDesktopLanguage(dataDir, onChange);
        send('zh-Hans');
        send('zh-Hans');
        expect(onChange).toHaveBeenCalledTimes(1);

        setDesktopLanguage('en');
        setupDesktopLanguage(dataDir, vi.fn());
        expect(desktopLanguage()).toBe('zh-Hans');
    });

    it('keeps a reported language that matches the device', () => {
        const onChange = vi.fn();
        setupDesktopLanguage(dataDir, onChange);
        send('en');
        expect(onChange).not.toHaveBeenCalled();
        deviceLanguages = ['zh-CN'];
        setupDesktopLanguage(dataDir, vi.fn());
        expect(desktopLanguage()).toBe('en');
    });

    it('ignores unknown languages and a broken file', () => {
        fs.writeFileSync(path.join(dataDir, LANGUAGE_FILENAME), '{');
        const onChange = vi.fn();
        setupDesktopLanguage(dataDir, onChange);
        for (const value of ['auto', 'fr', { language: 'zh-Hans' }, undefined]) send(value);
        expect(onChange).not.toHaveBeenCalled();
        expect(desktopLanguage()).toBe('en');
    });
});

describe('desktop language files', () => {
    const texts = (messages: Record<string, Record<string, string>>) => new Map(
        Object.entries(messages).filter(([area]) => area !== 'serverText').flatMap(([area, keys]) => Object.entries(keys).map(([key, text]) => [`${area}.${key}`, text] as const)),
    );
    const placeholders = (text: string) => [...text.matchAll(/\{\{(\w+)\}\}/g)].map(match => match[1]).sort();

    it('Chinese has every message, with the same placeholders', () => {
        const chinese = texts(zhHans);
        const english = texts(en);
        expect([...chinese.keys()].sort()).toEqual([...english.keys()].filter(key => !key.endsWith('_one')).sort());
        for (const [key, text] of chinese) expect([key, placeholders(text)]).toEqual([key, placeholders(english.get(key)!)]);
    });
});
