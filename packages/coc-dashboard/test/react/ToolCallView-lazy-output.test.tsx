// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ToolCallView } from '../../src/react/features/chat/conversation/tool-calls/ToolCallView';
import { ChatRenderContextProvider } from '../../src/react/features/chat/conversation/ChatRenderContext';
import { ToolOutputLoaderProvider, createToolOutputLoader } from '../../src/react/features/chat/conversation/ToolOutputLoader';
import { TOOL_OUTPUT_LIMIT_BYTES } from '../../src/react/api/toolOutputLimit';
import { copyToClipboard } from '../../src/react/utils/format';

vi.mock('../../src/react/utils/format', () => ({ copyToClipboard: vi.fn(async () => {}) }));

afterEach(() => { cleanup(); vi.useRealTimers(); vi.clearAllMocks(); });

const FULL = 'build log line\n'.repeat(70_000);
const CUT = FULL.slice(0, TOOL_OUTPUT_LIMIT_BYTES);
const call = (result: string, extra: Record<string, unknown> = {}) => ({ id: 'c1', name: 'shell', args: { command: 'cat build.log' }, status: 'completed', result, ...extra });

function setup(readTurn: (turnIndex: number) => Promise<any>, toolCall = call(CUT)) {
    const loader = createToolOutputLoader(readTurn);
    return render(
        <ChatRenderContextProvider value={{ chatId: 'chat', turnIndex: 4 }}>
            <ToolOutputLoaderProvider value={loader}>
                <ToolCallView toolCall={toolCall} />
            </ToolOutputLoaderProvider>
        </ChatRenderContextProvider>,
    );
}

describe('tool output read when a call opens', () => {
    it('reads nothing while the call is closed and shows the size as a lower bound', () => {
        const read = vi.fn();
        setup(read);
        expect(read).not.toHaveBeenCalled();
        expect(screen.getByTestId('tool-call-response-size').textContent).toMatch(/^at least [\d.]+ \w+$/);
    });

    it('reads the turn once on open, shows a loading state, then the whole size', async () => {
        let finish!: (turn: unknown) => void;
        const read = vi.fn(() => new Promise(resolve => { finish = resolve; }));
        const { container } = setup(read);
        fireEvent.click(container.querySelector('.tool-call-header')!);
        expect(screen.getByRole('status').textContent).toMatch(/Loading the full output/);
        expect(read).toHaveBeenCalledExactlyOnceWith(4);
        await act(async () => { finish({ toolCalls: [{ id: 'c1', result: FULL }] }); });
        expect(screen.queryByText(/Loading the full output/)).toBeNull();
        expect(screen.getByTestId('tool-call-response-size').textContent).not.toMatch(/at least/);
        fireEvent.click(container.querySelector('.tool-call-header')!);
        fireEvent.click(container.querySelector('.tool-call-header')!);
        expect(read).toHaveBeenCalledTimes(1);
    });

    it('shows an error with Try again, and the retry reads again', async () => {
        const read = vi.fn().mockRejectedValueOnce(new Error('down')).mockResolvedValueOnce({ toolCalls: [{ id: 'c1', result: FULL }] });
        const { container } = setup(read);
        fireEvent.click(container.querySelector('.tool-call-header')!);
        await act(async () => {});
        expect(screen.getByRole('alert').textContent).toMatch(/Could not load the full output/);
        fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
        await act(async () => {});
        expect(read).toHaveBeenCalledTimes(2);
        expect(screen.queryByRole('alert')).toBeNull();
    });

    it('copies the full text from the output window', async () => {
        const read = vi.fn(async () => ({ toolCalls: [{ id: 'c1', result: FULL }] }));
        vi.useFakeTimers();
        setup(read);
        fireEvent.click(screen.getByRole('button', { name: 'Show available command output' }));
        await act(async () => { await vi.runAllTimersAsync(); });
        await act(async () => { await vi.runAllTimersAsync(); });
        fireEvent.click(screen.getByRole('button', { name: 'Copy available output' }));
        await act(async () => {});
        expect(read).toHaveBeenCalledTimes(1);
        expect(copyToClipboard).toHaveBeenCalledExactlyOnceWith(FULL);
    });

    it('does not read a short result, or a kept tool', () => {
        const read = vi.fn();
        const { container } = setup(read, call('short'));
        fireEvent.click(container.querySelector('.tool-call-header')!);
        expect(read).not.toHaveBeenCalled();
        cleanup();
        const kept = setup(read, call(CUT, { name: undefined, toolName: 'mcp__coc_llm_tools__task_complete' }));
        fireEvent.click(kept.container.querySelector('.tool-call-header')!);
        expect(read).not.toHaveBeenCalled();
    });
    it('shows no broken image or base64 for a cut image result, then the picture once whole', async () => {
        const png = 'A'.repeat(40_000);
        const whole = JSON.stringify({ textResultForLlm: 'shot', binaryResultsForLlm: [{ type: 'image', mimeType: 'image/png', data: png, description: 'screen' }] });
        const cut = whole.slice(0, TOOL_OUTPUT_LIMIT_BYTES);
        const { container } = setup(async () => ({ toolCalls: [{ id: 'c1', result: whole }] }), call(cut, { name: 'screenshot' }));
        expect(container.textContent).not.toContain('AAAA');
        expect(container.querySelector('img')).toBeNull();
        fireEvent.click(container.querySelector('.tool-call-header')!);
        expect(screen.getByRole('status').textContent).toMatch(/Loading the full output/);
        expect(container.textContent).not.toContain('AAAA');
        expect(container.querySelector('img')).toBeNull();
        await act(async () => {});
        expect(screen.getByTestId('tool-result-thumbnail').getAttribute('src')).toBe(`data:image/png;base64,${png}`);
    });

    it('shows nothing, and no error, for a cut JSON result until it is whole', async () => {
        const whole = JSON.stringify({ items: Array.from({ length: 3000 }, (_, n) => ({ n, label: 'row ' + n })) });
        const cut = whole.slice(0, TOOL_OUTPUT_LIMIT_BYTES);
        const { container } = setup(async () => ({ toolCalls: [{ id: 'c1', result: whole }] }), call(cut, { name: 'inventory' }));
        expect(container.textContent).not.toContain('"items"');
        fireEvent.click(container.querySelector('.tool-call-header')!);
        expect(container.textContent).not.toContain('"items"');
        await act(async () => {});
        expect(screen.queryByRole('alert')).toBeNull();
        expect(container.textContent).toContain('"items"');
    });
});
