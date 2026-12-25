import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { createMessageBox } from '../src/message-box';

class Window extends EventEmitter {
    destroyed = false;
    visible = true;
    minimized = false;
    isDestroyed() { return this.destroyed; }
    isVisible() { return this.visible; }
    isMinimized() { return this.minimized; }
}

function app(platform: NodeJS.Platform, window: Window | null, bringBack: (host: { window: Window | null }) => void = () => {}) {
    const state = { window };
    const show = vi.fn(async () => ({ response: 1, checkboxChecked: false }));
    const back = vi.fn(() => bringBack(state));
    const ask = createMessageBox<any>({ platform, getWindow: () => state.window, bringBack: back, show });
    return { ask, show, back, state };
}

const question = { message: 'An update is available', cancelId: 2 };

describe('message boxes', () => {
    it('belong to the main window on macOS, so the app goes on while one is open', async () => {
        const window = new Window();
        const { ask, show, back } = app('darwin', window);
        expect(await ask(question)).toMatchObject({ response: 1 });
        expect(show).toHaveBeenCalledWith(question, window);
        expect(back).not.toHaveBeenCalled();
    });

    it.each(['closed', 'closed and forgotten'])('make the main window again when it is %s, and wait until it shows', async how => {
        const old = new Window();
        old.destroyed = true;
        const made = new Window();
        made.visible = false;
        const { ask, show } = app('darwin', how === 'closed' ? old : null, state => { state.window = made; });
        const answer = ask(question);
        await new Promise(resolve => { setImmediate(resolve); });
        expect(show).not.toHaveBeenCalled();
        made.visible = true;
        made.emit('show');
        expect(await answer).toMatchObject({ response: 1 });
        expect(show).toHaveBeenCalledWith(question, made);
    });

    it.each(['hidden', 'minimized'])('bring back a %s window', async how => {
        const window = new Window();
        if (how === 'hidden') {window.visible = false;} else {window.minimized = true;}
        const { ask, show, back } = app('darwin', window, () => { window.visible = true; window.minimized = false; });
        await ask(question);
        expect(back).toHaveBeenCalledOnce();
        expect(show).toHaveBeenCalledWith(question, window);
    });

    it('count as cancelled when the window closes before it showed', async () => {
        const window = new Window();
        window.visible = false;
        const { ask, show } = app('darwin', window);
        const answer = ask(question);
        window.destroyed = true;
        window.emit('closed');
        expect(await answer).toMatchObject({ response: 2 });
        expect(show).not.toHaveBeenCalled();
    });

    it.each(['win32', 'linux'] as const)('stay without a window on %s, where they never stop the app', async platform => {
        const { ask, show, back } = app(platform, null);
        await ask(question);
        expect(show).toHaveBeenCalledWith(question);
        expect(back).not.toHaveBeenCalled();
    });
});
