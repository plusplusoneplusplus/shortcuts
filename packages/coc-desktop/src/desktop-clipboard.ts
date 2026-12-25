import { clipboard, ClipboardItem } from 'electron';
import type { RichClipboard } from './browser-rich-clipboard';

/** Copy text for a menu or button click. A failure is logged: nothing waits for the copy. */
export function copyText(text: string): void {
    clipboard.writeText(text).catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        process.stderr.write(`[coc-desktop] copy to clipboard failed: ${message}\n`);
    });
}

/** Copy a `data:image/png;base64,` URL as an image. */
export async function copyPng(pngDataUrl: string): Promise<void> {
    const png = Buffer.from(pngDataUrl.replace(/^data:image\/png;base64,/, ''), 'base64');
    await clipboard.write([new ClipboardItem({ 'image/png': new Blob([png], { type: 'image/png' }) })]);
}

/** The OS clipboard for rich browser paste. */
export const osRichClipboard: RichClipboard = {
    isEmpty: async () => (await clipboard.read()).every(item => item.types.length === 0),
    write: ({ html, text }) => clipboard.write([new ClipboardItem({ 'text/html': html, 'text/plain': text })]),
};
