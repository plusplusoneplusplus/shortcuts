/**
 * Tests for SkeletonList.
 */

import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import {
    SkeletonList,
} from '../../../src/react/ui/SkeletonLoader';

describe('SkeletonList', () => {
    it('renders the correct number of items', () => {
        const { container } = render(<SkeletonList count={4} />);
        // SkeletonList renders count SkeletonListItems
        // Each SkeletonListItem has an animate-pulse inner element
        const items = container.querySelectorAll('[class*="animate-pulse"]');
        expect(items.length).toBeGreaterThanOrEqual(4);
    });

    it('defaults to 5 items when count is omitted', () => {
        const { container } = render(<SkeletonList />);
        const items = container.querySelectorAll('[class*="animate-pulse"]');
        expect(items.length).toBeGreaterThanOrEqual(5);
    });
});
