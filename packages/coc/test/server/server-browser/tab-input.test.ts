import { describe, expect, it } from 'vitest';
import type { BrowserStreamInput } from '@plusplusoneplusplus/coc-shared/coc';
import { browserInputCall } from '../../../src/server/server-browser/tab-input';

const size = { width: 1000, height: 500 };
const key = (key: string, extra: Partial<Extract<BrowserStreamInput, { kind: 'key' }>> = {}) =>
    browserInputCall({ kind: 'key', event: 'down', key, code: '', keyCode: 0, ...extra }, size, 'linux')[1];

describe('browserInputCall', () => {
    it('places the mouse by fractions of the page', () => {
        expect(browserInputCall({ kind: 'mouse', event: 'down', x: 0.5, y: 0.1, button: 'left', buttons: 1, clicks: 2, shift: true }, size)).toEqual([
            'Input.dispatchMouseEvent', { type: 'mousePressed', x: 500, y: 50, button: 'left', buttons: 1, clickCount: 2, modifiers: 8 },
        ]);
        expect(browserInputCall({ kind: 'wheel', x: 1, y: 1, deltaX: 0, deltaY: -20 }, size)[1]).toMatchObject({ type: 'mouseWheel', x: 1000, y: 500, deltaY: -20 });
    });

    it('types text for characters and Enter, but not for named keys or shortcuts', () => {
        expect(key('å', { alt: true })).toMatchObject({ type: 'keyDown', text: 'å', modifiers: 1 });
        expect(key('Enter')).toMatchObject({ type: 'keyDown', text: '\r' });
        expect(key('ArrowLeft')).toMatchObject({ type: 'rawKeyDown' });
        expect(key('ArrowLeft')).not.toHaveProperty('text');
        expect(key('k', { primary: true })).not.toHaveProperty('text');
        expect(browserInputCall({ kind: 'text', text: 'pasted' }, size)).toEqual(['Input.insertText', { text: 'pasted' }]);
    });

    it("presses the server platform's shortcut key and runs editing commands", () => {
        const all: BrowserStreamInput = { kind: 'key', event: 'down', key: 'a', code: 'KeyA', keyCode: 65, primary: true };
        expect(browserInputCall(all, size, 'linux')[1]).toMatchObject({ modifiers: 2, commands: ['selectAll'] });
        expect(browserInputCall(all, size, 'darwin')[1]).toMatchObject({ modifiers: 4, commands: ['selectAll'] });
        expect(key('Z', { primary: true, shift: true })).toMatchObject({ commands: ['redo'] });
    });
});
