/**
 * Verifies:
 * - Copy button copies data-raw content to clipboard
 * - Collapse button toggles data-collapsed attribute
 * - Collapsed-indicator click expands the block
 * - Table copy button copies data-table-markdown content
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { useCodeBlockActions } from '../../src/react/hooks/ui/useCodeBlockActions';

describe('useCodeBlockActions', () => {
    let container: HTMLDivElement;

    const createRef = (el: HTMLElement) => ({ current: el });

    beforeEach(() => {
        container = document.createElement('div');
        document.body.appendChild(container);
    });

    afterEach(() => {
        document.body.removeChild(container);
        vi.restoreAllMocks();
    });

    // ── Collapse / Expand ────────────────────────────────────────────

    it('toggles data-collapsed from true to false on collapse button click', () => {
        const block = document.createElement('div');
        block.className = 'code-block-container';
        block.setAttribute('data-collapsed', 'true');
        block.setAttribute('data-collapsible', 'true');

        const btn = document.createElement('button');
        btn.className = 'code-block-collapse';
        btn.textContent = '\u25B6';
        btn.title = 'Expand code block';
        block.appendChild(btn);
        container.appendChild(block);

        renderHook(() => useCodeBlockActions(createRef(container)));

        btn.click();

        expect(block.getAttribute('data-collapsed')).toBe('false');
        expect(btn.textContent).toBe('\u25BC');
        expect(btn.title).toBe('Collapse code block');
    });

    it('toggles data-collapsed from false to true on collapse button click', () => {
        const block = document.createElement('div');
        block.className = 'code-block-container';
        block.setAttribute('data-collapsed', 'false');
        block.setAttribute('data-collapsible', 'true');

        const btn = document.createElement('button');
        btn.className = 'code-block-collapse';
        btn.textContent = '\u25BC';
        btn.title = 'Collapse code block';
        block.appendChild(btn);
        container.appendChild(block);

        renderHook(() => useCodeBlockActions(createRef(container)));

        btn.click();

        expect(block.getAttribute('data-collapsed')).toBe('true');
        expect(btn.textContent).toBe('\u25B6');
        expect(btn.title).toBe('Expand code block');
    });

    it('expands block when collapsed-indicator is clicked', () => {
        const block = document.createElement('div');
        block.className = 'code-block-container';
        block.setAttribute('data-collapsed', 'true');

        const collapseBtn = document.createElement('button');
        collapseBtn.className = 'code-block-collapse';
        collapseBtn.textContent = '\u25B6';
        collapseBtn.title = 'Expand code block';
        block.appendChild(collapseBtn);

        const indicator = document.createElement('div');
        indicator.className = 'code-block-collapsed-indicator';
        indicator.textContent = 'Show 10 more lines';
        block.appendChild(indicator);
        container.appendChild(block);

        renderHook(() => useCodeBlockActions(createRef(container)));

        indicator.click();

        expect(block.getAttribute('data-collapsed')).toBe('false');
        expect(collapseBtn.textContent).toBe('\u25BC');
        expect(collapseBtn.title).toBe('Collapse code block');
    });

    // ── Copy ─────────────────────────────────────────────────────────

    it('copies code block content to clipboard on copy button click', async () => {
        const writeTextSpy = vi.fn().mockResolvedValue(undefined);
        Object.defineProperty(navigator, 'clipboard', {
            value: { writeText: writeTextSpy },
            writable: true,
            configurable: true,
        });

        const block = document.createElement('div');
        block.className = 'code-block-container';
        block.setAttribute('data-raw', 'const x = 1;\nconst y = 2;');

        const btn = document.createElement('button');
        btn.className = 'code-block-copy';
        btn.textContent = '\uD83D\uDCCB';
        block.appendChild(btn);
        container.appendChild(block);

        renderHook(() => useCodeBlockActions(createRef(container)));

        btn.click();

        expect(writeTextSpy).toHaveBeenCalledWith('const x = 1;\nconst y = 2;');
    });

    it('preserves literal HTML entities in the DOM data-raw value', async () => {
        const writeTextSpy = vi.fn().mockResolvedValue(undefined);
        Object.defineProperty(navigator, 'clipboard', {
            value: { writeText: writeTextSpy },
            writable: true,
            configurable: true,
        });

        const block = document.createElement('div');
        block.className = 'code-block-container';
        block.setAttribute('data-raw', '&lt;div&gt;&amp;&quot;test&quot;&lt;/div&gt;');

        const btn = document.createElement('button');
        btn.className = 'code-block-copy';
        block.appendChild(btn);
        container.appendChild(block);

        renderHook(() => useCodeBlockActions(createRef(container)));

        btn.click();

        expect(writeTextSpy).toHaveBeenCalledWith('&lt;div&gt;&amp;&quot;test&quot;&lt;/div&gt;');
    });

    it('handles a failed copy without the clipboard API', async () => {
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
        container.innerHTML = '<div class="code-block-container" data-raw="code"><button class="code-block-copy">Copy</button></div>';
        const button = container.querySelector('button')!;
        renderHook(() => useCodeBlockActions(createRef(container)));
        expect(() => button.click()).not.toThrow();
        await waitFor(() => expect(button.getAttribute('data-copy-state')).toBe('failed'));
    });

    // ── Table copy ───────────────────────────────────────────────────

    it('copies table markdown on table copy button click', async () => {
        const writeTextSpy = vi.fn().mockResolvedValue(undefined);
        Object.defineProperty(navigator, 'clipboard', {
            value: { writeText: writeTextSpy },
            writable: true,
            configurable: true,
        });

        const btn = document.createElement('button');
        btn.className = 'md-table-copy-btn';
        btn.setAttribute('data-table-markdown', '| A | B |&#10;| --- | --- |&#10;| 1 | 2 |');
        btn.textContent = '\u29C9 Copy';
        container.appendChild(btn);

        renderHook(() => useCodeBlockActions(createRef(container)));

        btn.click();

        expect(writeTextSpy).toHaveBeenCalledWith('| A | B |\n| --- | --- |\n| 1 | 2 |');
    });

    it('does not throw when table copy has no clipboard API', () => {
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
        container.innerHTML = '<button class="md-table-copy-btn" data-table-markdown="text">Copy</button>';
        renderHook(() => useCodeBlockActions(createRef(container)));
        expect(() => container.querySelector('button')!.click()).not.toThrow();
    });

    // ── No-op on unrelated clicks ────────────────────────────────────

    it('does not throw on clicks outside code blocks', () => {
        const p = document.createElement('p');
        p.textContent = 'Hello';
        container.appendChild(p);

        renderHook(() => useCodeBlockActions(createRef(container)));

        expect(() => p.click()).not.toThrow();
    });

    // ── Null container ref ───────────────────────────────────────────

    it('handles null container ref gracefully', () => {
        const ref = { current: null };
        expect(() => {
            renderHook(() => useCodeBlockActions(ref));
        }).not.toThrow();
    });

    it('keeps the checked container for events and cleanup after its ref is cleared', async () => {
        const writeText = vi.fn().mockResolvedValue(undefined);
        Object.defineProperty(navigator, 'clipboard', {
            value: { writeText }, writable: true, configurable: true,
        });
        container.innerHTML = '<div class="code-block-container" data-raw="complete source"><button class="code-block-copy">Copy all</button></div>';
        const button = container.querySelector('button')!;
        const ref: { current: HTMLElement | null } = createRef(container);
        const { unmount } = renderHook(() => useCodeBlockActions(ref));

        ref.current = null;
        button.click();
        await waitFor(() => expect(button.textContent).toBe('Copied!'));
        expect(writeText).toHaveBeenCalledExactlyOnceWith('complete source');

        unmount();
        button.click();
        expect(writeText).toHaveBeenCalledTimes(1);
    });

    it('marks copy feedback so a hover-revealed Copy stays visible until it resets', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        try {
            const writeText = vi.fn()
                .mockResolvedValueOnce(undefined)
                .mockRejectedValueOnce(new Error('denied'));
            Object.defineProperty(navigator, 'clipboard', {
                value: { writeText }, writable: true, configurable: true,
            });
            container.innerHTML = '<div class="code-block-container code-block-compact" data-raw="a  b"><button class="code-block-copy">Copy</button></div>';
            const button = container.querySelector('button')!;
            renderHook(() => useCodeBlockActions(createRef(container)));
            expect(button.textContent).toBe('Copy');
            expect(button.hasAttribute('data-copy-state')).toBe(false);

            button.click();
            await waitFor(() => expect(button.getAttribute('data-copy-state')).toBe('copied'));
            expect(button.textContent).toBe('Copied!');
            expect(writeText).toHaveBeenLastCalledWith('a  b');

            button.click();
            await waitFor(() => expect(button.getAttribute('data-copy-state')).toBe('failed'));
            expect(button.textContent).toBe('Copy failed');

            await vi.advanceTimersByTimeAsync(3000);
            expect(button.hasAttribute('data-copy-state')).toBe(false);
            expect(button.textContent).toBe('Copy');
        } finally {
            vi.useRealTimers();
        }
    });

    // ── Cleanup ──────────────────────────────────────────────────────

    it('removes event listener on unmount', () => {
        const removeEventListenerSpy = vi.spyOn(container, 'removeEventListener');

        const { unmount } = renderHook(() => useCodeBlockActions(createRef(container)));

        unmount();

        expect(removeEventListenerSpy).toHaveBeenCalledWith('click', expect.any(Function));
    });
});
