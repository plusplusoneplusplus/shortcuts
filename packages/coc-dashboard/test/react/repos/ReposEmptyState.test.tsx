/**
 * Tests for ReposEmptyState — empty state visual for the repository sidebar.
 */

import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import React from 'react';
import { ReposEmptyState } from '../../../src/react/repos/ReposEmptyState';

describe('ReposEmptyState', () => {
    it('full variant CTA button calls onAddRepo on click', () => {
        const onAddRepo = vi.fn();
        render(<ReposEmptyState onAddRepo={onAddRepo} />);
        fireEvent.click(screen.getByText('+ Add Repository'));
        expect(onAddRepo).toHaveBeenCalledOnce();
    });

    it('full variant clone CTA calls onCloneRepo on click', () => {
        const onCloneRepo = vi.fn();
        render(<ReposEmptyState onAddRepo={() => {}} onCloneRepo={onCloneRepo} />);
        fireEvent.click(screen.getByText('Clone Repository'));
        expect(onCloneRepo).toHaveBeenCalledOnce();
    });

    it('compact variant icon button calls onAddRepo on click', () => {
        const onAddRepo = vi.fn();
        render(<ReposEmptyState onAddRepo={onAddRepo} compact />);
        fireEvent.click(screen.getByRole('button', { name: 'Add repository' }));
        expect(onAddRepo).toHaveBeenCalledOnce();
    });
});
