import { beforeEach, describe, expect, it, vi } from 'vitest';

const clipboard = vi.hoisted(() => ({
    writeText: vi.fn(async (_text: string) => {}), write: vi.fn(async (_items: any[]) => {}), read: vi.fn(async (): Promise<{ types: string[] }[]> => []),
}));
vi.mock('electron', () => ({ clipboard, ClipboardItem: class { constructor(readonly items: Record<string, unknown>) {} } }));

import { copyPng, copyText, osRichClipboard } from '../src/desktop-clipboard';

describe('desktop clipboard', () => {
    beforeEach(() => vi.clearAllMocks());

    it('logs a failed text copy instead of leaving the rejection unhandled', async () => {
        const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
        clipboard.writeText.mockRejectedValueOnce(new Error('Synthetic failure'));
        copyText('https://fixture.test/');
        await vi.waitFor(() => expect(stderr).toHaveBeenCalledWith(expect.stringContaining('Synthetic failure')));
        expect(clipboard.writeText).toHaveBeenCalledExactlyOnceWith('https://fixture.test/');
        stderr.mockRestore();
    });

    it('copies the bytes of a PNG data URL as an image', async () => {
        await copyPng(`data:image/png;base64,${Buffer.from('png-bytes').toString('base64')}`);
        const blob = clipboard.write.mock.calls[0][0][0].items['image/png'] as Blob;
        expect(blob.type).toBe('image/png');
        expect(await blob.text()).toBe('png-bytes');
    });

    it('is empty only when no item carries a type', async () => {
        expect(await osRichClipboard.isEmpty()).toBe(true);
        clipboard.read.mockResolvedValueOnce([{ types: [] }]);
        expect(await osRichClipboard.isEmpty()).toBe(true);
        clipboard.read.mockResolvedValueOnce([{ types: ['image/png'] }]);
        expect(await osRichClipboard.isEmpty()).toBe(false);
    });

    it('writes HTML and text as one item', async () => {
        await osRichClipboard.write({ html: '<b>a</b>', text: 'a' });
        expect(clipboard.write.mock.calls[0][0]).toEqual([{ items: { 'text/html': '<b>a</b>', 'text/plain': 'a' } }]);
    });
});
