/* @vitest-environment jsdom */
/**
 * Voice-dictated text is painted in the grey "phantom" style by the overlay
 * while dictation runs; the editor's own glyphs go transparent meanwhile.
 */

import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import React from 'react';
import { RichTextInput, PHANTOM_TEXT_COLOR } from '../../src/react/shared/RichTextInput';

describe('RichTextInput phantomFrom', () => {
    it('paints the dictated tail grey and hides the editor glyphs', () => {
        render(<RichTextInput value="Note: hello there" phantomFrom={6} onChange={() => {}} data-testid="rich" />);
        const phantom = screen.getByTestId('rich-ghost-phantom');
        expect(phantom.textContent).toBe('hello there');
        expect(phantom.style.color).not.toBe('transparent');
        const overlay = screen.getByTestId('rich-ghost');
        expect(overlay.textContent).toBe('Note: hello there');
        // The typed part is drawn in the normal colour (inherited), not transparent.
        expect((overlay.firstChild as HTMLElement).style.color).toBe('');
        const editor = screen.getByTestId('rich');
        expect(editor.style.color).toBe('transparent');
        expect(editor.hasAttribute('data-phantom')).toBe(true);
        expect(PHANTOM_TEXT_COLOR).toMatch(/^#/);
    });

    it('splits a path pill that straddles the dictation start', () => {
        render(<RichTextInput value="see `a/b.ts` ok" phantomFrom={7} pillPaths onChange={() => {}} data-testid="rich" />);
        expect(screen.getAllByTestId('rich-ghost-phantom').map(e => e.textContent).join('')).toBe('b.ts` ok');
        expect(screen.getByTestId('rich-ghost').textContent).toBe('see `a/b.ts` ok');
    });

    it('draws nothing when no dictated text is in the draft yet', () => {
        render(<RichTextInput value="Note:" phantomFrom={6} onChange={() => {}} data-testid="rich" />);
        expect(screen.queryByTestId('rich-ghost')).toBeNull();
        expect(screen.getByTestId('rich').style.color).toBe('');
    });

    it('is ignored for atomic target text and when disabled', () => {
        const { rerender } = render(<RichTextInput value="hello" phantomFrom={0} atomicTargets onChange={() => {}} data-testid="rich" />);
        expect(screen.queryByTestId('rich-ghost-phantom')).toBeNull();
        rerender(<RichTextInput value="hello" phantomFrom={0} disabled onChange={() => {}} data-testid="rich" />);
        expect(screen.queryByTestId('rich-ghost-phantom')).toBeNull();
    });
});
