// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { ToolCallView } from '../../../src/server/spa/client/react/features/chat/conversation/tool-calls/ToolCallView';
import { ChatRenderContextProvider } from '../../../src/server/spa/client/react/features/chat/conversation/ChatRenderContext';
import { ToolCallVariantProvider } from '../../../src/server/spa/client/react/features/chat/conversation/tool-calls/ToolCallVariant';
import { SHELL_OUTPUT_PAGE_CHARS } from '../../../src/server/spa/client/react/features/chat/conversation/tool-calls/shellOutputReader';
import { copyToClipboard } from '../../../src/server/spa/client/react/utils/format';

vi.mock('../../../src/server/spa/client/react/utils/format', () => ({ copyToClipboard: vi.fn(async () => {}) }));
let mobile = false;
vi.mock('../../../src/server/spa/client/react/hooks/ui/useBreakpoint', () => ({
    useBreakpoint: () => ({ isMobile: mobile }),
}));

afterEach(() => { cleanup(); vi.useRealTimers(); vi.clearAllMocks(); mobile = false; });

const call = (result?: string) => ({
    id: 'shell-call', name: 'shell', args: { command: "tail -n 12 logs/build.log" },
    status: 'completed', result,
});

async function openReader() {
    const trigger = screen.getByRole('button', { name: 'Show available command output' });
    trigger.focus();
    fireEvent.click(trigger);
    await act(async () => { await vi.runAllTimersAsync(); });
    return trigger;
}

