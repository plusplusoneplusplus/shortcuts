/**
 * Tests for DiffViewToggle — single toggle buttons for diff view mode and engine.
 */

import { enableDiffEngineToggleForEachTest } from '../../helpers/diffEngineToggle';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import React from 'react';
import { DiffViewToggle, DiffEngineToggle, MarkdownDiffModeToggle, isMarkdownDiffPath } from '../../../src/react/features/git/diff/DiffViewToggle';

// Engine switching and saved Classic choices need the opt-in switch.
enableDiffEngineToggleForEachTest();

describe('DiffViewToggle', () => {
    it('is one icon-only button showing the current layout', () => {
        render(<DiffViewToggle mode="unified" onChange={() => {}} />);
        const btn = screen.getByTestId('diff-view-toggle');
        expect(btn.tagName).toBe('BUTTON');
        expect(btn.textContent).toBe('');
        expect(btn.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
        expect(btn.getAttribute('data-value')).toBe('unified');
        expect(screen.getAllByRole('button')).toHaveLength(1);
    });

    it('clicking switches to the other mode, both ways', () => {
        const onChange = vi.fn();
        const { rerender } = render(<DiffViewToggle mode="unified" onChange={onChange} />);
        fireEvent.click(screen.getByTestId('diff-view-toggle'));
        expect(onChange).toHaveBeenLastCalledWith('split');
        rerender(<DiffViewToggle mode="split" onChange={onChange} />);
        expect(screen.getByTestId('diff-view-toggle').getAttribute('data-value')).toBe('split');
        fireEvent.click(screen.getByTestId('diff-view-toggle'));
        expect(onChange).toHaveBeenLastCalledWith('unified');
    });

    it('names the current layout and the switch target in its tooltip and accessible name', () => {
        const { rerender } = render(<DiffViewToggle mode="unified" onChange={() => {}} />);
        expect(screen.getByRole('button', { name: 'Unified view — switch to side-by-side view' }).getAttribute('title'))
            .toBe('Unified view — switch to side-by-side view');
        rerender(<DiffViewToggle mode="split" onChange={() => {}} />);
        expect(screen.getByRole('button', { name: 'Side-by-side view — switch to unified view' })).toBeTruthy();
    });

    it('draws a split-pane icon with the accent state for side-by-side only', () => {
        const { rerender } = render(<DiffViewToggle mode="split" onChange={() => {}} />);
        const split = screen.getByTestId('diff-view-toggle');
        expect(split.querySelector('svg path')?.getAttribute('d')).toBe('M8 2.5v11');
        expect(split.className).toContain('bg-[#0078d4]/15');
        rerender(<DiffViewToggle mode="unified" onChange={() => {}} />);
        const unified = screen.getByTestId('diff-view-toggle');
        expect(unified.querySelector('svg path')?.getAttribute('d')).toBe('M4.5 5.5h7M4.5 8h7M4.5 10.5h7');
        expect(unified.className).not.toContain('bg-[#0078d4]/15');
    });
});

describe('DiffEngineToggle', () => {
    it('shows only the current engine and switches to the other on click', () => {
        const onChange = vi.fn();
        const { rerender } = render(<DiffEngineToggle engine="monaco" onChange={onChange} />);
        const btn = screen.getByTestId('diff-engine-toggle');
        expect(btn.textContent).toBe('✎Editor');
        expect(screen.queryByText('Classic')).toBeNull();
        fireEvent.click(btn);
        expect(onChange).toHaveBeenLastCalledWith('legacy');
        rerender(<DiffEngineToggle engine="legacy" onChange={onChange} />);
        expect(screen.getByTestId('diff-engine-toggle').textContent).toBe('≡Classic');
        expect(screen.getByTestId('diff-engine-toggle').getAttribute('title')).toBe('Classic diff viewer — switch to Editor');
        fireEvent.click(screen.getByTestId('diff-engine-toggle'));
        expect(onChange).toHaveBeenLastCalledWith('monaco');
    });
});

describe('MarkdownDiffModeToggle', () => {
    it('shows the current mode and flips to the other', () => {
        const onChange = vi.fn();
        const { rerender } = render(<MarkdownDiffModeToggle mode="source" onChange={onChange} />);
        const btn = screen.getByTestId('markdown-diff-mode-toggle');
        expect(btn.getAttribute('data-value')).toBe('source');
        expect(screen.getByTestId('markdown-diff-mode-toggle-label').textContent).toBe('Source');
        fireEvent.click(btn);
        expect(onChange).toHaveBeenLastCalledWith('rendered');
        rerender(<MarkdownDiffModeToggle mode="rendered" onChange={onChange} />);
        fireEvent.click(screen.getByTestId('markdown-diff-mode-toggle'));
        expect(onChange).toHaveBeenLastCalledWith('source');
    });

    it('matches markdown paths case-insensitively', () => {
        expect(isMarkdownDiffPath('a/README.md')).toBe(true);
        expect(isMarkdownDiffPath('a/x.MD')).toBe(true);
        expect(isMarkdownDiffPath('a/x.Markdown')).toBe(true);
        expect(isMarkdownDiffPath('a/x.ts')).toBe(false);
        expect(isMarkdownDiffPath('a/md')).toBe(false);
        expect(isMarkdownDiffPath('a/x.mdx')).toBe(false);
    });
});
