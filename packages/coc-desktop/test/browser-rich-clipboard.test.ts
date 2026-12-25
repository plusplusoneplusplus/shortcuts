import { describe, expect, it, vi } from 'vitest';
import { withRichClipboard } from '../src/browser-rich-clipboard';

describe('desktop-wide rich clipboard admission', () => {
    const signal = () => new AbortController().signal;
    const payload = ['<b>Synthetic</b>', 'Synthetic'] as const;

    it('refuses a nonempty clipboard without reading or replacing its contents', async () => {
        const clipboard = { isEmpty: async () => false, write: vi.fn(async () => {}) };
        const operation = vi.fn(async () => {});
        await expect(withRichClipboard(clipboard, ...payload, false, signal(), operation)).rejects.toThrow('authorize replaceClipboard');
        expect(operation).not.toHaveBeenCalled();
        expect(clipboard.write).not.toHaveBeenCalled();
    });

    it('writes both formats only after target preparation and explicit replacement consent', async () => {
        const clipboard = { isEmpty: async () => false, write: vi.fn(async () => {}) };
        await withRichClipboard(clipboard, ...payload, true, signal(), async write => {
            expect(clipboard.write).not.toHaveBeenCalled();
            await write();
        });
        expect(clipboard.write).toHaveBeenCalledExactlyOnceWith({ html: payload[0], text: payload[1] });
    });

    it('serializes different views and releases the barrier on failure', async () => {
        const clipboard = { isEmpty: async () => true, write: vi.fn(async () => {}) };
        let release!: () => void;
        let written!: () => void;
        const firstWrite = new Promise<void>(resolve => { written = resolve; });
        const blocked = new Promise<void>(resolve => { release = resolve; });
        const first = withRichClipboard(clipboard, ...payload, false, signal(), async write => { await write(); written(); await blocked; throw new Error('Synthetic failure'); });
        const second = withRichClipboard(clipboard, ...payload, false, signal(), async write => { await write(); });
        await firstWrite;
        await new Promise(resolve => setImmediate(resolve));
        expect(clipboard.write).toHaveBeenCalledTimes(1);
        release();
        await expect(first).rejects.toThrow('Synthetic failure');
        await second;
        expect(clipboard.write).toHaveBeenCalledTimes(2);
    });

    it('checks cancellation and clipboard changes immediately before writing', async () => {
        const controller = new AbortController();
        const clipboard = { isEmpty: vi.fn(async () => true), write: vi.fn(async () => {}) };
        await expect(withRichClipboard(clipboard, ...payload, false, controller.signal, async write => {
            controller.abort(new Error('Synthetic cancellation'));
            await write();
        })).rejects.toThrow('Synthetic cancellation');
        expect(clipboard.write).not.toHaveBeenCalled();
        clipboard.isEmpty.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
        await expect(withRichClipboard(clipboard, ...payload, false, signal(), async write => { await write(); })).rejects.toThrow('Clipboard changed');
        expect(clipboard.write).not.toHaveBeenCalled();
    });
});
