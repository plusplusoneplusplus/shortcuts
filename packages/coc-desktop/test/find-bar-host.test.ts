import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
    CLOSE_FIND_BAR_CHANNEL, FIND_IN_PAGE_CHANNEL, FIND_RESULT_CHANNEL,
    OPEN_FIND_BAR_CHANNEL, STOP_FIND_IN_PAGE_CHANNEL,
} from '../src/find-in-page';

const mocks = vi.hoisted(() => ({ ipc: new Map<string, (...args: unknown[]) => void>(), bars: [] as FakeView[] }));

function contents(id: number) {
    let requestId = 0;
    return Object.assign(new EventEmitter(), {
        id, isDestroyed: vi.fn(() => false), focus: vi.fn(), close: vi.fn(),
        loadURL: vi.fn().mockResolvedValue(undefined),
        executeJavaScript: vi.fn().mockResolvedValue(undefined),
        findInPage: vi.fn(() => ++requestId), stopFindInPage: vi.fn(), send: vi.fn(),
    });
}

class FakeView {
    webContents = contents(100 + mocks.bars.length);
    setBounds = vi.fn();
    constructor() { mocks.bars.push(this); }
}

vi.mock('electron', () => ({
    WebContentsView: class {
        constructor() { return new FakeView(); }
    },
    ipcMain: { on: (channel: string, listener: (...args: unknown[]) => void) => mocks.ipc.set(channel, listener) },
}));

async function harness() {
    const host = await import('../src/find-bar-host');
    host.registerFindBarIpc();
    const owner = contents(1);
    const win = Object.assign(new EventEmitter(), {
        webContents: owner, getContentSize: () => [1000, 700], isDestroyed: vi.fn(() => false),
        contentView: { addChildView: vi.fn(), removeChildView: vi.fn() },
    });
    host.attachFindBar(win as unknown as Electron.BrowserWindow);
    const bar = mocks.bars[0];
    const guest = contents(2);
    const dispose = host.attachFindBarGuest(
        owner as unknown as Electron.WebContents, guest as unknown as Electron.WebContents,
    );
    const ipc = (channel: string, sender = bar.webContents, ...args: unknown[]) =>
        mocks.ipc.get(channel)!({ sender }, ...args);
    const key = (overrides: Partial<Electron.Input> = {}) => {
        const event = { preventDefault: vi.fn() };
        guest.emit('before-input-event', event, {
            type: 'keyDown', key: 'f', control: process.platform !== 'darwin',
            meta: process.platform === 'darwin', alt: false, shift: false, ...overrides,
        });
        return event;
    };
    return { host, owner, win, bar, guest, dispose, ipc, key };
}

beforeEach(() => {
    vi.resetModules();
    mocks.ipc.clear();
    mocks.bars.length = 0;
});