describe('available command output control', () => {
    it.each([false, true])('reads and copies all 4 MiB without laying it out at once (mobile=%s)', async isMobile => {
        mobile = isMobile;
        vi.useFakeTimers();
        const text = 'a'.repeat(4 * 1024 * 1024 - 4) + 'END\n';
        const { container } = render(<ToolCallVariantProvider value={isMobile ? 'whisper-row' : 'card'}>
            <ToolCallView toolCall={call(text)} />
        </ToolCallVariantProvider>);
        const trigger = await openReader();
        const area = screen.getByRole('textbox') as HTMLTextAreaElement;
        expect(area.value.length).toBe(SHELL_OUTPUT_PAGE_CHARS);
        expect(area.readOnly).toBe(true);
        expect(area.wrap).toBe('off');
        expect(screen.getByText(/not the full source file/)).toBeTruthy();
        expect(container.textContent!.length).toBeLessThan(10000);
        fireEvent.click(screen.getByRole('button', { name: 'Last' }));
        expect((screen.getByRole('textbox') as HTMLTextAreaElement).value.endsWith('END\n')).toBe(true);
        fireEvent.click(screen.getByRole('button', { name: 'Copy available output' }));
        await act(async () => {});
        expect(copyToClipboard).toHaveBeenCalledExactlyOnceWith(text);
        fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
        expect(screen.queryByRole('dialog')).toBeNull();
        expect(document.activeElement).toBe(trigger);
    });

    it('opens from the pictured preview and survives its dismissal', async () => {
        vi.useFakeTimers();
        const { container } = render(<ToolCallView toolCall={call('captured text')} />);
        fireEvent.mouseEnter(container.querySelector('.tool-call-header')!);
        await act(async () => { await vi.advanceTimersByTimeAsync(300); });
        const popover = screen.getByTestId('tool-result-popover');
        fireEvent.click(popover.querySelector('button')!);
        await act(async () => { await vi.runAllTimersAsync(); });
        expect(screen.queryByTestId('tool-result-popover')).toBeNull();
        expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('captured text');
        fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
        expect(document.activeElement).toBe(container.querySelector('.tool-call-header'));
    });

    it.each([undefined, ''])('distinguishes unavailable and empty output (%s)', async text => {
        vi.useFakeTimers();
        render(<ToolCallView toolCall={call(text)} />);
        await openReader();
        expect(screen.getByText(text === undefined ? /output is unavailable/ : /output is empty/)).toBeTruthy();
        expect(screen.queryByRole('textbox')).toBeNull();
        expect((screen.getByRole('button', { name: 'Copy available output' }) as HTMLButtonElement).disabled).toBe(text === undefined);
    });

    it('reports upstream truncation and oversized output without claiming completeness', async () => {
        vi.useFakeTimers();
        const text = '[output truncated]\n' + 'x'.repeat(8 * 1024 * 1024);
        render(<ToolCallView toolCall={call(text)} />);
        await openReader();
        expect(screen.getByText(/Viewer limit exceeded/)).toBeTruthy();
        expect(screen.getByText(/contains a truncation notice/)).toBeTruthy();
        fireEvent.click(screen.getByRole('button', { name: 'Copy shown output' }));
        await act(async () => {});
        expect(vi.mocked(copyToClipboard).mock.calls[0][0]).toBe(text.slice(0, 8 * 1024 * 1024));
    });

    it('exposes retained-size gaps and captured failure text without reading source paths', async () => {
        vi.useFakeTimers();
        const { rerender } = render(<ToolCallView toolCall={{ ...call('short output'), availableResponseBytes: 1000 }} />);
        await openReader();
        expect(screen.getByRole('alert').textContent).toContain('retained response size exceeds');
        fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
        const error = '<script>alert("untrusted")</script>\n[output truncated; full output at logs/result.txt]';
        rerender(<ToolCallView toolCall={{ ...call(), status: 'failed', error }} />);
        await openReader();
        expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe(error);
        expect(screen.getByRole('dialog').querySelector('script')).toBeNull();
        expect(screen.getByRole('dialog').querySelector('a')).toBeNull();
    });

    it('keeps the opened output snapshot paired with its exact command during live updates', async () => {
        vi.useFakeTimers();
        const { rerender } = render(<ToolCallView toolCall={call('snapshot')} />);
        await openReader();
        rerender(<ToolCallView toolCall={{ ...call('new output'), args: { command: 'different-command' } }} />);
        const dialog = screen.getByRole('dialog');
        expect(dialog.textContent).toContain('tail -n 12 logs/build.log');
        expect(dialog.textContent).not.toContain('different-command');
        expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('snapshot');
    });

    it('bounds a 4 MiB captured shell failure preview and restores the detail trigger', async () => {
        vi.useFakeTimers();
        const error = 'failure\n' + 'x'.repeat(4 * 1024 * 1024 - 8);
        const { container } = render(<ToolCallView toolCall={{ ...call(), status: 'failed', error }} />);
        const header = container.querySelector('.tool-call-header')!;
        fireEvent.keyDown(header, { key: 'Enter' });
        expect(container.textContent!.length).toBeLessThan(10000);
        const trigger = within(container.querySelector('.tool-call-body') as HTMLElement)
            .getByRole('button', { name: 'Show available command output' });
        trigger.focus();
        fireEvent.click(trigger);
        await act(async () => { await vi.runAllTimersAsync(); });
        expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe(error.slice(0, SHELL_OUTPUT_PAGE_CHARS));
        fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
        expect(document.activeElement).toBe(trigger);
    });

    it('closes on exact server/workspace changes, even when bare call and chat ids collide', async () => {
        vi.useFakeTimers();
        const view = (owner: string, wsId: string) => <ChatRenderContextProvider value={{ conversationOwnerKey: owner, wsId, chatId: 'same-chat' }}>
            <ToolCallView toolCall={call('owner output')} />
        </ChatRenderContextProvider>;
        const { rerender } = render(view('server-a', 'workspace-a'));
        await openReader();
        rerender(view('server-b', 'workspace-a'));
        expect(screen.queryByRole('dialog')).toBeNull();
        rerender(view('server-a', 'workspace-b'));
        expect(screen.queryByRole('dialog')).toBeNull();
        rerender(view('server-a', 'workspace-a'));
        expect(screen.queryByRole('dialog')).toBeNull();
    });

    it('keeps clipboard failures explicit and restores keyboard focus', async () => {
        vi.useFakeTimers();
        vi.mocked(copyToClipboard).mockRejectedValueOnce(new Error('clipboard unavailable'));
        const log = vi.spyOn(console, 'error').mockImplementation(() => {});
        render(<ToolCallView toolCall={call('text')} />);
        await openReader();
        fireEvent.click(screen.getByRole('button', { name: 'Copy available output' }));
        await act(async () => {});
        expect(screen.getByRole('alert').textContent).toContain('Could not copy');
        const close = screen.getByRole('button', { name: 'Close' });
        close.focus();
        fireEvent.keyDown(close, { key: 'Tab', shiftKey: true });
        expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Copy available output' }));
        log.mockRestore();
    });
});
