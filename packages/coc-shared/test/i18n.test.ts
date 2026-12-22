import { describe, expect, it } from 'vitest';
import { createMessageLookup, fillMessage, isLanguageSetting, resolveLanguage } from '../src/i18n';

describe('resolveLanguage', () => {
    it('uses the picked language over the device', () => {
        expect(resolveLanguage('en', ['zh-CN'])).toBe('en');
        expect(resolveLanguage('zh-Hans', ['en-US'])).toBe('zh-Hans');
    });

    it.each([
        [['zh-CN'], 'zh-Hans'],
        [['zh-Hant-TW', 'en-US'], 'zh-Hans'],
        [['zh_HK'], 'zh-Hans'],
        [['fr-FR', 'zh-CN'], 'zh-Hans'],
        [['fr-FR'], 'en'],
        [[], 'en'],
    ])('follows the device for System: %j', (device, expected) => {
        expect(resolveLanguage('auto', device)).toBe(expected);
        expect(resolveLanguage(undefined, device)).toBe(expected);
        expect(resolveLanguage('klingon', device)).toBe(expected);
    });
});

it('knows the valid settings', () => {
    expect(['auto', 'en', 'zh-Hans'].every(isLanguageSetting)).toBe(true);
    expect([undefined, '', 'zh', 1].some(isLanguageSetting)).toBe(false);
});

describe('createMessageLookup', () => {
    const en = { git: { files_one: '{{count}} file', files_other: '{{count}} files', push: 'Push' } };
    const zh = { git: { files_other: '{{count}} 个文件' } };

    it('picks the plural form of the language', () => {
        const read = createMessageLookup('en', en, en);
        expect(read('git.files', 1)).toBe('{{count}} file');
        expect(read('git.files', 0)).toBe('{{count}} files');
        expect(createMessageLookup('zh-Hans', zh, en)('git.files', 1)).toBe('{{count}} 个文件');
    });

    it('falls back to English, then to nothing', () => {
        const read = createMessageLookup('zh-Hans', zh, en);
        expect(read('git.push')).toBe('Push');
        expect(read('git.pull')).toBeUndefined();
        expect(read('nowhere.pull')).toBeUndefined();
    });
});

it('fills placeholders and leaves unknown ones', () => {
    expect(fillMessage('{{a}} of {{b}}, {{c}}', { a: 0, b: '$&' })).toBe('0 of $&, {{c}}');
});
