import { describe, expect, it } from 'vitest';
import { browserKeyInput } from '../../../src/react/features/repo-detail/unified-right-panel/serverBrowserKeys';

const press = (key: string, extra: Partial<Parameters<typeof browserKeyInput>[0]> = {}, mac = false) => browserKeyInput({
    type: 'keydown', key, code: '', keyCode: 0, repeat: false, isComposing: false, altKey: false, shiftKey: false, ctrlKey: false, metaKey: false, ...extra,
}, mac);

describe('browserKeyInput', () => {
    it('sends plain and shortcut keys to the page, naming the shortcut key by role', () => {
        expect(press('a')).toEqual({ kind: 'key', event: 'down', key: 'a', code: '', keyCode: 0 });
        expect(press('Enter', { type: 'keyup', shiftKey: true })).toMatchObject({ event: 'up', shift: true });
        expect(press('s', { ctrlKey: true })).toMatchObject({ primary: true });
        expect(press('s', { metaKey: true }, true)).toMatchObject({ primary: true });
        expect(press('a', { ctrlKey: true }, true)).toMatchObject({ control: true });
    });

    it('leaves app shortcuts, the clipboard and text composition alone', () => {
        for (const key of ['t', 'W', 'l', 'r', 'k', 'c', 'x', 'v', '1', 'Tab']) {
            expect(press(key, { ctrlKey: true }), key).toBeNull();
            expect(press(key, { metaKey: true }, true), key).toBeNull();
        }
        expect(press('Tab')).not.toBeNull();
        expect(press('Dead')).toBeNull();
        expect(press('a', { isComposing: true })).toBeNull();
        expect(press('Control', { ctrlKey: true })).toBeNull();
    });

    it('types AltGr characters as text', () => {
        expect(press('@', { ctrlKey: true, altKey: true })).toEqual({ kind: 'key', event: 'down', key: '@', code: '', keyCode: 0 });
    });
});
