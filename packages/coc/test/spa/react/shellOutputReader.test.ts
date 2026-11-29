import { afterEach, describe, expect, it, vi } from 'vitest';
import { prepareShellOutput, SHELL_OUTPUT_MAX_BYTES, SHELL_OUTPUT_PAGE_CHARS } from '../../../src/server/spa/client/react/features/chat/conversation/tool-calls/shellOutputReader';

afterEach(() => vi.useRealTimers());

async function prepare(text: string) {
    vi.useFakeTimers();
    const result = prepareShellOutput(text, new AbortController().signal);
    await vi.runAllTimersAsync();
    return result;
}

describe('bounded shell output reader', () => {
    it.each([
        'x'.repeat(4 * 1024 * 1024 - 1) + '\n',
        '\u{1f600}'.repeat(1024 * 1024),
        ('line\n').repeat(Math.floor(4 * 1024 * 1024 / 5)) + 'tail',
    ])('retains at least 4 MiB of long-line, Unicode and multiline output %#', async text => {
        const pages = await prepare(text);
        expect(pages.oversized).toBe(false);
        expect(pages.bytes).toBe(new TextEncoder().encode(text).length);
        const chunks = pages.offsets.slice(1).map((end, index) => text.slice(pages.offsets[index], end));
        expect(chunks.join('')).toBe(text);
        expect(chunks.every(chunk => chunk.length <= SHELL_OUTPUT_PAGE_CHARS)).toBe(true);
    });

    it('accepts the exact byte limit and explicitly bounds one byte over it', async () => {
        const text = 'x'.repeat(SHELL_OUTPUT_MAX_BYTES);
        expect((await prepare(text)).oversized).toBe(false);
        const overflow = await prepare(text + 'y');
        expect(overflow).toMatchObject({ bytes: SHELL_OUTPUT_MAX_BYTES, oversized: true });
        expect(overflow.offsets.at(-1)).toBe(text.length);
    });

    it('does not split surrogate pairs at page boundaries or UTF-8 at the limit', async () => {
        const text = 'x'.repeat(SHELL_OUTPUT_PAGE_CHARS - 1) + '\u{1f600}end';
        const pages = await prepare(text);
        expect(pages.offsets[1]).toBe(SHELL_OUTPUT_PAGE_CHARS - 1);
        expect(text.slice(pages.offsets[1])).toBe('\u{1f600}end');
        const overflow = await prepare('x'.repeat(SHELL_OUTPUT_MAX_BYTES - 1) + '\u{1f600}');
        expect(overflow.bytes).toBe(SHELL_OUTPUT_MAX_BYTES - 1);
        expect(overflow.offsets.at(-1)).toBe(SHELL_OUTPUT_MAX_BYTES - 1);
        expect(overflow.oversized).toBe(true);
    });

    it('detects provider truncation notices across chunk boundaries', async () => {
        const text = 'x'.repeat(SHELL_OUTPUT_PAGE_CHARS - 5) + '[output truncated]';
        expect((await prepare(text)).truncationNotice).toBe(true);
        expect((await prepare('ordinary output')).truncationNotice).toBe(false);
    });

    it('yields before scanning and cancels instead of publishing stale output', async () => {
        vi.useFakeTimers();
        const controller = new AbortController();
        const pending = prepareShellOutput('x'.repeat(4 * 1024 * 1024), controller.signal);
        const rejection = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
        expect(vi.getTimerCount()).toBe(1);
        controller.abort();
        await vi.runAllTimersAsync();
        await rejection;
    });
});