describe('find bar target routing', () => {
    it('opens and reuses the owner bar from the platform guest shortcut, without exposing guest IPC', async () => {
        const h = await harness();
        expect(h.key().preventDefault).toHaveBeenCalledOnce();
        expect(h.win.contentView.addChildView).toHaveBeenCalledExactlyOnceWith(h.bar);
        expect(h.key({ key: 'F' }).preventDefault).toHaveBeenCalledOnce();
        expect(h.win.contentView.addChildView).toHaveBeenCalledOnce();
        expect(h.bar.webContents.focus).toHaveBeenCalledTimes(2);
        h.ipc(OPEN_FIND_BAR_CHANNEL, h.guest);
        h.ipc(FIND_IN_PAGE_CHANNEL, h.guest, 'untrusted');
        expect(h.bar.webContents.focus).toHaveBeenCalledTimes(2);
        expect(h.guest.findInPage).not.toHaveBeenCalled();
        expect(h.owner.listenerCount('before-input-event')).toBe(0);
        h.owner.emit('did-finish-load');
        expect(h.owner.executeJavaScript.mock.calls[0][0]).toContain('e.defaultPrevented');
    });

    it('ignores key-up, plain F, the other platform modifier and modified shortcuts', async () => {
        const h = await harness();
        for (const input of [
            { type: 'keyUp' as const }, { key: 'g' }, { control: false, meta: false },
            { control: process.platform === 'darwin', meta: process.platform !== 'darwin' },
            { alt: true }, { shift: true },
        ]) {
            expect(h.key(input).preventDefault).not.toHaveBeenCalled();
        }
        expect(h.win.contentView.addChildView).not.toHaveBeenCalled();
    });

    it.each(['darwin', 'win32', 'linux'])('routes the native find modifier on %s', async platform => {
        const h = await harness();
        const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
        try {
            Object.defineProperty(process, 'platform', { value: platform });
            const mac = platform === 'darwin';
            expect(h.key({ control: mac, meta: !mac }).preventDefault).not.toHaveBeenCalled();
            expect(h.key({ control: !mac, meta: mac }).preventDefault).toHaveBeenCalledOnce();
            expect(h.win.contentView.addChildView).toHaveBeenCalledOnce();
        } finally {
            Object.defineProperty(process, 'platform', descriptor);
        }
    });

    it('sends typing, next/previous, clearing and results only to the active guest', async () => {
        const h = await harness();
        h.key();
        for (const options of [
            { findNext: true, forward: true },
            { findNext: false, forward: true },
            { findNext: false, forward: false },
        ]) h.ipc(FIND_IN_PAGE_CHANNEL, h.bar.webContents, 'needle', options);
        expect(h.guest.findInPage.mock.calls).toEqual([
            ['needle', { findNext: true, forward: true }],
            ['needle', { findNext: false, forward: true }],
            ['needle', { findNext: false, forward: false }],
        ]);
        const result = { requestId: 3, activeMatchOrdinal: 2, matches: 5 };
        h.owner.emit('found-in-page', {}, result);
        h.guest.emit('found-in-page', {}, { ...result, requestId: 2 });
        expect(h.bar.webContents.send).not.toHaveBeenCalled();
        h.guest.emit('found-in-page', {}, result);
        expect(h.bar.webContents.send).toHaveBeenCalledExactlyOnceWith(FIND_RESULT_CHANNEL, result);
        h.ipc(STOP_FIND_IN_PAGE_CHANNEL);
        expect(h.guest.stopFindInPage).toHaveBeenLastCalledWith('keepSelection');
        h.guest.emit('found-in-page', {}, result);
        expect(h.bar.webContents.send).toHaveBeenCalledOnce();
        expect(h.owner.findInPage).not.toHaveBeenCalled();
        h.ipc(FIND_IN_PAGE_CHANNEL, h.bar.webContents, '');
        expect(h.guest.findInPage).toHaveBeenCalledTimes(3);
    });

    it('closes on bar close or guest Escape, stops the guest and restores its focus', async () => {
        const h = await harness();
        h.key();
        h.ipc(CLOSE_FIND_BAR_CHANNEL);
        expect(h.guest.stopFindInPage).toHaveBeenLastCalledWith('keepSelection');
        expect(h.guest.focus).toHaveBeenCalledOnce();
        expect(h.owner.focus).toHaveBeenCalledOnce();
        expect(h.owner.focus.mock.invocationCallOrder[0]).toBeLessThan(h.guest.focus.mock.invocationCallOrder[0]);
        h.key();
        expect(h.key({ key: 'Escape', control: false, meta: false }).preventDefault).toHaveBeenCalledOnce();
        expect(h.win.contentView.removeChildView).toHaveBeenCalledTimes(2);
        expect(h.guest.focus).toHaveBeenCalledTimes(2);
        h.ipc(FIND_IN_PAGE_CHANNEL, h.bar.webContents, 'late debounce');
        expect(h.guest.findInPage).not.toHaveBeenCalled();
    });

    it.each(['focus', 'shortcut'])('returns to main-page search on owner %s without stealing focus', async mode => {
        const h = await harness();
        h.key();
        h.ipc(FIND_IN_PAGE_CHANNEL, h.bar.webContents, 'guest');
        if (mode === 'focus') h.owner.emit('focus');
        else h.ipc(OPEN_FIND_BAR_CHANNEL, h.owner);
        expect(h.guest.stopFindInPage).toHaveBeenLastCalledWith('keepSelection');
        expect(h.owner.focus).not.toHaveBeenCalled();
        expect(h.guest.focus).not.toHaveBeenCalled();
        h.ipc(OPEN_FIND_BAR_CHANNEL, h.owner);
        h.ipc(FIND_IN_PAGE_CHANNEL, h.bar.webContents, 'main');
        const result = { requestId: 1, activeMatchOrdinal: 1, matches: 4 };
        h.guest.emit('found-in-page', {}, result);
        h.owner.emit('found-in-page', {}, result);
        expect(h.bar.webContents.send).toHaveBeenCalledExactlyOnceWith(FIND_RESULT_CHANNEL, result);
        expect(h.owner.findInPage).toHaveBeenCalledWith('main', {});
        h.ipc(STOP_FIND_IN_PAGE_CHANNEL);
        h.ipc(CLOSE_FIND_BAR_CHANNEL);
        expect(h.owner.stopFindInPage).toHaveBeenLastCalledWith('keepSelection');
        expect(h.owner.focus).toHaveBeenCalledOnce();
    });

    it.each(['navigation', 'hash', 'crash', 'destroyed', 'dispose'])('retires active guest search on %s', async reason => {
        const h = await harness();
        h.key();
        h.ipc(FIND_IN_PAGE_CHANNEL, h.bar.webContents, 'needle');
        h.guest.emit('did-start-navigation', {}, 'http://127.0.0.1:8123/frame', false, false);
        expect(h.win.contentView.removeChildView).not.toHaveBeenCalled();
        if (reason === 'navigation' || reason === 'hash') {
            h.guest.emit('did-start-navigation', {}, 'http://127.0.0.1:8123/new', reason === 'hash', true);
        } else if (reason === 'crash') h.guest.emit('render-process-gone');
        else if (reason === 'destroyed') {
            h.guest.isDestroyed.mockReturnValue(true);
            h.guest.emit('destroyed');
        } else h.dispose();
        expect(h.win.contentView.removeChildView).toHaveBeenCalledOnce();
        h.ipc(FIND_IN_PAGE_CHANNEL, h.bar.webContents, 'late');
        h.ipc(STOP_FIND_IN_PAGE_CHANNEL);
        h.ipc(CLOSE_FIND_BAR_CHANNEL);
        h.guest.emit('found-in-page', {}, { requestId: 1, matches: 2 });
        expect(h.guest.findInPage).toHaveBeenCalledOnce();
        expect(h.owner.findInPage).not.toHaveBeenCalled();
        expect(h.bar.webContents.send).not.toHaveBeenCalled();
        expect(h.owner.focus).not.toHaveBeenCalled();
        h.dispose();
        expect(h.guest.listenerCount('before-input-event')).toBe(0);
        expect(h.guest.listenerCount('found-in-page')).toBe(0);
    });

    it('switches between sibling guests and removes all guest hooks when the window closes', async () => {
        const h = await harness();
        const other = contents(3);
        h.host.attachFindBarGuest(h.owner as unknown as Electron.WebContents, other as unknown as Electron.WebContents);
        h.key();
        other.emit('focus');
        expect(h.guest.stopFindInPage).toHaveBeenLastCalledWith('keepSelection');
        expect(h.win.contentView.removeChildView).toHaveBeenCalledOnce();
        h.key();
        h.win.isDestroyed.mockReturnValue(true);
        h.win.emit('closed');
        expect(h.win.contentView.removeChildView).toHaveBeenCalledOnce();
        for (const guest of [h.guest, other]) {
            expect(guest.listenerCount('before-input-event')).toBe(0);
            expect(guest.listenerCount('found-in-page')).toBe(0);
        }
        expect(h.bar.webContents.close).toHaveBeenCalledOnce();
    });
});
