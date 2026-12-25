/**
 * Tests for CopySectionBtn — per-section copy button in assistant bubbles.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import React from 'react';
import { CopySectionBtn } from '../../src/react/ui/CopySectionBtn';

// Mock copyText
vi.mock('../../src/react/utils/format', () => ({
    copyText: vi.fn().mockResolvedValue(true),
    copyToClipboard: vi.fn().mockResolvedValue(undefined),
}));

import { copyText } from '../../src/react/utils/format';

describe('CopySectionBtn', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('calls copyText with the section markdown on click', async () => {
        const md = '## My Section\n\nSome content here.';
        render(<CopySectionBtn sectionMarkdown={md} />);
        const btn = screen.getByTestId('section-copy-btn');

        await act(async () => {
            fireEvent.click(btn);
        });

        expect(copyText).toHaveBeenCalledWith(md);
    });

    it('reverts to copy icon after timeout', async () => {
        vi.useFakeTimers();
        render(<CopySectionBtn sectionMarkdown="## Test\nBody" />);
        const btn = screen.getByTestId('section-copy-btn');

        await act(async () => {
            fireEvent.click(btn);
        });

        expect(btn.textContent).toBe('✓');

        act(() => {
            vi.advanceTimersByTime(1500);
        });

        expect(btn.textContent).toBe('📋');
        vi.useRealTimers();
    });

    it('stops event propagation on click', async () => {
        const parentHandler = vi.fn();
        render(
            <div onClick={parentHandler}>
                <CopySectionBtn sectionMarkdown="## X" />
            </div>
        );
        const btn = screen.getByTestId('section-copy-btn');

        await act(async () => {
            fireEvent.click(btn);
        });

        expect(parentHandler).not.toHaveBeenCalled();
    });
});
